import { dmChannel } from "./commands.ts";
import { loadConfig } from "./config.ts";
import { loadListener, touchThread, updateListener } from "./registry.ts";
import { splitMarkdown } from "./slack.ts";

/** What a session's first message needs from Slack; a fake in tests. */
export interface NotifyPort {
  postMarkdown(channel: string, markdown: string, threadTs?: string): Promise<string[]>;
  openDm(user: string): Promise<string>;
}

/** Who a session may write to first: a paired user, named when several are paired. */
export function notifyTarget(allowlist: string[], to?: string): { user: string } | { error: string } {
  if (to) return allowlist.includes(to) ? { user: to } : { error: `${to} is not paired` };
  const [only, ...others] = allowlist;
  if (!only) return { error: "nobody is paired yet; send the bot a message in Slack and confirm its code first" };
  if (others.length) return { error: `several people are paired; add --to <user_id> (${allowlist.join(", ")})` };
  return { user: only };
}

/**
 * Start a new thread in a paired user's DM with the bot. The session owns the thread
 * from its first message on, so a reply there comes back to it. Text too long for one
 * message continues inside the thread, not as more messages in the DM.
 */
export async function notify(
  sessionId: string,
  markdown: string,
  port: NotifyPort,
  to?: string,
): Promise<{ channel: string; threadTs: string }> {
  const me = loadListener(sessionId);
  if (!me) throw new Error("this session is not listening, so replies could not reach it; run `cc-on-slack start` first");
  const target = notifyTarget(loadConfig().allowlist, to);
  if ("error" in target) throw new Error(target.error);
  const channel = await dmChannel(target.user, port);
  const [first = "", ...rest] = splitMarkdown(`💬 **\`${me.handle}\`**\n\n${markdown}`);
  const [threadTs] = await port.postMarkdown(channel, first);
  if (!threadTs) throw new Error("posting the message returned no ts");
  // Re-read after the awaits: the watcher may have changed the listener meanwhile.
  updateListener(sessionId, (l) => touchThread(l, threadTs));
  for (const part of rest) await port.postMarkdown(channel, part, threadTs);
  return { channel, threadTs };
}
