import { escapeMrkdwn } from "./approve.ts";
import { loadConfig } from "./config.ts";
import { roots, shortPath as shortPathOf, type Control } from "./control.ts";
import { allListeners, isLive, terminalState, type Listener } from "./registry.ts";
import { fromSlack, messageLink, noPing } from "./slack.ts";
import { appendEvent } from "./spool.ts";

/**
 * Slack surfaces besides the DM: the "Send to a session" message shortcut and
 * the App Home dashboard. Everything they start ends up as an ordinary DM
 * thread with the bot, so replies, approvals and progress work the same way.
 */

export interface SurfacePort {
  postMarkdown(channel: string, markdown: string, threadTs?: string): Promise<string[]>;
  react(channel: string, ts: string, name: string): Promise<void>;
  openDm(user: string): Promise<string>;
  openView(triggerId: string, view: unknown): Promise<void>;
  publishHome(user: string, view: unknown): Promise<void>;
}

export interface ShortcutPayload {
  type?: string;
  callback_id?: string;
  trigger_id?: string;
  user?: { id: string };
  channel?: { id: string; name?: string };
  message?: { ts?: string; text?: string; user?: string; thread_ts?: string };
}

const NEW = "__new__";
const QUOTE_MAX = 2400; // private_metadata is capped at 3000 characters

type Block = Record<string, unknown>;
const plain = (text: string) => ({ type: "plain_text", text, emoji: true });
const md = (text: string): Block => ({ type: "section", text: { type: "mrkdwn", text } });

function sessionOptions(live: Listener[], allowNew: boolean) {
  return [
    ...live.map((l) => ({ text: plain(`${l.handle} · ${l.title}`.slice(0, 75)), value: l.sessionId })),
    ...(allowNew ? [{ text: plain("➕ A new session"), value: NEW }] : []),
  ];
}

function quote(text: string): string {
  return `> ${noPing(text).replace(/\n/g, "\n> ")}`;
}

/** The modal for sending a Slack message to a session. */
export function shortcutModal(p: ShortcutPayload, live: Listener[], canStart: boolean): unknown {
  const text = fromSlack(p.message?.text ?? "").slice(0, QUOTE_MAX);
  const options = sessionOptions(live, canStart);
  const meta = JSON.stringify({ channel: p.channel?.id, ts: p.message?.ts, author: p.message?.user, text });
  return {
    type: "modal",
    callback_id: "send_to_session",
    private_metadata: meta,
    title: plain("Send to a session"),
    submit: plain("Send"),
    close: plain("Cancel"),
    blocks: [
      md(`*The message*\n${escapeMrkdwn(quote(text.slice(0, 600) || "(no text)"))}`),
      options.length
        ? {
            type: "input",
            block_id: "session",
            label: plain("Session"),
            element: { type: "static_select", action_id: "v", options, initial_option: options[0] },
          }
        : md("⚠️ No session is listening, and no folder is allowed for new ones (`cc-on-slack dirs root <folder>` on the computer)."),
      {
        type: "input",
        block_id: "dir",
        optional: true,
        label: plain("Folder, for a new session"),
        element: { type: "plain_text_input", action_id: "v", placeholder: plain("an alias or a path inside an allowed folder") },
      },
      {
        type: "input",
        block_id: "note",
        optional: true,
        label: plain("What should it do with it?"),
        element: { type: "plain_text_input", action_id: "v", multiline: true, placeholder: plain("e.g. fix this bug, or reply with a summary") },
      },
    ],
  };
}

type Values = Record<string, Record<string, { value?: string | null; selected_option?: { value: string } | null }>>;

function shortTime(ms: number): string {
  const s = Math.round((Date.now() - ms) / 1000);
  return s < 60 ? `${s}s` : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`;
}

const ctx = (...texts: string[]): Block => ({ type: "context", elements: texts.map((text) => ({ type: "mrkdwn", text })) });

function stateLine(l: Listener): string {
  if (!l.current) {
    const t = terminalState(l);
    if (t === "needs-you") return `🟡 *Needs you in the terminal* · ${shortTime(l.activity?.since ?? Date.now())}`;
    if (t === "working") return `🟢 *Working in the terminal* · ${shortTime(l.activity?.since ?? Date.now())}`;
    return "⚪ *Idle*";
  }
  if (l.current.waiting) return `🟡 *Waiting on you* · ${shortTime(l.current.since)}`;
  return `🟢 *Working* · ${shortTime(l.current.since)}`;
}

function sessionBlocks(l: Listener): Block[] {
  const title = l.title && l.title !== l.handle ? `  ${escapeMrkdwn(l.title.slice(0, 80))}` : "";
  const task = l.current ? `\n>${escapeMrkdwn(l.current.text.replace(/\s+/g, " ").slice(0, 140))}` : "";
  const note = l.current?.note ? `\n_${escapeMrkdwn(l.current.note.slice(0, 140))}_` : "";
  const managed = l.kind === "managed";
  const accessory = managed
    ? {
        type: "overflow",
        action_id: "home_session",
        options: [
          ...(l.current ? [{ text: plain("Stop this turn"), value: JSON.stringify({ a: "stop", h: l.handle }) }] : []),
          { text: plain("Show context"), value: JSON.stringify({ a: "context", h: l.handle }) },
          { text: plain("Compact"), value: JSON.stringify({ a: "compact", h: l.handle }) },
          { text: plain("End session"), value: JSON.stringify({ a: "end", h: l.handle }) },
        ],
      }
    : undefined;
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: `*${escapeMrkdwn(l.handle)}*${title}\n${stateLine(l)}${task}${note}` },
      ...(accessory ? { accessory } : {}),
    },
    {
      type: "actions",
      elements: [{ type: "button", action_id: "home_send", value: l.sessionId, text: plain("Send a task") }],
    },
    ctx(
      [
        managed ? "Started from Slack" : "Terminal session",
        escapeMrkdwn(shortPathOf(l.cwd)),
        ...(l.model ? [escapeMrkdwn(l.model)] : []),
        `${l.handled} task${l.handled === 1 ? "" : "s"} done`,
      ].join("  ·  "),
    ),
  ];
}

/** The App Home tab: who is listening, what they are doing, and the controls. */
export function homeView(listeners: Listener[] = allListeners()): unknown {
  const cfg = loadConfig();
  const live = listeners.filter((l) => isLive(l));
  const working = live.filter((l) => l.current && !l.current.waiting).length;
  const waiting = live.filter((l) => l.current?.waiting).length;
  const canStart = roots(cfg).length > 0;
  const summary = live.length
    ? [`${live.length} listening`, ...(working ? [`${working} working`] : []), ...(waiting ? [`${waiting} waiting on you`] : [])].join("  ·  ")
    : "No session is listening";
  const blocks: Block[] = [
    { type: "header", text: plain("Your sessions") },
    ctx(`${summary}  ·  updated ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`),
    {
      type: "actions",
      elements: [
        ...(canStart ? [{ type: "button", action_id: "home_new", style: "primary", text: plain("New session") }] : []),
        { type: "button", action_id: "home_refresh", text: plain("Refresh") },
      ],
    },
    { type: "divider" },
  ];
  if (!live.length) {
    blocks.push(md(canStart ? "Start one with *New session*, or send `!new <task>` to the bot." : "Run `/cc-on-slack:inbox` in a Claude Code session, or allow a folder on the computer (`cc-on-slack dirs root <folder>`) to start sessions from here."));
  }
  live.forEach((l, i) => {
    if (i) blocks.push({ type: "divider" });
    blocks.push(...sessionBlocks(l));
  });
  const list = (items: string[], empty: string) => (items.length ? items.map((x) => escapeMrkdwn(x)).join(", ") : empty);
  blocks.push(
    { type: "divider" },
    { type: "header", text: plain("Setup") },
    {
      type: "section",
      fields: [
        { type: "mrkdwn", text: `*Folders*\n${list(roots(cfg).map((r) => shortPathOf(r)), "_none yet_")}` },
        { type: "mrkdwn", text: `*Secrets*\n${list(cfg.secrets, "_none_")}` },
        { type: "mrkdwn", text: `*Variables*\n${list(Object.keys(cfg.env), "_none_")}` },
        { type: "mrkdwn", text: `*Unsafe modes*\n${cfg.allowUnsafeModes ? "allowed" : "off"}` },
      ],
    },
    ctx("Folders and unsafe modes are changed on the computer. Secrets and variables: `!secret set NAME`, `!env set NAME=value` in the DM."),
    { type: "divider" },
    ctx(
      "*DM:* `name: task`  ·  `!new <task>`  ·  `$ command`  ·  `!help`",
      "*Channel:* `@CC on Slack name: task`  ·  *Any message:* ⋯ → *Send to a session*",
    ),
  );
  return { type: "home", blocks };
}

function sendModal(l: Listener): unknown {
  return {
    type: "modal",
    callback_id: "home_send",
    private_metadata: l.sessionId,
    title: plain("Send a task"),
    submit: plain("Send"),
    close: plain("Cancel"),
    blocks: [
      ctx(`To *${escapeMrkdwn(l.handle)}* in ${escapeMrkdwn(shortPathOf(l.cwd))}. The answer comes in your DM with the bot.`),
      { type: "input", block_id: "task", label: plain("Task"), element: { type: "plain_text_input", action_id: "v", multiline: true } },
    ],
  };
}

function newSessionModal(): unknown {
  return {
    type: "modal",
    callback_id: "home_new",
    title: plain("New session"),
    submit: plain("Start"),
    close: plain("Cancel"),
    blocks: [
      {
        type: "input",
        block_id: "task",
        label: plain("Task"),
        element: { type: "plain_text_input", action_id: "v", multiline: true },
      },
      {
        type: "input",
        block_id: "dir",
        optional: true,
        label: plain("Folder"),
        element: { type: "plain_text_input", action_id: "v", placeholder: plain("an alias or path; empty for the default") },
      },
      {
        type: "input",
        block_id: "model",
        optional: true,
        label: plain("Model"),
        element: {
          type: "static_select",
          action_id: "v",
          placeholder: plain("default"),
          options: ["opus", "sonnet", "haiku"].map((m) => ({ text: plain(m), value: m })),
        },
      },
      {
        type: "input",
        block_id: "name",
        optional: true,
        label: plain("Name"),
        element: { type: "plain_text_input", action_id: "v", placeholder: plain("short handle, e.g. api") },
      },
    ],
  };
}

export function createSurfaces(port: SurfacePort, control: Control | undefined, log: (line: string) => void) {
  const paired = (user?: string) => !!user && loadConfig().allowlist.includes(user);

  async function dmOf(user: string): Promise<string> {
    return loadConfig().dmChannels?.[user] ?? port.openDm(user);
  }

  async function refreshHome(user: string): Promise<void> {
    await port.publishHome(user, homeView()).catch((err) => log(`home: ${(err as Error).message}`));
  }

  /** Post the task in the user's DM and hand it to a session, or start a new one there. */
  async function sendTask(user: string, sessionId: string, task: string, header: string, opts: { dir?: string; model?: string; name?: string } = {}) {
    const dm = await dmOf(user);
    const live = allListeners().filter((l) => isLive(l));
    const to = live.find((l) => l.sessionId === sessionId);
    const label = to ? `\`${to.handle}\`` : "a new session";
    const [ts] = await port.postMarkdown(dm, `📨 **Task for ${label}**${header}\n${quote(task.slice(0, 2800))}`);
    if (!ts) throw new Error("posting the task returned no ts");
    if (!to) {
      if (!control) return;
      const o: Record<string, string> = {};
      if (opts.dir) o.dir = opts.dir;
      if (opts.model) o.model = opts.model;
      if (opts.name) o.name = opts.name;
      await control.startSession({ user, channel: dm, ts, threadTs: ts }, { cmd: "new", opts: o, rest: task });
      return;
    }
    appendEvent({ to: to.sessionId, handle: to.handle, channel: dm, ts, threadTs: ts, text: task, link: messageLink(loadConfig().team?.url, dm, ts) });
    await port.react(dm, ts, "eyes").catch(() => {});
    if (control) await control.ensureAwake(to).catch((err) => log(`wake ${to.handle}: ${(err as Error).message}`));
    log(`surface ${ts} -> ${to.handle}`);
  }

  return {
    /** A message shortcut: open the form. */
    async onShortcut(p: ShortcutPayload): Promise<void> {
      if (p.callback_id !== "send_to_session" || !p.trigger_id) return;
      if (!paired(p.user?.id)) return log(`shortcut ignored: ${p.user?.id} is not paired`);
      const live = allListeners().filter((l) => isLive(l));
      await port.openView(p.trigger_id, shortcutModal(p, live, roots(loadConfig()).length > 0));
    },

    async onHomeOpened(ev: { user?: string; tab?: string }): Promise<void> {
      if (ev.tab !== "home" || !ev.user) return;
      log(`home opened by ${ev.user}`);
      if (!paired(ev.user)) {
        await port.publishHome(ev.user, { type: "home", blocks: [{ type: "header", text: plain("CC on Slack") }, md("This bot belongs to someone else, so there is nothing to show here.")] }).catch(() => {});
        return;
      }
      await refreshHome(ev.user);
    },

    async onAction(action: { action_id: string; value?: string; selected_option?: { value: string } }, p: { user?: { id: string }; trigger_id?: string }): Promise<boolean> {
      const user = p.user?.id;
      if (action.action_id === "home_refresh" && user) {
        await refreshHome(user);
        return true;
      }
      if (action.action_id === "home_send" && p.trigger_id) {
        const l = allListeners().find((x) => x.sessionId === action.value && isLive(x));
        if (l) await port.openView(p.trigger_id, sendModal(l));
        else if (user) await refreshHome(user);
        return true;
      }
      if (action.action_id === "home_new" && p.trigger_id) {
        await port.openView(p.trigger_id, newSessionModal());
        return true;
      }
      if (action.action_id === "home_session" && user && control) {
        let v: { a?: string; h?: string } = {};
        try {
          v = JSON.parse(action.selected_option?.value ?? "{}");
        } catch {
          return true;
        }
        if (!v.a || !v.h || !["stop", "context", "compact", "end"].includes(v.a)) return true;
        const dm = await dmOf(user);
        const [ts] = await port.postMarkdown(dm, `🏠 From App Home: \`!${v.a} ${v.h}\``);
        if (ts) await control.handle({ cmd: v.a, opts: {}, rest: v.h }, { user, channel: dm, ts, threadTs: ts });
        await refreshHome(user);
        return true;
      }
      return false;
    },

    async onViewSubmission(p: { user?: { id: string }; view?: { callback_id?: string; private_metadata?: string; state?: { values?: Values } } }): Promise<boolean> {
      const user = p.user?.id;
      const id = p.view?.callback_id;
      if (id !== "send_to_session" && id !== "home_new" && id !== "home_send") return false;
      if (!user || !paired(user)) return true;
      const values = p.view?.state?.values ?? {};
      const get = (block: string) => {
        const v = values[block]?.v;
        return (v?.selected_option?.value ?? v?.value ?? "").trim();
      };
      if (id === "home_send") {
        const task = get("task");
        if (task && p.view?.private_metadata) await sendTask(user, p.view.private_metadata, task, " (from App Home)");
        await refreshHome(user);
        return true;
      }
      if (id === "home_new") {
        const task = get("task");
        if (task) await sendTask(user, NEW, task, " (from App Home)", { dir: get("dir"), model: get("model"), name: get("name") });
        await refreshHome(user);
        return true;
      }
      let meta: { channel?: string; ts?: string; author?: string; text?: string } = {};
      try {
        meta = JSON.parse(p.view?.private_metadata ?? "{}");
      } catch {
        return true;
      }
      const sessionId = get("session");
      if (!sessionId) return true;
      const note = get("note") || "Look at this Slack message and act on it.";
      const link = meta.channel && meta.ts ? messageLink(loadConfig().team?.url, meta.channel, meta.ts) : undefined;
      const task = `${note}\n\nThe Slack message${meta.author ? ` from <@${meta.author}>` : ""}${link ? ` (${link})` : ""}:\n${quote(meta.text || "(no text)")}`;
      const header = meta.channel ? ` (a message from <#${meta.channel}>)` : "";
      await sendTask(user, sessionId, task, header, { dir: get("dir") });
      return true;
    },
  };
}

export type Surfaces = ReturnType<typeof createSurfaces>;

/** `<@BOT> name: task` in a channel: the text after the mention, or undefined if it is not for this bot. */
export function stripMention(text: string, botUserId?: string): string | undefined {
  if (!botUserId) return undefined;
  const m = new RegExp(`^\\s*<@${botUserId}(?:\\|[^>]*)?>[\\s,:]*`).exec(text);
  return m ? text.slice(m[0].length).trim() : undefined;
}
