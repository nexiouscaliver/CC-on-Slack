import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  loadApproval,
  onAskUserQuestion,
  onPermissionRequest,
  saveApproval,
  specFromTool,
  toolSummary,
  type ApprovalPort,
} from "../src/approve.ts";
import { loadAsk, saveAsk } from "../src/ask.ts";
import { loadConfig, saveConfig } from "../src/config.ts";
import { createInteractionHandler } from "../src/interact.ts";
import { loadListener, saveListener } from "../src/registry.ts";
import { listener, tempHome } from "./helpers.ts";

class FakePort implements ApprovalPort {
  posted: Array<{ channel: string; blocks: unknown[]; text: string; threadTs?: string }> = [];
  updates: Array<{ ts: string; text: string }> = [];
  async postBlocks(channel: string, blocks: unknown[], text: string, threadTs?: string) {
    this.posted.push({ channel, blocks, text, threadTs });
    return `50.${this.posted.length}`;
  }
  async update(_c: string, ts: string, text: string) {
    this.updates.push({ ts, text });
  }
}

const task = { text: "fix it", channel: "D1", ts: "10.1", threadTs: "10.1", since: Date.now() };

/** Find the id of the approval or question the port just posted. */
function postedValue(port: FakePort, actionId: string): string {
  const blocks = port.posted[port.posted.length - 1]?.blocks as Array<{ elements?: Array<{ action_id?: string; value?: string }> }>;
  for (const b of blocks) for (const e of b.elements ?? []) if (e.action_id === actionId && e.value) return e.value;
  throw new Error(`no ${actionId}`);
}

describe("approvals", () => {
  let home: ReturnType<typeof tempHome>;
  let port: FakePort;
  beforeEach(() => {
    home = tempHome();
    port = new FakePort();
    saveConfig({ ...loadConfig(), allowlist: ["U1"], dmChannels: { U1: "D1" } });
  });
  afterEach(() => home.cleanup());

  const input = (sid: string, extra: Record<string, unknown> = {}) => ({
    session_id: sid,
    tool_name: "Bash",
    tool_input: { command: "git push origin main", description: "Push the branch" },
    ...extra,
  });

  test("a session that is not listening keeps the terminal prompt", async () => {
    expect(await onPermissionRequest(input("nobody"), port)).toBeUndefined();
    expect(port.posted).toEqual([]);
  });

  test("a terminal session with no Slack task keeps the terminal prompt", async () => {
    saveListener(listener("term"));
    expect(await onPermissionRequest(input("sid-term"), port)).toBeUndefined();
    expect(port.posted).toEqual([]);
  });

  test("Allow from Slack lets the call through, and the card shows the exact command", async () => {
    saveListener(listener("api", { kind: "managed", bgId: "aaaa1111", current: task }));
    const pending = onPermissionRequest(input("sid-api"), port, { tick: 5 });
    await Bun.sleep(20);
    const id = postedValue(port, "perm_allow");
    expect(JSON.stringify(port.posted[0]?.blocks)).toContain("git push origin main");
    expect(port.posted[0]?.threadTs).toBe("10.1");
    expect(loadListener("sid-api")?.current?.waiting).toBe(true);

    const handler = createInteractionHandler({ update: async (_c, ts, text) => void port.updates.push({ ts, text }), respond: async () => {} }, () => {});
    await handler({ type: "block_actions", user: { id: "U1" }, actions: [{ action_id: "perm_allow", value: id }] });
    expect(await pending).toEqual({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
    expect(port.updates[0]?.text).toContain("Allowed by <@U1>");
    expect(loadListener("sid-api")?.current?.waiting).toBe(false);
  });

  test("Always allow passes Claude Code's suggested rule back", async () => {
    saveListener(listener("api", { kind: "managed", bgId: "aaaa1111", current: task }));
    const suggestions = [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "git push:*" }], behavior: "allow", destination: "session" }];
    const pending = onPermissionRequest(input("sid-api", { permission_suggestions: suggestions }), port, { tick: 5 });
    await Bun.sleep(20);
    const id = postedValue(port, "perm_always");
    const a = loadApproval(id);
    if (!a) throw new Error("no approval");
    saveApproval({ ...a, status: "decided", decision: "always", by: "U1" });
    expect(await pending).toEqual({
      hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedPermissions: suggestions } },
    });
  });

  test("Deny tells the model it was denied", async () => {
    saveListener(listener("api", { kind: "managed", bgId: "aaaa1111", current: task }));
    const pending = onPermissionRequest(input("sid-api"), port, { tick: 5 });
    await Bun.sleep(20);
    const a = loadApproval(postedValue(port, "perm_deny"));
    if (!a) throw new Error("no approval");
    saveApproval({ ...a, status: "decided", decision: "deny", by: "U1" });
    const out = (await pending) as { hookSpecificOutput: { decision: { behavior: string } } };
    expect(out.hookSpecificOutput.decision.behavior).toBe("deny");
  });

  test("no answer in time: a Slack-started session denies, a terminal session falls back to the terminal", async () => {
    saveListener(listener("api", { kind: "managed", bgId: "aaaa1111", current: task }));
    const managed = (await onPermissionRequest(input("sid-api"), port, { waitMs: 30, tick: 5 })) as {
      hookSpecificOutput: { decision: { behavior: string } };
    };
    expect(managed.hookSpecificOutput.decision.behavior).toBe("deny");

    saveListener(listener("term", { current: task }));
    expect(await onPermissionRequest(input("sid-term"), port, { waitMs: 30, tick: 5 })).toBeUndefined();
    expect(port.updates.map((u) => u.text)).toEqual(["⌛ No answer in time", "⌛ No answer in time"]);
  });

  test("a long command with no way to attach it offers only Deny, and a forged Allow is refused", async () => {
    saveListener(listener("api", { kind: "managed", bgId: "aaaa1111", current: task }));
    const pending = onPermissionRequest(input("sid-api", { tool_input: { command: `echo ${"x".repeat(3000)}` } }), port, { waitMs: 300, tick: 5 });
    await Bun.sleep(20);
    const blocks = JSON.stringify(port.posted[0]?.blocks);
    expect(blocks).not.toContain("perm_allow");
    const id = postedValue(port, "perm_deny");
    const notes: string[] = [];
    const handler = createInteractionHandler({ update: async () => {}, respond: async (_u, t) => void notes.push(t) }, () => {});
    await handler({ type: "block_actions", user: { id: "U1" }, response_url: "https://x", actions: [{ action_id: "perm_allow", value: id }] });
    expect(notes[0]).toContain("not offered");
    expect(loadApproval(id)?.status).toBe("open");
    await pending;
  });

  test("a long command is attached in full when uploads work, and can then be allowed", async () => {
    saveListener(listener("api", { kind: "managed", bgId: "aaaa1111", current: task }));
    const files: string[] = [];
    const up = Object.assign(port, { uploadText: async (_c: string, _n: string, text: string) => void files.push(text) });
    const pending = onPermissionRequest(input("sid-api", { tool_input: { command: `echo ${"x".repeat(3000)}` } }), up, { waitMs: 300, tick: 5 });
    await Bun.sleep(20);
    expect(files[0]).toHaveLength(3005);
    expect(JSON.stringify(port.posted[0]?.blocks)).toContain("perm_allow");
    await pending;
  });

  test("Always allow is offered only for rules limited to this session", async () => {
    saveListener(listener("api", { kind: "managed", bgId: "aaaa1111", current: task }));
    const saved = [{ type: "addRules", rules: [{ toolName: "Bash" }], behavior: "allow", destination: "userSettings" }];
    const mode = [{ type: "setMode", mode: "bypassPermissions", destination: "session" }];
    void onPermissionRequest(input("sid-api", { permission_suggestions: [...saved, ...mode] }), port, { waitMs: 30, tick: 5 });
    await Bun.sleep(15);
    expect(JSON.stringify(port.posted[0]?.blocks)).not.toContain("perm_always");
    await Bun.sleep(40);
  });

  test("a click from someone not paired is ignored", async () => {
    saveListener(listener("api", { kind: "managed", bgId: "aaaa1111", current: task }));
    const pending = onPermissionRequest(input("sid-api"), port, { waitMs: 200, tick: 5 });
    await Bun.sleep(20);
    const id = postedValue(port, "perm_allow");
    const notes: string[] = [];
    const handler = createInteractionHandler({ update: async () => {}, respond: async (_u, t) => void notes.push(t) }, () => {});
    await handler({ type: "block_actions", user: { id: "UX" }, response_url: "https://x", actions: [{ action_id: "perm_allow", value: id }] });
    expect(loadApproval(id)?.status).toBe("open");
    expect(notes[0]).toContain("not paired");
    await pending;
  });

  test("a managed session with no current task asks in its newest thread", async () => {
    saveListener(listener("api", { kind: "managed", bgId: "aaaa1111", threads: { "1.0": 1, "2.0": 2 } }));
    void onPermissionRequest(input("sid-api"), port, { waitMs: 20, tick: 5 });
    await Bun.sleep(10);
    expect(port.posted[0]).toMatchObject({ channel: "D1", threadTs: "2.0" });
    await Bun.sleep(30);
  });
});

describe("the model's own questions", () => {
  let home: ReturnType<typeof tempHome>;
  let port: FakePort;
  beforeEach(() => {
    home = tempHome();
    port = new FakePort();
    saveConfig({ ...loadConfig(), allowlist: ["U1"], dmChannels: { U1: "D1" } });
  });
  afterEach(() => home.cleanup());

  const toolInput = {
    questions: [
      {
        question: "Which database?",
        header: "DB",
        multiSelect: false,
        options: [
          { label: "Postgres", description: "the usual" },
          { label: "SQLite", description: "simpler" },
        ],
      },
      { question: "Which checks?", header: "Checks", multiSelect: true, options: [{ label: "lint" }, { label: "tests" }, { label: "types" }] },
    ],
  };

  test("the tool's questions become a spec", () => {
    expect(specFromTool(toolInput)?.questions.map((q) => q.options.length)).toEqual([2, 3]);
    expect(specFromTool({ questions: [] })).toBeUndefined();
  });

  test("answers from Slack go back as the tool's answers", async () => {
    saveListener(listener("api", { kind: "managed", bgId: "aaaa1111", current: task }));
    const pending = onAskUserQuestion({ session_id: "sid-api", tool_name: "AskUserQuestion", tool_input: toolInput }, port, { tick: 5 });
    await Bun.sleep(20);
    const askId = postedValue(port, "submit");
    const s = loadAsk(askId);
    if (!s) throw new Error("no ask");
    saveAsk({
      ...s,
      status: "answered",
      answers: [
        { question: "Which database?", multiSelect: false, selected: ["SQLite"] },
        { question: "Which checks?", multiSelect: true, selected: ["lint", "tests"] },
      ],
    });
    const out = (await pending) as { hookSpecificOutput: { permissionDecision: string; updatedInput: { answers: Record<string, string> } } };
    expect(out.hookSpecificOutput.permissionDecision).toBe("allow");
    expect(out.hookSpecificOutput.updatedInput.answers).toEqual({ "Which database?": "SQLite", "Which checks?": "lint, tests" });
  });

  test("other tools and other sessions are left alone", async () => {
    expect(await onAskUserQuestion({ session_id: "sid-api", tool_name: "Bash", tool_input: {} }, port)).toBeUndefined();
    expect(await onAskUserQuestion({ session_id: "nobody", tool_name: "AskUserQuestion", tool_input: toolInput }, port)).toBeUndefined();
  });

  test("summaries show what is being approved, escaped", () => {
    expect(toolSummary("Bash", { command: "rm -rf build", description: "Clean" }).text).toContain("rm -rf build");
    const edit = toolSummary("Edit", { file_path: "/a/b.ts", old_string: "x < 1", new_string: "x <= 1" }).text;
    expect(edit).toContain("`/a/b.ts`");
    expect(edit).toContain("x &lt;= 1");
    expect(toolSummary("Write", { file_path: "/a", content: "hello" }).text).toContain("hello");
    expect(toolSummary("WebFetch", { url: "https://evil|<https://good>" }).text).not.toContain("<https");
    expect(toolSummary("Bash", { command: "echo ```; rm -rf /" }).text).not.toMatch(/```;/);
  });

  test("an input too long for the card is attached in full, or can only be denied", () => {
    const long = toolSummary("Write", { file_path: "/a", content: "y".repeat(3000) });
    expect(long.full).toHaveLength(3000);
    expect(long.text).toContain("Cut at 2500 of 3000");
    expect(toolSummary("Bash", { command: "ls" }).full).toBeUndefined();
  });
});
