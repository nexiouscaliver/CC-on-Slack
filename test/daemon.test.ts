import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { confirmPairing } from "../src/access.ts";
import { loadConfig, saveConfig } from "../src/config.ts";
import { createMessageHandler, type BotPort } from "../src/daemon.ts";
import { saveListener } from "../src/registry.ts";
import { readFrom } from "../src/spool.ts";
import { listener, tempHome } from "./helpers.ts";

class FakeBot implements BotPort {
  posts: Array<{ channel: string; text: string; threadTs?: string }> = [];
  reactions: Array<{ ts: string; name: string }> = [];
  async postMarkdown(channel: string, text: string, threadTs?: string) {
    this.posts.push({ channel, text, threadTs });
    return ["9.9"];
  }
  async react(_channel: string, ts: string, name: string) {
    this.reactions.push({ ts, name });
  }
}

let n = 0;
const dm = (user: string, text: string, extra: Record<string, unknown> = {}) => ({
  type: "message",
  channel_type: "im",
  channel: "D1",
  user,
  text,
  ts: `${1700000000 + n++}.000100`,
  ...extra,
});

describe("message handler", () => {
  let home: ReturnType<typeof tempHome>;
  let bot: FakeBot;
  let handle: ReturnType<typeof createMessageHandler>;
  beforeEach(() => {
    home = tempHome();
    bot = new FakeBot();
    handle = createMessageHandler(bot, () => {});
    saveConfig({ ...loadConfig(), botUserId: "UBOT" });
  });
  afterEach(() => home.cleanup());

  test("the first DM gets a pairing code, and nothing is routed", async () => {
    saveListener(listener("cleo"));
    await handle(dm("U1", "hello"));
    expect(bot.posts).toHaveLength(1);
    expect(bot.posts[0]!.text).toContain("cc-on-slack pair ");
    expect(readFrom(0).events).toHaveLength(0);
    expect(loadConfig().pending).toHaveLength(1);
  });

  test("after pairing, a stranger is ignored silently", async () => {
    await handle(dm("U1", "hello"));
    const code = loadConfig().pending[0]!.code;
    const r = confirmPairing(loadConfig(), code);
    if (!r.ok) throw new Error(r.reason);
    saveConfig(r.cfg);
    bot.posts = [];
    await handle(dm("U2", "let me in"));
    expect(bot.posts).toHaveLength(0);
  });

  describe("once paired", () => {
    beforeEach(() => saveConfig({ ...loadConfig(), policy: "allowlist", allowlist: ["U1"] }));

    test("a message is spooled for the one session it names, with 👀", async () => {
      saveListener(listener("alpha", { sessionId: "sess-a" }));
      saveListener(listener("beta", { sessionId: "sess-b" }));
      const msg = dm("U1", "beta: run the tests");
      await handle(msg);
      const events = readFrom(0).events;
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ to: "sess-b", text: "run the tests", threadTs: msg.ts });
      expect(bot.reactions).toEqual([{ ts: msg.ts, name: "eyes" }]);
    });

    test("an ambiguous message gets a 'which session' reply and wakes nobody", async () => {
      saveListener(listener("kleem-load", { sessionId: "s1" }));
      saveListener(listener("kleem-review", { sessionId: "s2" }));
      await handle(dm("U1", "kleem: hi"));
      expect(readFrom(0).events).toHaveLength(0);
      expect(bot.posts[0]!.text).toContain("Which session?");
      expect(bot.posts[0]!.text).toContain("kleem-load");
    });

    test("attachments are downloaded and the session is told where they are", async () => {
      saveListener(listener("alpha", { sessionId: "sess-a" }));
      const files = [{ id: "F1", name: "log.txt", url_private_download: "https://files.slack.com/f/log.txt" }];
      const withDownload = Object.assign(bot, { download: async () => Buffer.from("boom") });
      const h = createMessageHandler(withDownload, () => {});
      await h(dm("U1", "", { subtype: "file_share", files }));
      const ev = readFrom(0).events[0];
      expect(ev?.text).toContain("(no message, only attachments)");
      expect(ev?.text).toMatch(/- log\.txt: .*log\.txt \(4 bytes\)/);
      expect(ev?.files?.[0]).toMatchObject({ id: "F1", name: "log.txt", bytes: 4 });
    });

    test("after naming a session, messages with no name keep going to it", async () => {
      saveListener(listener("alpha", { sessionId: "sess-a" }));
      saveListener(listener("beta", { sessionId: "sess-b" }));
      await handle(dm("U1", "beta: run the tests"));
      await handle(dm("U1", "now fix the failures"));
      expect(readFrom(0).events.map((e) => [e.to, e.text])).toEqual([
        ["sess-b", "run the tests"],
        ["sess-b", "now fix the failures"],
      ]);
      expect(bot.posts).toHaveLength(1);
      expect(bot.posts[0]?.text).toContain("To `beta`, the session you talked to last");
    });

    test("a session chosen in one channel is not sticky in another", async () => {
      saveListener(listener("alpha", { sessionId: "sess-a" }));
      saveListener(listener("beta", { sessionId: "sess-b" }));
      await handle(dm("U1", "beta: run the tests"));
      await handle(dm("U1", "and now?", { channel: "D2" }));
      expect(readFrom(0).events).toHaveLength(1);
      expect(bot.posts[0]?.text).toContain("Which session?");
    });

    test("`sessions` and `help` are answered by the daemon itself", async () => {
      saveListener(listener("alpha", { sessionId: "sess-a" }));
      await handle(dm("U1", "sessions"));
      await handle(dm("U1", "help"));
      expect(readFrom(0).events).toHaveLength(0);
      expect(bot.posts[0]!.text).toContain("alpha");
      expect(bot.posts[1]!.text).toContain("CC on Slack");
    });

    test("`sessions` inside a thread is still answered by the bot; `help` there goes to the session", async () => {
      const now = Date.now();
      saveListener(listener("alpha", { sessionId: "sess-a", threads: { "500.1": now } }));
      await handle(dm("U1", "sessions", { thread_ts: "500.1" }));
      expect(readFrom(0).events).toHaveLength(0);
      expect(bot.posts[0]!.text).toContain("alpha");
      expect(bot.posts[0]!.threadTs).toBe("500.1");
      await handle(dm("U1", "help", { thread_ts: "500.1" }));
      expect(readFrom(0).events.map((e) => e.text)).toEqual(["help"]);
    });

    test("`status` is answered by the bot, and the DM channel is remembered", async () => {
      saveListener(listener("alpha", { sessionId: "sess-a" }));
      await handle(dm("U1", "status"));
      expect(readFrom(0).events).toHaveLength(0);
      expect(bot.posts[0]!.text).toContain("**CC on Slack status**");
      expect(loadConfig().dmChannels).toEqual({ U1: "D1" });
    });

    test("nobody listening gets a hint", async () => {
      await handle(dm("U1", "anyone?"));
      expect(bot.posts[0]!.text).toContain("No session is listening");
    });

    test("bot posts, edits and redeliveries are ignored", async () => {
      saveListener(listener("alpha", { sessionId: "sess-a" }));
      await handle(dm("UBOT", "our own reply"));
      await handle(dm("U1", "edited", { subtype: "message_changed" }));
      await handle(dm("U1", "from a bot", { bot_id: "B1" }));
      const once = dm("U1", "only once");
      await handle(once);
      await handle(once);
      expect(readFrom(0).events.map((e) => e.text)).toEqual(["only once"]);
    });
  });
});

describe("commands in any form", () => {
  let home: ReturnType<typeof tempHome>;
  let bot: FakeBot;
  let calls: Array<{ cmd: string; rest: string; owner?: string }>;
  let handle: ReturnType<typeof createMessageHandler>;
  beforeEach(() => {
    home = tempHome();
    bot = new FakeBot();
    calls = [];
    const control = {
      handle: async (b: { cmd: string; rest: string }, w: { owner?: { handle: string } }) => void calls.push({ cmd: b.cmd, rest: b.rest, owner: w.owner?.handle }),
      runSlash: async () => {},
      ensureAwake: async () => {},
      startSession: async () => undefined,
    };
    handle = createMessageHandler(bot, () => {}, control as never);
    saveConfig({ ...loadConfig(), botUserId: "UBOT", allowlist: ["U1"] });
    saveListener(listener("api"));
    saveListener(listener("web"));
  });
  afterEach(() => home.cleanup());

  test("`$pwd` without a space is a shell command, and needs no session", async () => {
    await handle(dm("U1", "$pwd"));
    expect(calls).toEqual([{ cmd: "sh", rest: "pwd", owner: undefined }]);
    expect(bot.posts).toHaveLength(0);
  });

  test("Slack's escaping is undone before a command runs", async () => {
    await handle(dm("U1", "$ echo a &amp;&amp; echo b &gt; out.txt &lt; in.txt"));
    await handle(dm("U1", "api: $ git clone <https://github.com/x/y.git>"));
    expect(calls).toEqual([
      { cmd: "sh", rest: "echo a && echo b > out.txt < in.txt", owner: undefined },
      { cmd: "sh", rest: "git clone https://github.com/x/y.git", owner: "api" },
    ]);
  });

  test("a session's name in front picks the session for `$` and `!` commands", async () => {
    await handle(dm("U1", "api: $ git status"));
    await handle(dm("U1", "w: !compact keep notes"));
    expect(calls).toEqual([
      { cmd: "sh", rest: "git status", owner: "api" },
      { cmd: "compact", rest: "keep notes", owner: "web" },
    ]);
    expect(readFrom(0).events).toHaveLength(0);
  });

  test("a command copied with its code formatting still runs", async () => {
    await handle(dm("U1", "`$ git -C ~/x push origin main`"));
    await handle(dm("U1", "```\n$ ls -la\n```"));
    await handle(dm("U1", "api: `!compact`"));
    expect(calls).toEqual([
      { cmd: "sh", rest: "git -C ~/x push origin main", owner: undefined },
      { cmd: "sh", rest: "ls -la", owner: undefined },
      { cmd: "compact", rest: "", owner: "api" },
    ]);
  });

  test("a named task is still a task", async () => {
    await handle(dm("U1", "api: run the tests"));
    expect(calls).toHaveLength(0);
    expect(readFrom(0).events[0]).toMatchObject({ to: "sid-api", text: "run the tests" });
  });
});
