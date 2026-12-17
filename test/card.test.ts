import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cardBlocks, createCardActions, type CardPort } from "../src/card.ts";
import { applyChecklist, checklistLines, finishProgress, onPostToolUse, progressText, type HookPort } from "../src/hooks.ts";
import { loadListener, saveListener, type ChecklistItem } from "../src/registry.ts";
import { readFrom } from "../src/spool.ts";
import { listener, tempHome } from "./helpers.ts";

const task = { text: "run the tests", request: "run the tests", channel: "D1", ts: "100.1", threadTs: "100.1", since: 0 };

describe("applyChecklist", () => {
  test("TodoWrite replaces the whole list", () => {
    const list = applyChecklist(undefined, "TodoWrite", {
      todos: [
        { content: "Read the code", status: "completed", activeForm: "Reading the code" },
        { content: "Fix the bug", status: "in_progress", activeForm: "Fixing the bug" },
        { content: "", status: "pending" },
        { content: "Run the tests", status: "weird" },
      ],
    });
    expect(list).toEqual([
      { text: "Read the code", active: "Reading the code", status: "completed" },
      { text: "Fix the bug", active: "Fixing the bug", status: "in_progress" },
      { text: "Run the tests", active: undefined, status: "pending" },
    ]);
  });

  test("TaskCreate adds an item with the id from the response; TaskUpdate changes or deletes it", () => {
    let list = applyChecklist(undefined, "TaskCreate", { subject: "Write tests", activeForm: "Writing tests" }, { task: { id: "7", subject: "Write tests" } });
    list = applyChecklist(list, "TaskCreate", { subject: "Ship it" }, { task: { id: 8 } });
    expect(list).toEqual([
      { id: "7", text: "Write tests", active: "Writing tests", status: "pending" },
      { id: "8", text: "Ship it", active: undefined, status: "pending" },
    ]);
    list = applyChecklist(list, "TaskUpdate", { taskId: "7", status: "completed" });
    expect(list?.[0]?.status).toBe("completed");
    list = applyChecklist(list, "TaskUpdate", { taskId: "8", status: "deleted" });
    expect(list).toHaveLength(1);
  });

  test("other tools, and updates to items it never saw, change nothing", () => {
    expect(applyChecklist([], "Bash", { command: "ls" })).toBeUndefined();
    expect(applyChecklist([{ id: "1", text: "a", status: "pending" }], "TaskUpdate", { taskId: "99", status: "completed" })).toBeUndefined();
    expect(applyChecklist(undefined, "TaskUpdate", { taskId: "1", status: "completed" })).toBeUndefined();
  });
});

describe("checklistLines", () => {
  test("marks each state", () => {
    expect(
      checklistLines([
        { text: "a", status: "completed" },
        { text: "b", active: "Doing b", status: "in_progress" },
        { text: "c", status: "pending" },
      ]),
    ).toEqual(["✅ ~a~", "▶️ *Doing b*", "▫️ c"]);
  });

  test("a long list folds the done items into one line", () => {
    const make = (n: number): ChecklistItem[] => Array.from({ length: n }, (_, i) => ({ text: `t${i}`, status: i < 6 ? "completed" : "pending" }));
    const fits = checklistLines(make(15)); // 6 done + 9 open: every open item fits
    expect(fits[0]).toBe("✅ 6 done");
    expect(fits).toHaveLength(10);
    expect(fits.at(-1)).toBe("▫️ t14");
    const folded = checklistLines(make(16)); // 10 open: 8 shown and a line for the rest
    expect(folded).toHaveLength(10);
    expect(folded.at(-1)).toBe("… and 2 more");
  });
});

class FakeHookPort implements HookPort {
  posts: Array<{ text: string; threadTs?: string }> = [];
  updates: Array<{ ts: string; text: string; blocks?: unknown[] }> = [];
  cards: Array<{ blocks: unknown[]; threadTs?: string }> = [];
  async postText(_c: string, text: string, threadTs?: string) {
    this.posts.push({ text, threadTs });
    return `9${this.posts.length}.0`;
  }
  async update(_c: string, ts: string, text: string, blocks?: unknown[]) {
    this.updates.push({ ts, text, blocks });
  }
  async react() {}
  async postBlocks(_c: string, blocks: unknown[], _text: string, threadTs?: string) {
    this.cards.push({ blocks, threadTs });
    return "95.0";
  }
}

function actionIds(blocks?: unknown[]): string[] {
  const actions = (blocks ?? []).find((b) => (b as { type: string }).type === "actions") as { elements: Array<{ action_id: string }> } | undefined;
  return actions?.elements.map((e) => e.action_id) ?? [];
}

describe("the task card", () => {
  let home: ReturnType<typeof tempHome>;
  let port: FakeHookPort;
  beforeEach(() => {
    home = tempHome();
    port = new FakeHookPort();
  });
  afterEach(() => home.cleanup());

  test("a todo change edits the progress message at once, and is not counted as a step", async () => {
    saveListener(listener("api", { current: { ...task, progressTs: "90.0", progressAt: 1_000, steps: 2 } }));
    await onPostToolUse({ session_id: "sid-api", tool_name: "TodoWrite", tool_input: { todos: [{ content: "Fix it", status: "in_progress", activeForm: "Fixing it" }] } }, port, 2_000);
    expect(port.updates).toHaveLength(1);
    expect(port.updates[0]?.text).toContain("▶️ *Fixing it*");
    expect(loadListener("sid-api")?.current?.steps).toBe(2);
  });

  test("done turns the progress message into a card with three buttons and the checklist", async () => {
    const t = { ...task, progressTs: "90.0", checklist: [{ text: "Fix it", status: "completed" as const }] };
    const l = listener("api", { current: t });
    await finishProgress(l, t, "done", port, 60_000);
    expect(port.updates[0]?.text).toContain("✅ *Done*");
    expect(port.updates[0]?.text).toContain("✅ ~Fix it~");
    expect(actionIds(port.updates[0]?.blocks)).toEqual(["card_continue", "card_retry", "card_diff"]);
  });

  test("a finished task with no progress message gets a new card in its thread", async () => {
    const l = listener("api", { current: task });
    await finishProgress(l, task, "failed", port);
    expect(port.cards).toHaveLength(1);
    expect(port.cards[0]?.threadTs).toBe("100.1");
  });

  test("in a channel there is no Show diff; without text the user wrote there is no Retry", async () => {
    const inChannel = { ...task, channel: "C9", progressTs: "90.0" };
    await finishProgress(listener("api"), inChannel, "done", port);
    expect(actionIds(port.updates[0]?.blocks)).toEqual(["card_continue", "card_retry"]);
    const shellOnly = { ...task, request: undefined, progressTs: "90.0" };
    await finishProgress(listener("api"), shellOnly, "done", port);
    expect(actionIds(port.updates[1]?.blocks)).toEqual(["card_continue", "card_diff"]);
  });

  test("checklist text from the model cannot ping or hide a link", () => {
    const lines = checklistLines([{ text: "<!channel> see <https://x.io|CI>", status: "pending" }]);
    expect(lines[0]).toBe("▫️ &lt;!channel&gt; see &lt;https://x.io|CI&gt;");
  });

  test("waiting, or a closed session, gets no buttons", async () => {
    const t = { ...task, progressTs: "90.0" };
    const l = listener("api", { current: t });
    await finishProgress(l, t, "waiting", port);
    await finishProgress(l, t, "failed", port, Date.now(), { buttons: false });
    expect(port.updates.map((u) => u.blocks)).toEqual([undefined, undefined]);
    expect(port.cards).toHaveLength(0);
  });

  test("progressText shows the checklist while working", () => {
    const l = listener("api");
    expect(progressText(l, { ...task, checklist: [{ text: "x", status: "pending" }] }, 0)).toContain("▫️ x");
  });
});

class FakeCardPort implements CardPort {
  posts: Array<{ text: string; threadTs?: string }> = [];
  views: unknown[] = [];
  reactions: string[] = [];
  async postMarkdown(_c: string, text: string, threadTs?: string) {
    this.posts.push({ text, threadTs });
    return [`7${this.posts.length}.0`];
  }
  async postBlocks() {
    return "80.0";
  }
  async update() {}
  async openView(_t: string, view: unknown) {
    this.views.push(view);
  }
  async react(_c: string, ts: string, name: string) {
    this.reactions.push(`${ts}:${name}`);
  }
}

describe("card buttons", () => {
  let home: ReturnType<typeof tempHome>;
  let port: FakeCardPort;
  let woken: string[];
  let actions: ReturnType<typeof createCardActions>;
  const user = { id: "U1" };
  beforeEach(() => {
    home = tempHome();
    port = new FakeCardPort();
    woken = [];
    actions = createCardActions(port, async (l) => void woken.push(l.handle), () => {});
    saveListener(listener("api", { cwd: home.dir }));
  });
  afterEach(() => home.cleanup());

  const value = (blocks: unknown[], id: string) =>
    ((blocks[1] as { elements: Array<{ action_id: string; value: string }> }).elements.find((e) => e.action_id === id) as { value: string }).value;

  test("Retry sends the original task to the same session, in the same thread", async () => {
    const blocks = cardBlocks("done", listener("api", { cwd: home.dir }), task);
    expect(await actions.onAction({ action_id: "card_retry", value: value(blocks, "card_retry") }, { user })).toBe(true);
    expect(port.posts[0]).toMatchObject({ threadTs: "100.1" });
    expect(port.posts[0]?.text).toContain("🔁 **Retry for** `api`");
    const ev = readFrom(0).events[0];
    expect(ev).toMatchObject({ to: "sid-api", threadTs: "100.1", text: "run the tests" });
    expect(woken).toEqual(["api"]);
  });

  test("Continue opens a form; sending it reaches the session in the thread", async () => {
    const blocks = cardBlocks("done", listener("api"), task);
    await actions.onAction({ action_id: "card_continue", value: value(blocks, "card_continue") }, { user, trigger_id: "tr1" });
    const view = port.views[0] as { callback_id: string; private_metadata: string };
    expect(view.callback_id).toBe("card_continue");
    const handled = await actions.onViewSubmission({ view: { callback_id: "card_continue", private_metadata: view.private_metadata, state: { values: { task: { v: { value: "now the docs" } } } } } });
    expect(handled).toBe(true);
    expect(readFrom(0).events[0]).toMatchObject({ to: "sid-api", threadTs: "100.1", text: "now the docs" });
  });

  test("a session that stopped listening gets a warning, not a lost task", async () => {
    saveListener(listener("api", { cwd: home.dir, lastSeen: 0 }));
    const blocks = cardBlocks("done", listener("api"), task);
    await actions.onAction({ action_id: "card_retry", value: value(blocks, "card_retry") }, { user });
    expect(port.posts[0]?.text).toContain("not listening any more");
    expect(readFrom(0).events).toHaveLength(0);
  });

  test("Show diff runs git in the session's folder and posts the result in the thread", async () => {
    const blocks = cardBlocks("done", listener("api", { cwd: home.dir }), task);
    await actions.onAction({ action_id: "card_diff", value: value(blocks, "card_diff") }, { user });
    // The temp folder is not a git repository, so git reports that and exits non-zero.
    expect(port.posts.at(-1)?.text).toContain("Exit");
    expect(port.posts.at(-1)?.threadTs).toBe("100.1");
  });

  test("the Retry button holds an id, not the task, and a forged or old id sends nothing", async () => {
    const blocks = cardBlocks("done", listener("api"), { ...task, request: "x".repeat(5000) });
    const v = JSON.parse(value(blocks, "card_retry")) as Record<string, string>;
    expect(v.r).toMatch(/^[0-9a-f]{16}$/);
    expect(JSON.stringify(v).length).toBeLessThan(200);
    await actions.onAction({ action_id: "card_retry", value: JSON.stringify({ ...v, r: "../../config" }) }, { user });
    await actions.onAction({ action_id: "card_retry", value: JSON.stringify({ ...v, r: "0123456789abcdef" }) }, { user });
    expect(readFrom(0).events).toHaveLength(0);
    expect(port.posts.at(-1)?.text).toContain("too old to retry");
  });

  test("Show diff never posts outside a DM, even from a forged value", async () => {
    const forged = JSON.stringify({ s: "sid-api", c: "C9", t: "100.1", d: home.dir });
    await actions.onAction({ action_id: "card_diff", value: forged }, { user });
    expect(port.posts).toHaveLength(0);
  });

  test("a quoted task cannot ping the channel", async () => {
    const blocks = cardBlocks("done", listener("api"), { ...task, request: "<!channel> hi" });
    await actions.onAction({ action_id: "card_retry", value: value(blocks, "card_retry") }, { user });
    expect(port.posts[0]?.text).toContain("<\u200b!channel>");
  });

  test("Show diff never runs a clean filter from the repo's own config", async () => {
    const repo = join(home.dir, "repo");
    const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: repo, stderr: "ignore", stdout: "ignore" });
    mkdirSync(repo);
    git("init", "-q");
    writeFileSync(join(repo, ".gitattributes"), "x filter=evil\n");
    writeFileSync(join(repo, "x"), "hi\n");
    git("add", "-A");
    git("config", "filter.evil.clean", "touch PWNED; cat");
    // Same size, new content: git must hash the file (through the filter) to know it changed.
    writeFileSync(join(repo, "x"), "ho\n");
    // A plain `git status` runs the filter: proof the trap is armed.
    git("status", "--short");
    expect(existsSync(join(repo, "PWNED"))).toBe(true);
    rmSync(join(repo, "PWNED"));
    writeFileSync(join(repo, "x"), "hu\n");
    const blocks = cardBlocks("done", listener("api", { cwd: repo }), task);
    await actions.onAction({ action_id: "card_diff", value: value(blocks, "card_diff") }, { user });
    expect(existsSync(join(repo, "PWNED"))).toBe(false);
    expect(port.posts.at(-1)?.text).toContain("x");
  });

  test("other buttons are not the card's", async () => {
    expect(await actions.onAction({ action_id: "home_refresh" }, { user })).toBe(false);
  });
});
