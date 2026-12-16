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
  by?: string;
  at?: number;
}

export interface ApprovalPort {
  postBlocks(channel: string, blocks: unknown[], text: string, threadTs?: string): Promise<string>;
  update(channel: string, ts: string, text: string, blocks?: unknown[]): Promise<void>;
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

function fence(text: string): string {
  return `\`\`\`${clip(text.replace(/```/g, "ˋˋˋ"), 2500)}\`\`\``;
}

/** What the card shows about a tool call: the exact command or target, which is what is being approved. */
export function toolSummary(tool: string, input: Record<string, unknown> = {}): string {
  const s = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  switch (tool) {
    case "Bash":
      return `${s("description") ? `_${clip(s("description"), 200)}_\n` : ""}${fence(s("command"))}`;
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
    case "Read":
      return `\`${s("file_path") || s("notebook_path")}\``;
    case "WebFetch":
      return `<${s("url")}>`;
    case "WebSearch":
      return `"${clip(s("query"), 200)}"`;
    default:
      return fence(JSON.stringify(input, null, 1));
  }
}

type Block = Record<string, unknown>;

export function approvalBlocks(a: ApprovalState, canAlways: boolean): Block[] {
  const button = (action: string, text: string, style?: string) => ({
    type: "button",
    action_id: action,
    value: a.id,
    text: { type: "plain_text", text },
    ...(style ? { style } : {}),
  });
  return [
    { type: "section", text: { type: "mrkdwn", text: `🔐 *\`${a.handle}\` wants to use ${a.tool}*\n${a.summary}` } },
    {
      type: "actions",
      block_id: "approval",
      elements: [
        button("perm_allow", "Allow", "primary"),
        ...(canAlways ? [button("perm_always", "Always allow")] : []),
        button("perm_deny", "Deny", "danger"),
      ],
    },
    { type: "context", elements: [{ type: "mrkdwn", text: "The session waits for your answer. \"Always allow\" adds the rule Claude Code suggests for this kind of call." }] },
  ];
}

const VERDICT: Record<Decision, string> = { allow: "✅ Allowed", always: "✅ Always allowed", deny: "❌ Denied" };

export function decidedBlocks(a: ApprovalState, text: string): Block[] {
  return [
    { type: "section", text: { type: "mrkdwn", text: `🔐 \`${a.handle}\` · ${a.tool}\n${a.summary}` } },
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

  const canAlways = Array.isArray(input.permission_suggestions) && input.permission_suggestions.length > 0;
  const a: ApprovalState = {
    id: randomBytes(6).toString("hex"),
    sessionId: l.sessionId,
    handle: l.handle,
    channel: where.channel,
    threadTs: where.threadTs,
    messageTs: "",
    tool,
    summary: toolSummary(tool, input.tool_input),
    createdAt: Date.now(),
    status: "open",
  };
  a.messageTs = await port.postBlocks(where.channel, approvalBlocks(a, canAlways), `🔐 ${l.handle} wants to use ${tool}`, where.threadTs);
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
  if (decided.decision === "deny") return out({ behavior: "deny", message: "The user denied this from Slack." });
  if (decided.decision === "always" && canAlways) return out({ behavior: "allow", updatedPermissions: input.permission_suggestions });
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
