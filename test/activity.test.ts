import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { MARKDOWN, sessionLine } from "../src/commands.ts";
import { markBusy, markIdle } from "../src/hooks.ts";
import { ACTIVITY_STALE_MS, loadListener, saveListener, terminalState } from "../src/registry.ts";
import { homeView } from "../src/surfaces.ts";
import { listener, tempHome } from "./helpers.ts";

const BIN = join(import.meta.dir, "..", "bin", "cc-on-slack");

describe("activity from the terminal", () => {
  let home: ReturnType<typeof tempHome>;
  beforeEach(() => {
    home = tempHome();
    saveListener(listener("kleem-build"));
  });
  afterEach(() => home.cleanup());

  test("busy from a prompt until the turn ends", () => {
    markBusy("sid-kleem-build", 1_000, 1_000);
    expect(terminalState(loadListener("sid-kleem-build")!, 2_000)).toBe("working");
    markBusy("sid-kleem-build", 5_000, 5_000);
    expect(loadListener("sid-kleem-build")?.activity?.since).toBe(1_000); // still the same stretch of work
    markIdle("sid-kleem-build", 6_000);
    expect(terminalState(loadListener("sid-kleem-build")!, 6_001)).toBeUndefined();
  });

  test("a late background hook that started before the turn ended does not mark it busy again", () => {
    markBusy("sid-kleem-build", 1_000, 1_000);
    markIdle("sid-kleem-build", 3_000);
    markBusy("sid-kleem-build", 2_900, 3_100); // the last tool's hook, started before Stop
    expect(loadListener("sid-kleem-build")?.activity?.busy).toBe(false);
    markBusy("sid-kleem-build", 4_000, 4_000); // the next prompt
    expect(loadListener("sid-kleem-build")?.activity?.busy).toBe(true);
  });

  test("a busy signal that went quiet for too long counts as idle", () => {
    markBusy("sid-kleem-build", 1_000, 1_000);
    expect(terminalState(loadListener("sid-kleem-build")!, 1_000 + ACTIVITY_STALE_MS + 1)).toBeUndefined();
  });

  test("Home, /cc sessions and status show work typed in the terminal", () => {
    const now = Date.now();
    markBusy("sid-kleem-build", now, now);
    const l = loadListener("sid-kleem-build")!;
    expect(JSON.stringify(homeView([l]))).toContain("Working in the terminal");
    expect(sessionLine(l, MARKDOWN, now + 60_000)).toContain("working in the terminal");
    saveListener({ ...l, activity: { ...l.activity!, needsYou: true } });
    expect(JSON.stringify(homeView([loadListener("sid-kleem-build")!]))).toContain("Needs you in the terminal");
  });

  test("the real hooks: a prompt marks it busy, the end of the turn idle", () => {
    const env = { ...process.env, CC_ON_SLACK_HOME: home.dir, CC_ON_SLACK_BOT_TOKEN: "", CC_ON_SLACK_APP_TOKEN: "", HOME: home.dir };
    const hook = (ev: string) => Bun.spawnSync([BIN, "hook", ev], { env, stdin: Buffer.from('{"session_id":"sid-kleem-build"}') });
    expect(hook("user-prompt-submit").exitCode).toBe(0);
    expect(loadListener("sid-kleem-build")?.activity?.busy).toBe(true);
    expect(hook("stop").exitCode).toBe(0);
    expect(loadListener("sid-kleem-build")?.activity?.busy).toBe(false);
  });
});
