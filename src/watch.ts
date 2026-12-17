import { pidAlive } from "./fsutil.ts";
import { loadListener, saveListener } from "./registry.ts";
import { ensureDaemon } from "./daemon.ts";
import { readFrom } from "./spool.ts";

const TICK_MS = 1000;
const HEARTBEAT_MS = 60_000;

/**
 * Stream this session's messages to stdout, one JSON line each. Run under
 * Claude Code's Monitor (or as the plugin monitor): a printed line is what
 * wakes the session, so it prints nothing that belongs to another session.
 *
 * It never exits on its own while it has a session id: when the listener is
 * stopped it idles, so a later `/cc-on-slack:inbox` resumes without a new
 * watcher. If another live watcher already serves this session it stays quiet,
 * so a session is never woken twice for one message.
 */
export async function runWatcher(sessionId: string): Promise<never> {
  let lastBeat = 0;
  for (;;) {
    const me = loadListener(sessionId);
    if (!me) {
      await Bun.sleep(2 * TICK_MS);
      continue;
    }
    if (me.watcherPid && me.watcherPid !== process.pid && pidAlive(me.watcherPid)) {
      await Bun.sleep(5 * TICK_MS); // another watcher has this session
      continue;
    }

    const { events, offset } = readFrom(me.spoolOffset);
    let delivered = me.deliveredTs;
    let current = me.current;
    for (const ev of events) {
      if (ev.to !== sessionId || Number(ev.ts) <= delivered) continue;
      process.stdout.write(
        `${JSON.stringify({
          channel: ev.channel,
          ts: ev.ts,
          thread_ts: ev.threadTs,
          text: ev.text,
          ...(ev.link ? { link: ev.link } : {}),
          ...(ev.files?.length ? { files: ev.files } : {}),
          ...(ev.askId ? { ask_id: ev.askId, answers: ev.answers } : {}),
        })}\n`,
      );
      delivered = Number(ev.ts);
      const fromUser = !ev.askId && ev.kind !== "shell";
      const request = fromUser ? ev.text : current?.threadTs === ev.threadTs ? current?.request : undefined;
      current = { text: ev.text, channel: ev.channel, ts: ev.ts, threadTs: ev.threadTs, link: ev.link, since: Date.now(), ...(request ? { request } : {}) };
    }

    const now = Date.now();
    if (offset !== me.spoolOffset || delivered !== me.deliveredTs || me.watcherPid !== process.pid || now - lastBeat > HEARTBEAT_MS) {
      const fresh = loadListener(sessionId); // re-read: the CLI may have changed threads meanwhile
      if (fresh) {
        const delivering = delivered !== me.deliveredTs;
        saveListener({
          ...fresh,
          spoolOffset: offset,
          deliveredTs: delivered,
          watcherPid: process.pid,
          lastSeen: now,
          ...(delivering ? { current } : {}),
        });
      }
      if (now - lastBeat > HEARTBEAT_MS) {
        ensureDaemon();
        lastBeat = now;
      }
    }
    await Bun.sleep(TICK_MS);
  }
}
