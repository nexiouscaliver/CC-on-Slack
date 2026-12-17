import { basename } from "node:path";
import { escapeMrkdwn } from "./approve.ts";
import { cardBlocks } from "./card.ts";
import { loadListener, removeListener, updateListener, type ChecklistItem, type CurrentTask, type Listener, type Outcome } from "./registry.ts";

/**
 * Claude Code hooks that keep Slack up to date whatever the model decides:
 * - PostToolUse: a live progress message in the task's thread, edited in place,
 *   with the session's todo list as a checklist. When the task ends it becomes
 *   the task card, with Continue, Retry and Show diff buttons.
 * - Stop: an open task may not end silently. The first stop asks the model for
 *   its report; if it still has not reported, the hook posts the session's last
 *   message itself and closes the task.
 * - Notification: "needs you in the terminal" pings (permission prompts, dialogs).
 * - SessionEnd: tells the thread the session closed, and stops listening.
 * Every hook reads its session from `session_id` on stdin, does nothing for a
 * session that is not listening, and never fails the session.
 */

export interface HookPort {
  postText(channel: string, text: string, threadTs?: string): Promise<string>;
  update(channel: string, ts: string, text: string, blocks?: unknown[]): Promise<void>;
  react(channel: string, ts: string, name: string): Promise<void>;
  postBlocks?(channel: string, blocks: unknown[], text: string, threadTs?: string): Promise<string>;
}

export interface HookInput {
  session_id?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_response?: unknown;
  stop_hook_active?: boolean;
  last_assistant_message?: string;
  message?: string;
  notification_type?: string;
  reason?: string;
}

export const PROGRESS_EVERY_MS = 20_000;
const RECENT = 3;
const NEEDS_YOU = new Set(["permission_prompt", "elicitation_dialog", "elicitation_url_dialog", "agent_needs_input"]);

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function minutes(ms: number): string {
  const min = Math.floor(ms / 60_000);
  return min < 1 ? "<1 min" : min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

/** A short, safe description of a tool call: never a full shell command (it may hold secrets). */
export function describeTool(name: string, input: Record<string, unknown> = {}): string {
  const str = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  switch (name) {
    case "Bash": {
      const cmd = str("command");
      if (cmd.includes("cc-on-slack")) return "Slack update";
      return str("description") ? `Bash: ${clip(str("description"), 40)}` : `Bash: ${clip(cmd.split(/\s+/)[0] ?? "", 20)}`;
    }
    case "Read":
    case "Edit":
    case "Write":
    case "NotebookEdit":
      return `${name} ${basename(str("file_path") || str("notebook_path") || "file")}`;
    case "Grep":
    case "Glob":
      return `${name} ${clip(str("pattern"), 30)}`;
    case "Agent":
    case "Task":
      return `Agent: ${clip(str("description"), 40)}`;
    case "WebFetch":
    case "WebSearch":
      return name;
    default:
      return name.startsWith("mcp__") ? `MCP ${name.split("__").slice(1).join(" ")}` : name;
  }
}

const FINISHED = { done: "✅ *Done*", failed: "❌ *Failed*", waiting: "⏸ *Waiting on you*" } as const;
const TODO_TOOLS = new Set(["TodoWrite", "TaskCreate", "TaskUpdate"]);
const CHECKLIST_SHOWN = 10;
const STATUSES = new Set(["pending", "in_progress", "completed"]);

function asStatus(v: unknown): ChecklistItem["status"] | undefined {
  return typeof v === "string" && STATUSES.has(v) ? (v as ChecklistItem["status"]) : undefined;
}

/**
 * The checklist after one todo-tool call, or undefined when the call does not change it.
 * TodoWrite sends the whole list; TaskCreate adds one item (its id is in the response);
 * TaskUpdate changes or deletes one item it knows by id. Items made before this task
 * started are unknown here and are ignored.
 */
export function applyChecklist(list: ChecklistItem[] | undefined, tool: string, input: Record<string, unknown> = {}, response?: unknown): ChecklistItem[] | undefined {
  if (!TODO_TOOLS.has(tool)) return undefined;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  if (tool === "TodoWrite") {
    if (!Array.isArray(input.todos)) return undefined;
    return (input.todos as Array<Record<string, unknown>>)
      .filter((t) => str(t.content))
      .map((t) => ({ text: clip(str(t.content), 80), active: str(t.activeForm) ? clip(str(t.activeForm), 80) : undefined, status: asStatus(t.status) ?? "pending" }));
  }
  if (tool === "TaskCreate") {
    const r = response as { task?: { id?: unknown } } | undefined;
    const text = str(input.subject);
    if (!text) return undefined;
    const id = r?.task?.id === undefined ? undefined : String(r.task.id);
    return [...(list ?? []), { id, text: clip(text, 80), active: str(input.activeForm) ? clip(str(input.activeForm), 80) : undefined, status: "pending" }];
  }
  const id = input.taskId === undefined ? "" : String(input.taskId);
  const i = (list ?? []).findIndex((t) => t.id !== undefined && t.id === id);
  if (!list || i < 0) return undefined;
  if (input.status === "deleted") return list.filter((_, j) => j !== i);
  const cur = list[i] as ChecklistItem;
  const next: ChecklistItem = {
    ...cur,
    status: asStatus(input.status) ?? cur.status,
    text: str(input.subject) ? clip(str(input.subject), 80) : cur.text,
    active: str(input.activeForm) ? clip(str(input.activeForm), 80) : cur.active,
  };
  return list.map((t, j) => (j === i ? next : t));
}

/** The checklist as lines: everything when it is short, otherwise the done items folded into one line. */
export function checklistLines(list: ChecklistItem[] = []): string[] {
  // The model writes these, so they are escaped: no mentions, no disguised links.
  const line = (t: ChecklistItem) =>
    t.status === "completed"
      ? `✅ ~${escapeMrkdwn(t.text)}~`
      : t.status === "in_progress"
        ? `▶️ *${escapeMrkdwn(t.active ?? t.text)}*`
        : `▫️ ${escapeMrkdwn(t.text)}`;
  if (list.length <= CHECKLIST_SHOWN) return list.map(line);
  const done = list.filter((t) => t.status === "completed");
  const open = list.filter((t) => t.status !== "completed");
  const room = CHECKLIST_SHOWN - 1; // one line goes to the done count
  const shown = (open.length <= room ? open : open.slice(0, room - 1)).map(line);
  const more = open.length - shown.length;
  return [`✅ ${done.length} done`, ...shown, ...(more > 0 ? [`… and ${more} more`] : [])];
}

export function progressText(l: Listener, task: CurrentTask, now = Date.now(), finished?: Outcome): string {
  const head = finished ? FINISHED[finished] : "🔵 *Working*";
  const lines = [`${head} · \`${l.handle}\` · ${minutes(now - task.since)} · ${task.steps ?? 0} step${task.steps === 1 ? "" : "s"}`];
  if (task.note && !finished) lines.push(`_${escapeMrkdwn(clip(task.note, 120))}_`);
  if (task.checklist?.length) lines.push(...checklistLines(task.checklist));
  if (task.recent?.length && !finished) lines.push(`Latest: ${task.recent.join(" → ")}`);
  return lines.join("\n");
}

/**
 * Turn the progress message into the task card. A finished task (done or failed)
 * gets Continue, Retry and Show diff; one that waits on the user, or whose session
 * closed, gets none. A finished task with no progress message gets a new card.
 */
export async function finishProgress(l: Listener, task: CurrentTask, outcome: Outcome, port: HookPort, now = Date.now(), opts: { buttons?: boolean } = {}): Promise<void> {
  const text = progressText(l, task, now, outcome);
  const buttons = (opts.buttons ?? true) && outcome !== "waiting";
  const blocks = buttons ? cardBlocks(text, l, task) : undefined;
  if (task.progressTs && task.progressTs !== "pending") {
    await port.update(task.channel, task.progressTs, text, blocks).catch(() => {});
  } else if (blocks && port.postBlocks) {
    await port.postBlocks(task.channel, blocks, text, task.threadTs).catch(() => {});
  }
}

/**
 * The session started work: a prompt in the terminal or a tool call. `startedAt` is when
 * this hook's process started; a hook that started before the turn ended changes nothing.
 */
export function markBusy(sid: string, startedAt: number, now = Date.now()): void {
  updateListener(sid, (cur) => {
    const a = cur.activity;
    if (a?.idleAt && a.idleAt > startedAt) return cur;
    return { ...cur, activity: { busy: true, since: a?.busy ? a.since : now, at: now, ...(a?.idleAt ? { idleAt: a.idleAt } : {}) } };
  });
}

/** The turn ended for real (the Stop hook let it stop). */
export function markIdle(sid: string, now = Date.now()): void {
  updateListener(sid, (cur) => ({ ...cur, activity: { busy: false, since: cur.activity?.since ?? now, at: now, idleAt: now } }));
}

export function onPromptSubmit(input: HookInput, startedAt: number): void {
  if (input.session_id) markBusy(input.session_id, startedAt);
}

export async function onPostToolUse(input: HookInput, port: HookPort, now = Date.now(), startedAt = now): Promise<void> {
  const sid = input.session_id;
  if (!sid || !input.tool_name) return;
  markBusy(sid, startedAt, now);
  const step = describeTool(input.tool_name, input.tool_input);
  let post: "new" | "edit" | null = null;
  // One read-modify-write claims the right to post, so parallel hooks never post twice.
  const l = updateListener(sid, (cur) => {
    const t = cur.current;
    if (!t || t.waiting) return cur;
    const checklist = applyChecklist(t.checklist, input.tool_name ?? "", input.tool_input, input.tool_response);
    const isTodo = TODO_TOOLS.has(input.tool_name ?? "");
    const next: CurrentTask = {
      ...t,
      steps: isTodo ? (t.steps ?? 0) : (t.steps ?? 0) + 1,
      recent: isTodo ? t.recent : [...(t.recent ?? []), step].slice(-RECENT),
      ...(checklist ? { checklist } : {}),
    };
    if (!t.progressTs) {
      post = "new";
      next.progressTs = "pending";
      next.progressAt = now;
    } else if (t.progressTs !== "pending" && (checklist || now - (t.progressAt ?? 0) >= PROGRESS_EVERY_MS)) {
      post = "edit";
      next.progressAt = now;
    }
    return { ...cur, current: next };
  });
  const task = l?.current;
  if (!l || !task || !post) return;
  if (post === "new") {
    const ts = await port.postText(task.channel, progressText(l, task, now), task.threadTs);
    updateListener(sid, (cur) => (cur.current?.ts === task.ts ? { ...cur, current: { ...cur.current, progressTs: ts } } : cur));
  } else if (task.progressTs) {
    await port.update(task.channel, task.progressTs, progressText(l, task, now));
  }
}

export interface StopDecision {
  decision?: "block";
  reason?: string;
}

export async function onStop(input: HookInput, port: HookPort, now = Date.now()): Promise<StopDecision> {
  const sid = input.session_id;
  const l = sid ? loadListener(sid) : undefined;
  const task = l?.current;
  if (!sid || !l || !task || task.waiting) return {};

  if (!task.reportAsked && !input.stop_hook_active) {
    updateListener(sid, (cur) => (cur.current ? { ...cur, current: { ...cur.current, reportAsked: true } } : cur));
    return {
      decision: "block",
      reason: [
        `CC on Slack: the Slack task "${clip(task.text, 80)}" is still open, and the person who sent it is waiting in Slack.`,
        `Before you stop, post your final report in its thread:`,
        `  cc-on-slack reply ${task.channel} ${task.threadTs} <<'CCS_REPLY_END'`,
        `  ✅ **Outcome in one line.** Then what changed and where, and what you verified.`,
        `  CCS_REPLY_END`,
        `then mark it: cc-on-slack react ${task.channel} ${task.ts} white_check_mark (or x if it failed),`,
        `and close it: cc-on-slack done (or: done failed). If you need an answer from the user, use cc-on-slack ask instead and then: done waiting.`,
      ].join("\n"),
    };
  }

  // Asked once already and still open: report on the model's behalf, so Slack never goes silent.
  const body = clip(input.last_assistant_message ?? "", 3500) || "(The session ended its turn without a message.)";
  await port
    .postText(task.channel, `📝 *Final message from \`${l.handle}\`* (posted automatically: the session did not send a report)\n\n${body}`, task.threadTs)
    .catch(() => {});
  await port.react(task.channel, task.ts, "white_check_mark").catch(() => {});
  await finishProgress(l, task, "done", port, now);
  updateListener(sid, (cur) => ({
    ...cur,
    handled: cur.handled + 1,
    current: undefined,
    last: { text: task.text, outcome: "done", at: now, link: task.link },
  }));
  return {};
}

export async function onNotification(input: HookInput, port: HookPort): Promise<void> {
  const sid = input.session_id;
  if (!sid || !NEEDS_YOU.has(input.notification_type ?? "")) return;
  const at = Date.now();
  updateListener(sid, (cur) => ({ ...cur, activity: { ...(cur.activity ?? { since: at }), busy: true, at, needsYou: true } }));
  const l = loadListener(sid);
  const task = l?.current;
  if (!l || !task) return;
  const message = clip(input.message ?? "Claude Code needs your attention", 300);
  if (task.note === `needs you: ${message}`) return; // already said
  updateListener(sid, (cur) => (cur.current ? { ...cur, current: { ...cur.current, note: `needs you: ${message}` } } : cur));
  await port.postText(task.channel, `⏸ *Needs you in the terminal:* ${message}`, task.threadTs);
}

export async function onSessionEnd(input: HookInput, port: HookPort): Promise<void> {
  const sid = input.session_id;
  const l = sid ? loadListener(sid) : undefined;
  if (!sid || !l) return;
  if (l.current) {
    await port
      .postText(l.current.channel, `📴 *\`${l.handle}\` closed* (${input.reason ?? "session ended"}) before finishing this task.`, l.current.threadTs)
      .catch(() => {});
    await finishProgress(l, l.current, "failed", port, Date.now(), { buttons: false });
  }
  removeListener(sid);
}
