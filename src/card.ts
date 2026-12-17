import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { readJson, writeJson } from "./fsutil.ts";
import { paths } from "./paths.ts";
import { allListeners, isLive, type CurrentTask, type Listener } from "./registry.ts";
import { newRun, runShell, type ShellPort } from "./shell.ts";
import { messageLink, noPing } from "./slack.ts";
import { appendEvent } from "./spool.ts";

/**
 * The task card: the progress message once a task has ended, with three buttons.
 * - Continue: a form for a follow-up, sent to the same session in the same thread.
 * - Retry: what the user last wrote for the task, again, same session, same thread.
 *   Only text the user wrote: never a shell result or an answer. It is kept on this
 *   computer under a random id, not in the button.
 * - Show diff: `git status` and `git diff HEAD` in the session's folder, posted in the
 *   thread like a shell result (secrets masked, long output attached as a file). Only
 *   on cards in a DM: like `$` commands, its output never goes to a channel.
 * Clicks only reach here from paired users: the interaction handler checks first.
 */

const CARD_KEEP_MS = 7 * 24 * 60 * 60_000;
/**
 * Nothing from the repo's own config runs on a click: no fsmonitor hook, external diff
 * tool or textconv, and no clean/smudge filter (git reads attributes from the empty
 * tree instead of .gitattributes, so no filter applies). Needs git 2.40+; an older git
 * rejects --attr-source and the diff fails instead of running anything.
 */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const GIT = `GIT_ATTR_NOSYSTEM=1 git --no-pager --no-optional-locks --attr-source=${EMPTY_TREE} -c core.attributesFile=/dev/null -c core.fsmonitor=false -c core.hooksPath=/dev/null`;
const DIFF_COMMAND = `${GIT} status --short && echo && ${GIT} diff --no-ext-diff --no-textconv HEAD --stat && echo && ${GIT} diff --no-ext-diff --no-textconv HEAD`;

interface CardRef {
  s: string; // session id
  c: string; // channel
  t: string; // thread ts
  d?: string; // the session's folder, for Show diff
  r?: string; // id of the stored task, for Retry
}

const isDm = (channel: string) => channel.startsWith("D");

function saveRetry(text: string): string {
  const id = randomBytes(8).toString("hex");
  writeJson(join(paths.cards, `${id}.json`), { text, at: Date.now() });
  return id;
}

function loadRetry(id: string): string | undefined {
  if (!/^[0-9a-f]{16}$/.test(id)) return undefined;
  return readJson<{ text?: string }>(join(paths.cards, `${id}.json`))?.text;
}

/** Remove stored Retry tasks older than a week. */
export function pruneCards(now = Date.now()): void {
  if (!existsSync(paths.cards)) return;
  for (const f of readdirSync(paths.cards)) {
    const path = join(paths.cards, f);
    try {
      if (now - statSync(path).mtimeMs > CARD_KEEP_MS) rmSync(path, { force: true });
    } catch {
      // gone already
    }
  }
}

export function cardBlocks(text: string, l: Listener, task: CurrentTask): unknown[] {
  const ref: CardRef = { s: l.sessionId, c: task.channel, t: task.threadTs };
  const button = (label: string, action_id: string, value: CardRef) => ({
    type: "button",
    text: { type: "plain_text", text: label, emoji: true },
    action_id,
    value: JSON.stringify(value),
  });
  return [
    { type: "section", text: { type: "mrkdwn", text } },
    {
      type: "actions",
      block_id: "card",
      elements: [
        button("↪️ Continue", "card_continue", ref),
        ...(task.request ? [button("🔁 Retry", "card_retry", { ...ref, r: saveRetry(task.request) })] : []),
        ...(isDm(task.channel) ? [button("📄 Show diff", "card_diff", { ...ref, d: l.cwd })] : []),
      ],
    },
  ];
}

function parseRef(raw?: string): CardRef | undefined {
  try {
    const v = JSON.parse(raw ?? "") as Partial<CardRef>;
    return typeof v.s === "string" && typeof v.c === "string" && typeof v.t === "string" ? (v as CardRef) : undefined;
  } catch {
    return undefined;
  }
}

function quote(text: string): string {
  return noPing(text)
    .split("\n")
    .map((line) => `> ${line}`)
    .join("\n");
}

export interface CardPort extends ShellPort {
  openView(triggerId: string, view: unknown): Promise<void>;
  react(channel: string, ts: string, name: string): Promise<void>;
}

export function continueModal(ref: CardRef, handle: string): unknown {
  return {
    type: "modal",
    callback_id: "card_continue",
    private_metadata: JSON.stringify({ s: ref.s, c: ref.c, t: ref.t }),
    title: { type: "plain_text", text: "Continue" },
    submit: { type: "plain_text", text: "Send" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "task",
        label: { type: "plain_text", text: `Follow-up for ${handle}`.slice(0, 2000) },
        element: { type: "plain_text_input", action_id: "v", multiline: true, placeholder: { type: "plain_text", text: "What next?" } },
      },
    ],
  };
}

export function createCardActions(port: CardPort, wake: (l: Listener) => Promise<void>, log: (line: string) => void) {
  const liveSession = (sessionId: string) => allListeners().find((l) => l.sessionId === sessionId && isLive(l));

  /** Post the follow-up in the task's thread and hand it to the session that did the task. */
  async function sendInThread(ref: CardRef, text: string, header: string): Promise<void> {
    const l = liveSession(ref.s);
    if (!l) {
      await port.postMarkdown(ref.c, "⚠️ That session is not listening any more. Start one with `!new`, or `/cc-on-slack:inbox start` in a terminal.", ref.t);
      return;
    }
    const [ts] = await port.postMarkdown(ref.c, `${header} \`${l.handle}\`\n${quote(text.slice(0, 2800))}`, ref.t);
    if (!ts) throw new Error("posting the follow-up returned no ts");
    appendEvent({ to: l.sessionId, handle: l.handle, channel: ref.c, ts, threadTs: ref.t, text, link: messageLink(loadConfig().team?.url, ref.c, ts) });
    await port.react(ref.c, ts, "eyes").catch(() => {});
    await wake(l).catch((err) => log(`wake ${l.handle}: ${(err as Error).message}`));
    log(`card ${ts} -> ${l.handle}`);
  }

  return {
    async onAction(action: { action_id: string; value?: string }, p: { user?: { id: string }; trigger_id?: string }): Promise<boolean> {
      if (!action.action_id.startsWith("card_")) return false;
      const ref = parseRef(action.value);
      if (!ref) return true;
      if (action.action_id === "card_continue" && p.trigger_id) {
        const handle = allListeners().find((l) => l.sessionId === ref.s)?.handle ?? "the session";
        await port.openView(p.trigger_id, continueModal(ref, handle));
      } else if (action.action_id === "card_retry" && ref.r) {
        const text = loadRetry(ref.r);
        if (text) await sendInThread(ref, text, "🔁 **Retry for**");
        else await port.postMarkdown(ref.c, "⚠️ This card is too old to retry (tasks are kept for a week). Send the task again.", ref.t);
      } else if (action.action_id === "card_diff" && ref.d && p.user) {
        if (!isDm(ref.c)) {
          log(`card_diff refused outside a DM: ${ref.c}`);
          return true;
        }
        const r = newRun(DIFF_COMMAND, ref.d, ref.c, ref.t, p.user.id);
        await runShell(r, port, log);
      }
      return true;
    },

    async onViewSubmission(p: { view?: { callback_id?: string; private_metadata?: string; state?: { values?: Record<string, Record<string, { value?: string }>> } } }): Promise<boolean> {
      if (p.view?.callback_id !== "card_continue") return false;
      const ref = parseRef(p.view.private_metadata);
      const text = (p.view.state?.values?.task?.v?.value ?? "").trim();
      if (ref && text) await sendInThread(ref, text, "↪️ **Follow-up for**");
      return true;
    },
  };
}

export type CardActions = ReturnType<typeof createCardActions>;
