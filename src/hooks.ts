import { basename } from "node:path";
import { loadListener, removeListener, updateListener, type CurrentTask, type Listener, type Outcome } from "./registry.ts";

/**
 * Claude Code hooks that keep Slack up to date whatever the model decides:
 * - PostToolUse: a live progress message in the task's thread, edited in place.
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
  update(channel: string, ts: string, text: string): Promise<void>;
  react(channel: string, ts: string, name: string): Promise<void>;
}

export interface HookInput {
  session_id?: string;
  hook_event_name?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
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

export function progressText(l: Listener, task: CurrentTask, now = Date.now(), finished?: Outcome): string {
  const head = finished ? FINISHED[finished] : "🔵 *Working*";
  const lines = [`${head} · \`${l.handle}\` · ${minutes(now - task.since)} · ${task.steps ?? 0} step${task.steps === 1 ? "" : "s"}`];
  if (task.note && !finished) lines.push(`_${clip(task.note, 120)}_`);
  if (task.recent?.length && !finished) lines.push(`Latest: ${task.recent.join(" → ")}`);
  return lines.join("\n");
}

/** Edit the progress message into its final state. Safe to call when there is none. */
export async function finishProgress(l: Listener, task: CurrentTask, outcome: Outcome, port: HookPort, now = Date.now()): Promise<void> {
  if (!task.progressTs || task.progressTs === "pending") return;
  await port.update(task.channel, task.progressTs, progressText(l, task, now, outcome)).catch(() => {});
}

export async function onPostToolUse(input: HookInput, port: HookPort, now = Date.now()): Promise<void> {
  const sid = input.session_id;
  if (!sid || !input.tool_name) return;
  const step = describeTool(input.tool_name, input.tool_input);
  let post: "new" | "edit" | null = null;
  // One read-modify-write claims the right to post, so parallel hooks never post twice.
  const l = updateListener(sid, (cur) => {
    const t = cur.current;
    if (!t || t.waiting) return cur;
    const next: CurrentTask = { ...t, steps: (t.steps ?? 0) + 1, recent: [...(t.recent ?? []), step].slice(-RECENT) };
    if (!t.progressTs) {
      post = "new";
      next.progressTs = "pending";
      next.progressAt = now;
    } else if (t.progressTs !== "pending" && now - (t.progressAt ?? 0) >= PROGRESS_EVERY_MS) {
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
    await finishProgress(l, l.current, "failed", port);
  }
  removeListener(sid);
}
