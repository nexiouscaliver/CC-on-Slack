import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadConfig, saveConfig } from "../src/config.ts";
import { combineExtras, createMessageHandler } from "../src/daemon.ts";
import { createExtraActions, createInteractionHandler } from "../src/interact.ts";
import { saveListener } from "../src/registry.ts";
import { readFrom } from "../src/spool.ts";
import { createSurfaces, homeView, shortcutModal, stripMention } from "../src/surfaces.ts";
import { listener, tempHome } from "./helpers.ts";

class FakeSlack {
  posts: Array<{ channel: string; text: string; threadTs?: string }> = [];
  reactions: string[] = [];
  views: unknown[] = [];
  homes: Array<{ user: string; view: unknown }> = [];
  async postMarkdown(channel: string, text: string, threadTs?: string) {
    this.posts.push({ channel, text, threadTs });
    return [`7.${this.posts.length}`];
  }
  async postBlocks(_c: string, _b: unknown[], _t: string) {
    return "8.1";
  }
  async update() {}
  async react(_c: string, _ts: string, name: string) {
    this.reactions.push(name);
  }
  async openDm() {
    return "DNEW";
  }
  async openView(_t: string, view: unknown) {
    this.views.push(view);
  }
  async publishHome(user: string, view: unknown) {
    this.homes.push({ user, view });
  }
}

let home: ReturnType<typeof tempHome>;
let slack: FakeSlack;
beforeEach(() => {
  home = tempHome();
  slack = new FakeSlack();
  saveConfig({ ...loadConfig(), botUserId: "UBOT", allowlist: ["U1"], dmChannels: { U1: "D1" } });
});
afterEach(() => home.cleanup());

let n = 0;
const mention = (user: string, text: string, extra: Record<string, unknown> = {}) => ({
  type: "app_mention",
  channel: "C1",
  user,
  text,
  ts: `${1800000000 + n++}.000100`,
  ...extra,
});

describe("@mention in a channel", () => {
  test("the mention is stripped and the task goes to the named session, answered in the channel's thread", async () => {
    saveListener(listener("api"));
    saveListener(listener("web"));
    const handle = createMessageHandler(slack, () => {});
    await handle(mention("U1", "<@UBOT> api: run the tests"));
    const ev = readFrom(0).events[0];
    expect(ev).toMatchObject({ to: "sid-api", channel: "C1", text: "run the tests" });
    expect(ev?.threadTs).toBe(ev?.ts);
    expect(slack.reactions).toEqual(["eyes"]);
  });

  test("someone not paired is ignored, and no pairing code is posted in a channel", async () => {
    saveListener(listener("api"));
    const handle = createMessageHandler(slack, () => {});
    await handle(mention("U9", "<@UBOT> api: rm -rf"));
    expect(readFrom(0).events).toHaveLength(0);
    expect(slack.posts).toHaveLength(0);
    expect(loadConfig().pending).toHaveLength(0);
  });

  test("a mention does not change which DM the bot uses", async () => {
    saveListener(listener("api"));
    await createMessageHandler(slack, () => {})(mention("U1", "<@UBOT> hello"));
    expect(loadConfig().dmChannels).toEqual({ U1: "D1" });
  });

  test("commands and slash commands are refused in a channel; only tasks, sessions and help work there", async () => {
    saveListener(listener("api"));
    saveConfig({ ...loadConfig(), env: { REGION: "eu-secret-ish" } });
    const control = { handle: async () => { throw new Error("must not run"); }, runSlash: async () => { throw new Error("must not run"); }, ensureAwake: async () => {}, startSession: async () => undefined };
    const handle = createMessageHandler(slack, () => {}, control as never);
    for (const t of ["<@UBOT> !env", "<@UBOT> $ cat ~/.ssh/id_rsa", "<@UBOT> !status", "<@UBOT> api: /context", "<@UBOT> status"]) {
      await handle(mention("U1", t));
    }
    expect(slack.posts.map((p) => p.text).every((t) => t.includes("only in your DM") || t.includes("Listening"))).toBe(true);
    expect(JSON.stringify(slack.posts)).not.toContain("eu-secret-ish");
    expect(readFrom(0).events).toHaveLength(0);
    slack.posts = [];
    await handle(mention("U1", "<@UBOT> sessions"));
    expect(slack.posts[0]?.text).toContain("api");
  });

  test("only a leading mention of this bot counts", () => {
    expect(stripMention("<@UBOT> api: x", "UBOT")).toBe("api: x");
    expect(stripMention("<@UBOT|cc>, hi", "UBOT")).toBe("hi");
    expect(stripMention("hey <@UBOT> x", "UBOT")).toBeUndefined();
    expect(stripMention("<@UOTHER> x", "UBOT")).toBeUndefined();
  });
});

describe("the message shortcut", () => {
  const payload = {
    type: "message_action",
    callback_id: "send_to_session",
    trigger_id: "t1",
    user: { id: "U1" },
    channel: { id: "C5" },
    message: { ts: "55.5", text: "the build is broken <https://x>", user: "U7" },
  };

  test("opens a form listing the sessions, and sends the message with the note to the one picked", async () => {
    saveListener(listener("api"));
    const surfaces = createSurfaces(slack, undefined, () => {});
    const handler = createInteractionHandler({ update: async () => {}, respond: async () => {} }, () => {}, combineExtras(createExtraActions(slack, () => {}), surfaces));
    await handler(payload);
    const view = slack.views[0] as { callback_id: string; private_metadata: string; blocks: unknown[] };
    expect(view.callback_id).toBe("send_to_session");
    expect(JSON.stringify(view.blocks)).toContain("sid-api");

    await handler({
      type: "view_submission",
      user: { id: "U1" },
      view: {
        callback_id: "send_to_session",
        private_metadata: view.private_metadata,
        state: { values: { session: { v: { selected_option: { value: "sid-api" } } }, note: { v: { value: "fix it" } }, dir: { v: { value: null } } } },
      },
    });
    expect(slack.posts[0]).toMatchObject({ channel: "D1" });
    expect(slack.posts[0]?.text).toContain("Task for `api`");
    const ev = readFrom(0).events[0];
    expect(ev).toMatchObject({ to: "sid-api", channel: "D1", ts: "7.1", threadTs: "7.1" });
    expect(ev?.text).toContain("fix it");
    expect(ev?.text).toContain("> the build is broken");
    expect(ev?.text).toContain("<@U7>");
  });

  test("ignored for someone not paired", async () => {
    saveListener(listener("api"));
    const surfaces = createSurfaces(slack, undefined, () => {});
    await surfaces.onShortcut({ ...payload, user: { id: "U9" } });
    expect(slack.views).toHaveLength(0);
    expect(await surfaces.onViewSubmission({ user: { id: "U9" }, view: { callback_id: "send_to_session", state: { values: {} } } })).toBe(true);
    expect(readFrom(0).events).toHaveLength(0);
  });

  test("offers a new session only when folders are allowed", () => {
    const without = JSON.stringify(shortcutModal(payload, [], false));
    expect(without).not.toContain("__new__");
    expect(JSON.stringify(shortcutModal(payload, [], true))).toContain("__new__");
  });
});

describe("App Home", () => {
  test("shows each session with its state, and controls only for sessions started from Slack", () => {
    saveListener(listener("api", { kind: "managed", bgId: "aaaa1111", current: { text: "run tests", channel: "D1", ts: "1", threadTs: "1", since: Date.now(), note: "3 of 5" } }));
    saveListener(listener("term"));
    const blocks = JSON.stringify((homeView() as { blocks: unknown[] }).blocks);
    expect(blocks).toContain("*api*");
    expect(blocks).toContain("Working");
    expect(blocks).toContain("3 of 5");
    expect(blocks).toContain("*term*");
    expect(blocks.match(/home_send/g)).toHaveLength(2);
    expect(blocks.match(/home_session/g)).toHaveLength(1);
    expect(blocks).not.toContain("home_new"); // no folder allowed yet
    saveConfig({ ...loadConfig(), roots: [home.dir] });
    expect(JSON.stringify(homeView())).toContain("home_new");
  });

  test("published for a paired user; a stranger sees only how to pair", async () => {
    const surfaces = createSurfaces(slack, undefined, () => {});
    await surfaces.onHomeOpened({ user: "U1", tab: "home" });
    await surfaces.onHomeOpened({ user: "U9", tab: "home" });
    await surfaces.onHomeOpened({ user: "U1", tab: "messages" });
    expect(slack.homes.map((h) => h.user)).toEqual(["U1", "U9"]);
    expect(JSON.stringify(slack.homes[1]?.view)).toContain("belongs to someone else");
    expect(JSON.stringify(slack.homes[1]?.view)).not.toContain("home_new");
  });
});
