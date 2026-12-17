import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadListener, saveListener } from "../src/registry.ts";
import { appendEvent } from "../src/spool.ts";
import { listener, tempHome } from "./helpers.ts";

const CLI = join(import.meta.dir, "..", "src", "cli.ts");

/** Spawn `cc-on-slack watch` for one session, with no Slack tokens. */
function watcher(home: string, sessionId: string) {
  return Bun.spawn(["bun", CLI, "watch"], {
    env: {
      ...process.env,
      CC_ON_SLACK_HOME: home,
      CLAUDE_CODE_SESSION_ID: sessionId,
      CC_ON_SLACK_BOT_TOKEN: "",
      CC_ON_SLACK_APP_TOKEN: "",
      HOME: home, // keeps the keychain lookup and daemon state away from the real ones
    },
    stdout: "pipe",
    stderr: "ignore",
  });
}

async function collect(proc: ReturnType<typeof watcher>, ms: number): Promise<string[]> {
  setTimeout(() => proc.kill(), ms);
  const text = await new Response(proc.stdout).text();
  return text.split("\n").filter(Boolean);
}

describe("watch (integration)", () => {
  let home: ReturnType<typeof tempHome>;
  beforeEach(() => (home = tempHome()));
  afterEach(() => home.cleanup());

  test("each session prints only its own messages", async () => {
    saveListener(listener("alpha", { sessionId: "sess-a" }));
    saveListener(listener("beta", { sessionId: "sess-b" }));
    const a = watcher(home.dir, "sess-a");
    const b = watcher(home.dir, "sess-b");
    await Bun.sleep(800);
    appendEvent({ to: "sess-a", handle: "alpha", channel: "D1", ts: "10.1", threadTs: "10.1", text: "for alpha" });
    appendEvent({ to: "sess-b", handle: "beta", channel: "D1", ts: "10.2", threadTs: "10.2", text: "for beta" });
    appendEvent({ to: "sess-a", handle: "alpha", channel: "D1", ts: "10.3", threadTs: "10.1", text: "alpha follow-up" });
    const [outA, outB] = await Promise.all([collect(a, 2500), collect(b, 2500)]);
    expect(outA.map((l) => JSON.parse(l).text)).toEqual(["for alpha", "alpha follow-up"]);
    expect(outB.map((l) => JSON.parse(l).text)).toEqual(["for beta"]);
    expect(JSON.parse(outA[1]!)).toMatchObject({ channel: "D1", ts: "10.3", thread_ts: "10.1" });
    // Each watcher records the latest task it delivered, for `/cc sessions`.
    expect(loadListener("sess-a")?.current).toMatchObject({ text: "alpha follow-up", ts: "10.3" });
    expect(loadListener("sess-b")?.current).toMatchObject({ text: "for beta" });
  }, 10_000);

  test("Retry keeps what the user wrote, not a shell result or an answer that came after it", async () => {
    saveListener(listener("alpha", { sessionId: "sess-a" }));
    const w = watcher(home.dir, "sess-a");
    await Bun.sleep(800);
    appendEvent({ to: "sess-a", handle: "alpha", channel: "D1", ts: "30.1", threadTs: "30.1", text: "deploy the docs" });
    appendEvent({ kind: "shell", to: "sess-a", handle: "alpha", channel: "D1", ts: "30.2", threadTs: "30.1", text: "[shell result] …" });
    appendEvent({ to: "sess-a", handle: "alpha", channel: "D1", ts: "30.3", threadTs: "30.1", text: "Answers …", askId: "q1", answers: [] });
    await collect(w, 2500);
    expect(loadListener("sess-a")?.current).toMatchObject({ text: "Answers …", request: "deploy the docs" });
  }, 10_000);

  test("a second watcher for the same session stays quiet", async () => {
    saveListener(listener("alpha", { sessionId: "sess-a" }));
    const first = watcher(home.dir, "sess-a");
    await Bun.sleep(800);
    const second = watcher(home.dir, "sess-a");
    await Bun.sleep(800);
    appendEvent({ to: "sess-a", handle: "alpha", channel: "D1", ts: "20.1", threadTs: "20.1", text: "once" });
    const [out1, out2] = await Promise.all([collect(first, 2500), collect(second, 2500)]);
    expect(out1.length + out2.length).toBe(1);
  }, 10_000);
});
