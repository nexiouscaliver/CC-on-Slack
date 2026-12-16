import { unwrapExec } from "./secretsHook.ts";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { answersText, loadAsk, newAskId, questionBlocks, questionsFallback, saveAsk, validateSpec, type AskSpec, type AskState } from "./ask.ts";
import { loadConfig } from "./config.ts";
import { readJson, writeJson } from "./fsutil.ts";
import { paths } from "./paths.ts";
import { loadListener, updateListener, type Listener } from "./registry.ts";

/**
 * Permission prompts and the model's own questions, answered from Slack.
 *
 * - PermissionRequest hook: an Allow / Always allow / Deny card in the task's
 *   thread; the hook waits for the click and returns the decision.
 * - PreToolUse hook on AskUserQuestion: the questions become clickable cards and
 *   the answers go back as the tool's `answers`.
 *
 * Only sessions started from Slack, and terminal sessions working on a Slack
 * task, are routed here: ordinary terminal work is never held up waiting on Slack.
 */

export type Decision = "allow" | "always" | "deny";

export interface ApprovalState {
  id: string;
  sessionId: string;
  handle: string;
  channel: string;
  threadTs: string;
  messageTs: string;
  tool: string;
  summary: string;
  createdAt: number;
  status: "open" | "decided" | "expired";
  decision?: Decision;
  /** What the card offered; a click the card did not offer is refused. */
  canAllow?: boolean;
  canAlways?: boolean;
  by?: string;
  at?: number;
}

export interface ApprovalPort {
  postBlocks(channel: string, blocks: unknown[], text: string, threadTs?: string): Promise<string>;
  update(channel: string, ts: string, text: string, blocks?: unknown[]): Promise<void>;
  /** Attach text as a file in the thread; without it, an input too long for the card can only be denied. */
  uploadText?(channel: string, name: string, text: string, threadTs?: string, comment?: string): Promise<void>;
}

export interface PermissionInput {
  session_id?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  permission_suggestions?: unknown[];
}

/** How long a hook waits for a click (Claude Code allows a hook 600 seconds). */
export const WAIT_MS = 540_000;

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** Slack reads &, < and > as markup everywhere, code blocks included. */
export function escapeMrkdwn(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** A value shown as inline code: escaped, with backticks that could close it replaced. */
function code(text: string): string {
  return `\`${escapeMrkdwn(clip(text.replace(/`/g, "ˋ"), 300))}\``;
}

/** How much of a tool's input fits on a card; past this the full text is attached as a file. */
export const SHOW_LIMIT = 2500;

export interface Summary {
  /** The card text: escaped, with every value as code. */
  text: string;
  /** Set when the card could not show everything: the whole input, to attach as a file. */
  full?: string;
}

/**
 * What the card shows about a tool call: the exact command, the content or
 * change being written, the URL. That is what is being approved, so nothing is
 * left out silently: past SHOW_LIMIT the card says so and `full` carries it all.
 */
export function toolSummary(tool: string, input: Record<string, unknown> = {}): Summary {
  const s = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  let head = "";
  let body = "";
  switch (tool) {
    case "Bash": {
      head = s("description") ? `_${escapeMrkdwn(clip(s("description"), 200))}_` : "";
      body = s("command");
      const wrapped = unwrapExec(body);
      if (wrapped) {
        head = `${head ? `${head}\n` : ""}🔑 Uses the secret${(wrapped.names ?? "").includes(",") ? "s" : ""} ${code(wrapped.names ?? "?")}; the value is injected and masked.`;
        body = wrapped.inner;
      }
      break;
    }
    case "Write":
      head = `Write ${code(s("file_path"))}`;
      body = s("content");
      break;
    case "Edit":
      head = `Edit ${code(s("file_path"))}${input.replace_all ? " (every match)" : ""}`;
      body = `--- replace\n${s("old_string")}\n+++ with\n${s("new_string")}`;
      break;
    case "MultiEdit": {
      const edits = Array.isArray(input.edits) ? (input.edits as Array<{ old_string?: string; new_string?: string }>) : [];
      head = `${edits.length} edits to ${code(s("file_path"))}`;
      body = edits.map((e) => `--- replace\n${e.old_string ?? ""}\n+++ with\n${e.new_string ?? ""}`).join("\n\n");
      break;
    }
    case "NotebookEdit":
      head = `Notebook ${code(s("notebook_path"))}`;
      body = s("new_source");
      break;
    case "Read":
      head = `Read ${code(s("file_path"))}`;
      break;
    case "WebFetch":
      head = `Fetch ${code(s("url"))}`;
      body = s("prompt");
      break;
    case "WebSearch":
      head = `Search ${code(s("query"))}`;
      break;
    default:
      body = JSON.stringify(input, null, 1);
  }
  const shown = body.length > SHOW_LIMIT ? body.slice(0, SHOW_LIMIT) : body;
  const fenced = body ? `\`\`\`${escapeMrkdwn(shown.replace(/```/g, "ˋˋˋ"))}\`\`\`` : "";
  const cut = body.length > SHOW_LIMIT ? `\n_Cut at ${SHOW_LIMIT} of ${body.length} characters: the whole text is attached below._` : "";
  return { text: [head, fenced].filter(Boolean).join("\n") + cut, ...(cut ? { full: body } : {}) };
}

/** A permission rule Claude Code suggests, as shown on the card. */
interface Suggestion {
  type?: string;
  rules?: Array<{ toolName?: string; ruleContent?: string }>;
  behavior?: string;
  destination?: string;
}

/**
 * "Always allow" offers only rules that add an allow for this session: never a
 * mode change, an extra folder, or a rule saved to settings files.
 */
export function sessionRules(suggestions: unknown[] | undefined): Suggestion[] {
  return (suggestions ?? []).filter((x): x is Suggestion => {
    const s = x as Suggestion;
    return !!s && s.type === "addRules" && s.behavior === "allow" && s.destination === "session" && Array.isArray(s.rules) && s.rules.length > 0;
  });
}

export function rulesText(rules: Suggestion[]): string {
  return rules
    .flatMap((r) => r.rules ?? [])
    .map((r) => code(r.ruleContent ? `${r.toolName}(${r.ruleContent})` : (r.toolName ?? "")))
    .join(", ");
}

type Block = Record<string, unknown>;

export function approvalBlocks(a: ApprovalState, opts: { canAllow: boolean; always?: string }): Block[] {
  const button = (action: string, text: string, style?: string) => ({
    type: "button",
    action_id: action,
    value: a.id,
    text: { type: "plain_text", text },
    ...(style ? { style } : {}),
  });
  const note = !opts.canAllow
    ? "This is too long to show in full here, so it can only be denied from Slack."
    : opts.always
      ? `"Always allow" adds ${opts.always} for the rest of this session.`
      : "The session waits for your answer.";
  return [
    { type: "section", text: { type: "mrkdwn", text: `🔐 *${code(a.handle)} wants to use ${escapeMrkdwn(a.tool)}*\n${a.summary}` } },
    {
      type: "actions",
      block_id: "approval",
      elements: [
        ...(opts.canAllow ? [button("perm_allow", "Allow", "primary")] : []),
        ...(opts.canAllow && opts.always ? [button("perm_always", "Always allow")] : []),
        button("perm_deny", "Deny", "danger"),
      ],
    },
    { type: "context", elements: [{ type: "mrkdwn", text: note }] },
  ];
}

const VERDICT: Record<Decision, string> = { allow: "✅ Allowed", always: "✅ Always allowed", deny: "❌ Denied" };

export function decidedBlocks(a: ApprovalState, text: string): Block[] {
  return [
    { type: "section", text: { type: "mrkdwn", text: `🔐 ${code(a.handle)} · ${escapeMrkdwn(a.tool)}\n${a.summary}` } },
    { type: "context", elements: [{ type: "mrkdwn", text }] },
  ];
}

export function verdictText(d: Decision, user: string): string {
  return `${VERDICT[d]} by <@${user}>`;
}

// ── state ─────────────────────────────────────────────────────────────────────

function file(id: string): string {
  return join(paths.asks, `ap-${id.replace(/[^a-f0-9]/g, "")}.json`);
}

export function loadApproval(id: string): ApprovalState | undefined {
  return readJson<ApprovalState>(file(id));
}

export function saveApproval(a: ApprovalState): void {
  writeJson(file(a.id), a);
}

// ── where to ask ──────────────────────────────────────────────────────────────

/**
 * The thread to ask in, or nothing when this session should keep the terminal
 * prompt: a managed session asks in its current task's thread, else its newest
 * thread; a terminal session only while it works on a Slack task.
 */
export function askTarget(l: Listener | undefined): { channel: string; threadTs: string } | undefined {
  if (!l) return undefined;
  if (l.current) return { channel: l.current.channel, threadTs: l.current.threadTs };
  if (l.kind !== "managed") return undefined;
  const newest = Object.entries(l.threads).sort((a, b) => b[1] - a[1])[0]?.[0];
  const cfg = loadConfig();
  const channel = cfg.allowlist.map((u) => cfg.dmChannels?.[u]).find(Boolean);
  return newest && channel ? { channel, threadTs: newest } : undefined;
}

async function waitFor<T>(read: () => T | undefined, ms: number, tick = 1000): Promise<T | undefined> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const v = read();
    if (v !== undefined) return v;
    await Bun.sleep(tick);
  }
  return undefined;
}

function setNote(sessionId: string, note: string | undefined, waiting: boolean): void {
  updateListener(sessionId, (l) => (l.current ? { ...l, current: { ...l.current, note, waiting } } : l));
}

// ── hooks ─────────────────────────────────────────────────────────────────────

/** PermissionRequest: returns the hook output, or undefined to leave the prompt to the terminal. */
export async function onPermissionRequest(
  input: PermissionInput,
  port: ApprovalPort,
  opts: { waitMs?: number; tick?: number } = {},
): Promise<Record<string, unknown> | undefined> {
  const tool = input.tool_name ?? "";
  if (!input.session_id || !tool || tool === "AskUserQuestion") return undefined;
  const l = loadListener(input.session_id);
  const where = askTarget(l);
  if (!l || !where) return undefined;

  const rules = sessionRules(input.permission_suggestions);
  const summary = toolSummary(tool, input.tool_input);
  // Allow only what the user can read in full: on the card, or in the attached file.
  let canAllow = !summary.full;
  if (summary.full && port.uploadText) {
    canAllow = await port
      .uploadText(where.channel, `${tool.toLowerCase()}-input.txt`, summary.full, where.threadTs, `Full input of the ${tool} call waiting for approval`)
      .then(() => true)
      .catch(() => false);
  }
  const a: ApprovalState = {
    id: randomBytes(6).toString("hex"),
    sessionId: l.sessionId,
    handle: l.handle,
    channel: where.channel,
    threadTs: where.threadTs,
    messageTs: "",
    tool,
    summary: summary.text,
    canAllow,
    canAlways: canAllow && rules.length > 0,
    createdAt: Date.now(),
    status: "open",
  };
  const always = rules.length ? rulesText(rules) : undefined;
  a.messageTs = await port.postBlocks(where.channel, approvalBlocks(a, { canAllow, always }), `🔐 ${l.handle} wants to use ${tool}`, where.threadTs);
  saveApproval(a);
  setNote(l.sessionId, `🔐 waiting for your approval (${tool})`, true);

  const decided = await waitFor(() => {
    const s = loadApproval(a.id);
    return s?.status === "decided" ? s : undefined;
  }, opts.waitMs ?? WAIT_MS, opts.tick);
  setNote(l.sessionId, undefined, false);

  const out = (decision: Record<string, unknown>) => ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision } });
  if (!decided?.decision) {
    saveApproval({ ...a, status: "expired" });
    const managed = l.kind === "managed";
    await port
      .update(a.channel, a.messageTs, "⌛ No answer in time", decidedBlocks(a, managed ? "⌛ No answer in time, so it was denied." : "⌛ No answer in time; the terminal is asking instead."))
      .catch(() => {});
    // A session started from Slack has no terminal to fall back to.
    return managed ? out({ behavior: "deny", message: "The user did not answer the approval request in Slack in time." }) : undefined;
  }
  if (decided.decision === "deny" || !canAllow) return out({ behavior: "deny", message: "The user denied this from Slack." });
  if (decided.decision === "always" && rules.length) return out({ behavior: "allow", updatedPermissions: rules });
  return out({ behavior: "allow" });
}

interface ToolQuestion {
  question?: string;
  header?: string;
  multiSelect?: boolean;
  options?: Array<{ label?: string; description?: string }>;
}

/** The model's AskUserQuestion input as our question spec. */
export function specFromTool(input: Record<string, unknown> = {}): AskSpec | undefined {
  const qs = Array.isArray(input.questions) ? (input.questions as ToolQuestion[]) : [];
  const v = validateSpec({
    questions: qs.map((q) => ({
      question: q.question ?? "",
      header: q.header,
      multiSelect: !!q.multiSelect,
      options: (q.options ?? []).map((o) => ({ label: o.label ?? "", description: o.description })),
    })),
  });
  return "spec" in v ? v.spec : undefined;
}

/** PreToolUse on AskUserQuestion: post the questions, wait, and answer the tool. */
export async function onAskUserQuestion(
  input: PermissionInput,
  port: ApprovalPort,
  opts: { waitMs?: number; tick?: number } = {},
): Promise<Record<string, unknown> | undefined> {
  if (!input.session_id || input.tool_name !== "AskUserQuestion") return undefined;
  const l = loadListener(input.session_id);
  const where = askTarget(l);
  const spec = specFromTool(input.tool_input);
  if (!l || !where || !spec) return undefined;

  const askId = newAskId();
  const messageTs = await port.postBlocks(where.channel, questionBlocks(askId, spec, l.handle), questionsFallback(spec, l.handle), where.threadTs);
  const state: AskState = {
    askId,
    sessionId: l.sessionId,
    handle: l.handle,
    channel: where.channel,
    threadTs: where.threadTs,
    messageTs,
    spec,
    createdAt: Date.now(),
    status: "open",
    waiterPid: process.pid,
  };
  saveAsk(state);
  setNote(l.sessionId, "⏸ waiting on your answer", true);
  const answered = await waitFor(() => {
    const s = loadAsk(askId);
    return s?.status === "answered" ? s : undefined;
  }, opts.waitMs ?? WAIT_MS, opts.tick);
  setNote(l.sessionId, undefined, false);

  const out = (o: Record<string, unknown>) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", ...o } });
  if (!answered?.answers) {
    await port.update(where.channel, messageTs, "⌛ No answer in time").catch(() => {});
    return l.kind === "managed"
      ? out({ permissionDecision: "deny", permissionDecisionReason: "The user did not answer in Slack in time. Continue with your best judgement and say what you assumed." })
      : undefined;
  }
  const answers: Record<string, string> = {};
  for (const a of answered.answers) answers[a.question] = a.selected.join(", ");
  return out({
    permissionDecision: "allow",
    permissionDecisionReason: `Answered in Slack: ${answersText(answered.answers)}`,
    updatedInput: { ...input.tool_input, answers },
  });
}
