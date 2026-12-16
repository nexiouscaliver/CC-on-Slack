import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadAsk, saveAsk, type AskState } from "../src/ask.ts";
import { loadConfig, saveConfig } from "../src/config.ts";
import { createInteractionHandler, type InteractPort } from "../src/interact.ts";
import { loadListener, saveListener } from "../src/registry.ts";
import { readFrom } from "../src/spool.ts";
import { listener, tempHome } from "./helpers.ts";

class FakePort implements InteractPort {
  updates: Array<{ ts: string; text: string; blocks?: unknown[] }> = [];
  notes: string[] = [];
  async update(_c: string, ts: string, text: string, blocks?: unknown[]) {
    this.updates.push({ ts, text, blocks });
  }
  async respond(_url: string, text: string) {
    this.notes.push(text);
  }
}

const ask = (extra: Partial<AskState> = {}): AskState => ({
  askId: "a1b2c3",
  sessionId: "sid-api",
  handle: "api",
  channel: "D1",
  threadTs: "100.1",
  messageTs: "100.5",
  spec: {
    questions: [
      { question: "When?", options: [{ label: "Now", recommended: true }, { label: "Later" }] },
      { question: "What?", multiSelect: true, options: [{ label: "X" }, { label: "Y" }, { label: "Z" }] },
    ],
  },
  createdAt: Date.now(),
  status: "open",
  waiterPid: null,
  ...extra,
});

const submit = (user = "U1", values: Record<string, unknown> = {
  q0: { pick: { selected_option: { value: "0" } } },
  q1: { pick: { selected_options: [{ value: "1" }, { value: "2" }] } },
}) => ({
  type: "block_actions",
  user: { id: user },
  response_url: "https://hooks.example/r",
  actions: [{ action_id: "submit", block_id: "submit", value: "a1b2c3", action_ts: "200.000300" }],
  state: { values },
});

describe("clicking Submit", () => {
  let home: ReturnType<typeof tempHome>;
  let port: FakePort;
  let handle: ReturnType<typeof createInteractionHandler>;
  beforeEach(() => {
    home = tempHome();
    port = new FakePort();
    handle = createInteractionHandler(port, () => {});
    saveConfig({ ...loadConfig(), policy: "allowlist", allowlist: ["U1"] });
    saveListener(listener("api", { current: { text: "t", channel: "D1", ts: "100.1", threadTs: "100.1", since: 0, waiting: true } }));
    saveAsk(ask());
  });
  afterEach(() => home.cleanup());

  test("answers replace the question and reach the session that asked", async () => {
    await handle(submit());
    expect(port.updates[0]!.ts).toBe("100.5");
    expect(port.updates[0]!.text).toContain("Now");
    const [ev] = readFrom(0).events;
    expect(ev).toMatchObject({ to: "sid-api", threadTs: "100.1", ts: "200.000300", askId: "a1b2c3" });
    expect(ev!.answers).toEqual([
      { question: "When?", multiSelect: false, selected: ["Now"] },
      { question: "What?", multiSelect: true, selected: ["Y", "Z"] },
    ]);
    expect(loadAsk("a1b2c3")).toMatchObject({ status: "answered", answeredBy: "U1" });
    expect(loadListener("sid-api")?.current?.waiting).toBe(false);
  });

  test("a second Submit is refused", async () => {
    await handle(submit());
    await handle(submit());
    expect(readFrom(0).events).toHaveLength(1);
    expect(port.notes).toEqual(["This question is already answered."]);
  });

  test("people who are not paired cannot answer", async () => {
    await handle(submit("U2"));
    expect(readFrom(0).events).toHaveLength(0);
    expect(loadAsk("a1b2c3")?.status).toBe("open");
    expect(port.notes[0]).toContain("not paired");
  });

  test("an unanswered single-choice question asks for a pick", async () => {
    await handle(submit("U1", { q1: { pick: { selected_options: [] } } }));
    expect(port.notes).toEqual(["Pick an answer for question 1 first."]);
    expect(loadAsk("a1b2c3")?.status).toBe("open");
  });

  test("a waiting `ask --wait` process gets the answer instead of the watcher", async () => {
    saveAsk(ask({ waiterPid: process.pid }));
    await handle(submit());
    expect(readFrom(0).events).toHaveLength(0);
    expect(loadAsk("a1b2c3")?.status).toBe("answered");
  });

  test("selection changes do nothing until Submit", async () => {
    await handle({ type: "block_actions", user: { id: "U1" }, actions: [{ action_id: "pick", block_id: "q0" }] });
    expect(port.updates).toHaveLength(0);
    expect(readFrom(0).events).toHaveLength(0);
  });
});
