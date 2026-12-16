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

  test("summaries show what is being approved", () => {
    expect(toolSummary("Bash", { command: "rm -rf build", description: "Clean" })).toContain("rm -rf build");
    expect(toolSummary("Edit", { file_path: "/a/b.ts" })).toBe("`/a/b.ts`");
  });
});
