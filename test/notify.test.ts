import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../src/config.ts";
import { notify, notifyTarget, type NotifyPort } from "../src/notify.ts";
import { loadListener, saveListener, updateListener } from "../src/registry.ts";
import { route } from "../src/router.ts";
import { listener, tempHome } from "./helpers.ts";

const BIN = join(import.meta.dir, "..", "bin", "cc-on-slack");

class FakePort implements NotifyPort {
  posts: Array<{ channel: string; text: string; threadTs?: string }> = [];
  opened: string[] = [];
  onPost?: () => void;
  async postMarkdown(channel: string, text: string, threadTs?: string) {
    this.posts.push({ channel, text, threadTs });
    this.onPost?.();
    return [`${1797000000 + this.posts.length}.000100`];
  }
  async openDm(user: string) {
    this.opened.push(user);
    return `D-${user}`;
  }
}

describe("notifyTarget", () => {
  test("the only paired user is the default", () => expect(notifyTarget(["U1"])).toEqual({ user: "U1" }));

  test("nobody paired, or several without --to, is refused", () => {
    expect(notifyTarget([])).toHaveProperty("error");
    expect(notifyTarget(["U1", "U2"])).toHaveProperty("error");
    expect(notifyTarget(["U1", "U2"], "U2")).toEqual({ user: "U2" });
  });

  test("someone who is not paired is refused, even by id", () => {
    expect(notifyTarget(["U1"], "U9")).toEqual({ error: "U9 is not paired" });
  });
});

describe("notify", () => {
  let home: ReturnType<typeof tempHome>;
  let port: FakePort;
  beforeEach(() => {
    home = tempHome();
    port = new FakePort();
    saveConfig({ ...loadConfig(), policy: "allowlist", allowlist: ["U1"], dmChannels: { U1: "D1" } });
    saveListener(listener("api"));
  });
  afterEach(() => home.cleanup());

  test("starts a new thread in the DM, says which session it is, and gets the replies", async () => {
    const r = await notify("sid-api", "Tests are green.", port);
    expect(r).toEqual({ channel: "D1", threadTs: "1797000001.000100" });
    expect(port.posts).toEqual([{ channel: "D1", text: "💬 **`api`**\n\nTests are green.", threadTs: undefined }]);
    const api = loadListener("sid-api")!;
    const back = route("thanks, go on", r.threadTs, [listener("other"), api]);
    expect(back.kind === "deliver" && back.to.handle).toBe("api");
  });

  test("opens the DM when it is not known yet, and remembers it", async () => {
    saveConfig({ ...loadConfig(), dmChannels: {} });
    await notify("sid-api", "one", port);
    await notify("sid-api", "two", port);
    expect(port.opened).toEqual(["U1"]);
    expect(loadConfig().dmChannels).toEqual({ U1: "D-U1" });
  });

  test("a long message continues in its thread", async () => {
    const r = await notify("sid-api", Array(60).fill("x".repeat(500)).join("\n\n"), port);
    expect(port.posts.length).toBeGreaterThan(1);
    expect(port.posts[0]!.threadTs).toBeUndefined();
    expect(port.posts.slice(1).every((p) => p.threadTs === r.threadTs)).toBe(true);
  });

  test("keeps what the watcher changed while Slack was answering", async () => {
    port.onPost = () => void updateListener("sid-api", (l) => ({ ...l, deliveredTs: 42 }));
    await notify("sid-api", "hi", port);
    expect(loadListener("sid-api")?.deliveredTs).toBe(42);
  });

  test("posts nothing for a session that is not listening or a user who is not paired", async () => {
    await expect(notify("sid-nobody", "hi", port)).rejects.toThrow("not listening");
    await expect(notify("sid-api", "hi", port, "U9")).rejects.toThrow("not paired");
    expect(port.posts).toEqual([]);
    expect(port.opened).toEqual([]);
  });

  test("the command refuses bad arguments and an empty message before touching Slack", () => {
    const env = { ...process.env, CC_ON_SLACK_HOME: home.dir, CLAUDE_CODE_SESSION_ID: "sid-api" };
    const run = (args: string[], stdin: string) => Bun.spawnSync([BIN, "notify", ...args], { env, stdin: Buffer.from(stdin) });
    for (const args of [["--to"], ["D1", "1.1"]]) {
      const r = run(args, "hi");
      expect(r.exitCode).toBe(2);
      expect(r.stderr.toString()).toContain("usage: cc-on-slack notify");
    }
    expect(run([], "  ").stderr.toString()).toContain("nothing on stdin");
  });
});
