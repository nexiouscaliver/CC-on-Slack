import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { loadListener, saveListener } from "../src/registry.ts";
import { listener, tempHome } from "./helpers.ts";

const BIN = join(import.meta.dir, "..", "bin", "cc-on-slack");

function cli(args: string[], env: Record<string, string>) {
  const r = Bun.spawnSync([BIN, ...args], { env: { ...process.env, ...env } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

describe("task lifecycle through the CLI", () => {
  let home: ReturnType<typeof tempHome>;
  let env: Record<string, string>;
  const task = { text: "run the tests", channel: "D1", ts: "100.1", threadTs: "100.1", since: Date.now() };
  beforeEach(() => {
    home = tempHome();
    env = { CC_ON_SLACK_HOME: home.dir, CLAUDE_CODE_SESSION_ID: "sid-api" };
    saveListener(listener("api", { current: task }));
  });
  afterEach(() => home.cleanup());

  test("progress sets a note on the current task", () => {
    expect(cli(["progress", "running", "unit", "tests"], env).code).toBe(0);
    expect(loadListener("sid-api")?.current?.note).toBe("running unit tests");
  });

  test("done closes the task and records the outcome", () => {
    expect(cli(["done"], env).code).toBe(0);
    const l = loadListener("sid-api")!;
    expect(l.current).toBeUndefined();
    expect(l.handled).toBe(1);
    expect(l.last).toMatchObject({ text: "run the tests", outcome: "done" });
  });

  test("done failed records a failure", () => {
    cli(["done", "failed"], env);
    expect(loadListener("sid-api")?.last?.outcome).toBe("failed");
  });

  test("done waiting keeps the task open and marks it", () => {
    cli(["done", "waiting"], env);
    const l = loadListener("sid-api")!;
    expect(l.current?.note).toBe("⏸ waiting on you");
    expect(l.handled).toBe(0);
  });

  test("done refuses an unknown outcome", () => {
    expect(cli(["done", "maybe"], env).code).toBe(2);
  });

  test("manifest --json is valid JSON with the /cc command and its scope", () => {
    const m = JSON.parse(cli(["manifest", "--json"], env).out);
    expect(m.features.slash_commands[0].command).toBe("/cc");
    expect(m.oauth_config.scopes.bot).toContain("commands");
    expect(m.oauth_config.scopes.bot).toContain("im:write");
  });

  test("ask refuses bad questions before touching Slack", () => {
    const r = Bun.spawnSync([BIN, "ask", "D1", "1.1"], { env: { ...process.env, ...env }, stdin: Buffer.from('{"questions":[]}') });
    expect(r.exitCode).toBe(2);
    expect(r.stderr.toString()).toContain("ask 1 to 5 questions");
  });

  test("a hook never fails the session, whatever it is given", () => {
    for (const body of ["not json", "", '{"session_id":"nobody"}']) {
      for (const ev of ["post-tool-use", "stop", "notification", "session-end", "unknown"]) {
        const r = Bun.spawnSync([BIN, "hook", ev], { env: { ...process.env, ...env }, stdin: Buffer.from(body) });
        expect(r.exitCode).toBe(0);
        expect(r.stdout.toString()).toBe("");
      }
    }
  });
});
