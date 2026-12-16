import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { describeTool, onNotification, onPostToolUse, onSessionEnd, onStop, PROGRESS_EVERY_MS, type HookPort } from "../src/hooks.ts";
import { loadListener, saveListener } from "../src/registry.ts";
import { listener, tempHome } from "./helpers.ts";

class FakePort implements HookPort {
  posts: Array<{ text: string; threadTs?: string }> = [];
  updates: Array<{ ts: string; text: string }> = [];
  reactions: string[] = [];
  async postText(_c: string, text: string, threadTs?: string) {
    this.posts.push({ text, threadTs });
    return `9${this.posts.length}.0`;
  }
  async update(_c: string, ts: string, text: string) {
    this.updates.push({ ts, text });
  }
  async react(_c: string, ts: string, name: string) {
    this.reactions.push(`${ts}:${name}`);
  }
}

const SID = "sid-api";
const task = { text: "run the tests", channel: "D1", ts: "100.1", threadTs: "100.1", since: 0 };

describe("describeTool", () => {
  test("never shows a whole shell command", () => {
    expect(describeTool("Bash", { command: "curl -H 'Authorization: Bearer xoxb-123' https://x" })).toBe("Bash: curl");
    expect(describeTool("Bash", { command: "bun test", description: "Run the test suite" })).toBe("Bash: Run the test suite");
    expect(describeTool("Bash", { command: "cc-on-slack reply D1 1.1" })).toBe("Slack update");
  });
  test("files by name, search by pattern, MCP by tool", () => {
    expect(describeTool("Edit", { file_path: "/a/b/src/x.ts" })).toBe("Edit x.ts");
    expect(describeTool("Grep", { pattern: "TODO" })).toBe("Grep TODO");
    expect(describeTool("mcp__github__create_issue", {})).toBe("MCP github create_issue");
  });
});

describe("hooks", () => {
  let home: ReturnType<typeof tempHome>;
  let port: FakePort;
  beforeEach(() => {
    home = tempHome();
    port = new FakePort();
    saveListener(listener("api", { current: { ...task } }));
  });
  afterEach(() => home.cleanup());

  const input = (extra: Record<string, unknown> = {}) => ({ session_id: SID, ...extra });

  test("a session that is not listening is left alone", async () => {
    await onPostToolUse({ session_id: "other", tool_name: "Read" }, port);
    expect(await onStop({ session_id: "other" }, port)).toEqual({});
    expect(port.posts).toHaveLength(0);
  });

  test("the first tool call posts a progress message; later ones edit it, at most every 20 s", async () => {
    await onPostToolUse(input({ tool_name: "Read", tool_input: { file_path: "/x/README.md" } }), port, 1000);
    expect(port.posts).toHaveLength(1);
    expect(port.posts[0]!.threadTs).toBe("100.1");
    expect(port.posts[0]!.text).toContain("🔵 *Working*");
    expect(loadListener(SID)?.current?.progressTs).toBe("91.0");

    await onPostToolUse(input({ tool_name: "Edit", tool_input: { file_path: "/x/a.ts" } }), port, 5000);
    expect(port.updates).toHaveLength(0); // too soon
    await onPostToolUse(input({ tool_name: "Bash", tool_input: { description: "Run tests" } }), port, 1000 + PROGRESS_EVERY_MS);
    expect(port.updates).toHaveLength(1);
    expect(port.updates[0]!.text).toContain("3 steps");
    expect(port.updates[0]!.text).toContain("Read README.md → Edit a.ts → Bash: Run tests");
  });

  test("Stop asks once for the report, then posts the last message itself and closes the task", async () => {
    const first = await onStop(input({ last_assistant_message: "All 41 tests pass." }), port);
    expect(first.decision).toBe("block");
    expect(first.reason).toContain("cc-on-slack reply D1 100.1");
    expect(port.posts).toHaveLength(0);

    const second = await onStop(input({ stop_hook_active: true, last_assistant_message: "All 41 tests pass." }), port);
    expect(second).toEqual({});
    expect(port.posts[0]!.text).toContain("posted automatically");
    expect(port.posts[0]!.text).toContain("All 41 tests pass.");
    expect(port.reactions).toEqual(["100.1:white_check_mark"]);
    const l = loadListener(SID)!;
    expect(l.current).toBeUndefined();
    expect(l.last).toMatchObject({ text: "run the tests", outcome: "done" });
  });

  test("Stop lets the turn end while the task waits on the user", async () => {
    saveListener(listener("api", { current: { ...task, waiting: true } }));
    expect(await onStop(input(), port)).toEqual({});
    expect(loadListener(SID)?.current).toBeDefined();
  });

  test("Stop does nothing once the task was closed with `done`", async () => {
    saveListener(listener("api"));
    expect(await onStop(input(), port)).toEqual({});
  });

  test("a permission prompt is announced once in the thread", async () => {
    const n = input({ notification_type: "permission_prompt", message: "Claude needs permission to use Bash" });
    await onNotification(n, port);
    await onNotification(n, port);
    expect(port.posts).toHaveLength(1);
    expect(port.posts[0]!.text).toContain("Needs you in the terminal");
    await onNotification(input({ notification_type: "idle_prompt", message: "idle" }), port);
    expect(port.posts).toHaveLength(1);
  });

  test("session end tells an open task's thread and stops listening", async () => {
    await onSessionEnd(input({ reason: "prompt_input_exit" }), port);
    expect(port.posts[0]!.text).toContain("closed");
    expect(loadListener(SID)).toBeUndefined();
  });
});
