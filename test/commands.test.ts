import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadConfig, saveConfig } from "../src/config.ts";
import { handleSlash, helpText, MARKDOWN, MRKDWN, sessionLine, type SlashPort } from "../src/commands.ts";
import { allListeners, saveListener } from "../src/registry.ts";
import { readFrom } from "../src/spool.ts";
import { listener, tempHome } from "./helpers.ts";

class FakePort implements SlashPort {
  posts: Array<{ channel: string; text: string; threadTs?: string }> = [];
  reactions: string[] = [];
  opened: string[] = [];
  next = 1797000000;
  async postMarkdown(channel: string, text: string, threadTs?: string) {
    this.posts.push({ channel, text, threadTs });
    return [`${this.next++}.000100`];
  }
  async react(_c: string, ts: string, name: string) {
    this.reactions.push(`${ts}:${name}`);
  }
  async openDm(user: string) {
    this.opened.push(user);
    return `D-${user}`;
  }
}

describe("/cc slash command", () => {
  let home: ReturnType<typeof tempHome>;
  let port: FakePort;
  beforeEach(() => {
    home = tempHome();
    port = new FakePort();
    saveConfig({ ...loadConfig(), policy: "allowlist", allowlist: ["U1"], team: { id: "T1", name: "Acme", url: "https://acme.slack.com/" } });
  });
  afterEach(() => home.cleanup());

  const run = (text: string, user = "U1", channel = "C-general") => handleSlash({ command: "/cc", text, user_id: user, channel_id: channel }, port);

  test("every answer is ephemeral", () => {
    for (const t of ["", "sessions", "status", "help", "whoami", "send", "stop", "forget", "nope"]) {
      expect(run(t).response.response_type).toBe("ephemeral");
    }
  });

  test("people who are not paired get no information and nothing happens", () => {
    saveListener(listener("secret-project"));
    for (const t of ["sessions", "send secret do it", "stop secret", "forget secret"]) {
      const r = run(t, "U2");
      expect(r.response.text).toContain("not paired with you");
      expect(r.response.text).not.toContain("secret-project");
      expect(r.after).toBeUndefined();
    }
    expect(allListeners()).toHaveLength(1);
  });

  test("help lists every command", () => {
    const text = run("help").response.text;
    for (const c of ["/cc sessions", "/cc send", "/cc stop", "/cc forget", "/cc status", "/cc whoami", "/cc help"]) {
      expect(text).toContain(c);
    }
  });

  test("help is rendered in the right dialect for each surface", () => {
    expect(helpText(MRKDWN)).toContain("*CC on Slack*");
    expect(helpText(MRKDWN)).not.toContain("**");
    expect(helpText(MARKDOWN)).toContain("**CC on Slack**");
    expect(helpText(MRKDWN, "/ccs")).toContain("/ccs send");
  });

  test("sessions shows idle and working sessions, and a bare /cc means sessions", () => {
    const now = Date.now();
    saveListener(listener("api-tests", { cwd: "/srv/api", handled: 3, last: { text: "fix the flaky test", outcome: "done", at: now - 5 * 60_000 } }));
    saveListener(
      listener("docs", {
        sessionId: "s-docs",
        current: { text: "rewrite the README intro", channel: "D1", ts: "1.1", threadTs: "1.1", since: now - 4 * 60_000, note: "drafting" },
      }),
    );
    const text = run("").response.text;
    expect(text).toContain("Listening now (2)");
    expect(text).toContain('🟢 idle · 3 done · last ✅ "fix the flaky test" 5 min ago');
    expect(text).toContain('🔵 working 4 min on "rewrite the README intro" (drafting)');
  });

  test("a task with a link is shown as a link in each dialect", () => {
    const l = listener("a", { current: { text: "go", channel: "D", ts: "1", threadTs: "1", link: "https://x/1", since: Date.now() } });
    expect(sessionLine(l, MRKDWN)).toContain("<https://x/1|go>");
    expect(sessionLine(l, MARKDOWN)).toContain("[go](https://x/1)");
  });

  test("closed sessions are counted, not listed", () => {
    saveListener(listener("old", { lastSeen: Date.now() - 60 * 60_000 }));
    expect(run("sessions").response.text).toContain("No session is listening");
    expect(run("status").response.text).toContain("0 listening (0 working), 1 closed");
  });

  test("status reports workspace and access", () => {
    const text = run("status").response.text;
    expect(text).toContain("Acme");
    expect(text).toContain("locked to paired users");
  });

  test("send posts the task in the user's DM, spools it for that session only, and reacts 👀", async () => {
    saveListener(listener("api-tests", { sessionId: "s-api" }));
    saveListener(listener("docs", { sessionId: "s-docs" }));
    const r = run("send api run the migration tests");
    expect(r.response.text).toContain("Sent to `api-tests`");
    await r.after?.();

    expect(port.opened).toEqual(["U1"]);
    expect(port.posts[0]!.channel).toBe("D-U1");
    expect(port.posts[0]!.text).toContain("Task for `api-tests`");
    expect(port.posts[0]!.text).toContain("<#C-general>");
    const [ev] = readFrom(0).events;
    expect(ev).toMatchObject({ to: "s-api", channel: "D-U1", text: "run the migration tests" });
    expect(ev!.threadTs).toBe(ev!.ts);
    expect(port.reactions).toEqual([`${ev!.ts}:eyes`]);
    expect(loadConfig().dmChannels).toEqual({ U1: "D-U1" });
  });

  test("a revoke made while /cc send waits on Slack is not undone", async () => {
    saveConfig({ ...loadConfig(), allowlist: ["U1", "U9"] });
    saveListener(listener("api"));
    const slow = new FakePort();
    slow.openDm = async (user: string) => {
      // The terminal revokes U9 while Slack is still answering.
      saveConfig({ ...loadConfig(), allowlist: ["U1"] });
      return `D-${user}`;
    };
    await handleSlash({ command: "/cc", text: "send api hi", user_id: "U1" }, slow).after?.();
    expect(loadConfig().allowlist).toEqual(["U1"]);
    expect(loadConfig().dmChannels).toEqual({ U1: "D-U1" });
  });

  test("send reuses the DM channel remembered from pairing", async () => {
    saveConfig({ ...loadConfig(), dmChannels: { U1: "D-known" } });
    saveListener(listener("api"));
    await run("send api hi").after?.();
    expect(port.opened).toHaveLength(0);
    expect(port.posts[0]!.channel).toBe("D-known");
  });

  test("send never guesses: unknown, ambiguous and missing names are refused", () => {
    saveListener(listener("kleem-load", { sessionId: "a" }));
    saveListener(listener("kleem-review", { sessionId: "b" }));
    expect(run("send nope hi").response.text).toContain("No session is called `nope`");
    expect(run("send kleem hi").response.text).toContain("matches 2 sessions");
    expect(run("send kleem-load").response.text).toContain("Usage");
    expect(run("send kleem hi").after).toBeUndefined();
  });

  test("stop sends a stop message to that session", async () => {
    saveListener(listener("api", { sessionId: "s-api" }));
    const r = run("stop api");
    expect(r.response.text).toContain("Asked `api` to stop");
    await r.after?.();
    expect(readFrom(0).events[0]).toMatchObject({ to: "s-api", text: "stop" });
  });

  test("forget removes closed sessions only", () => {
    saveListener(listener("live-one", { sessionId: "a" }));
    saveListener(listener("old-one", { sessionId: "b", lastSeen: Date.now() - 60 * 60_000 }));
    expect(run("forget live").response.text).toContain("still listening");
    expect(run("forget old").response.text).toContain("Forgot `old-one`");
    expect(allListeners().map((l) => l.handle)).toEqual(["live-one"]);
  });

  test("whoami and unknown sub-commands", () => {
    expect(run("whoami").response.text).toContain("`U1`");
    expect(run("frobnicate").response.text).toContain("Unknown command `frobnicate`");
  });
});
