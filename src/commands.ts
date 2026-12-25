import { homedir } from "node:os";
import { loadConfig, updateConfig, type Config } from "./config.ts";
import { allListeners, isLive, removeListener, terminalState, type Listener } from "./registry.ts";
import { appendEvent } from "./spool.ts";
import { fromSlack, messageLink } from "./slack.ts";
import { slugify } from "./titles.ts";

/**
 * Two dialects of Slack text. Slash-command replies use classic mrkdwn
 * (`*bold*`, `<url|text>`); bot messages are posted as `markdown_text`
 * (`**bold**`, `[text](url)`). Every reply is rendered for one of them.
 */
export interface Fmt {
  b(text: string): string;
  link(url: string, text: string): string;
}
export const MRKDWN: Fmt = { b: (t) => `*${t}*`, link: (u, t) => `<${u}|${t}>` };
export const MARKDOWN: Fmt = { b: (t) => `**${t}**`, link: (u, t) => `[${t}](${u})` };

/** The fields of a Slack slash-command payload this project reads. */
export interface SlashPayload {
  command: string; // "/cc"
  text?: string;
  user_id: string;
  channel_id?: string;
}

/** An ephemeral reply: only the person who ran the command sees it. */
export interface SlashResponse {
  response_type: "ephemeral";
  text: string;
}

/** What `/cc send` and `/cc stop` need from Slack; a fake in tests. */
export interface SlashPort {
  postMarkdown(channel: string, markdown: string, threadTs?: string): Promise<string[]>;
  react(channel: string, ts: string, name: string): Promise<void>;
  openDm(user: string): Promise<string>;
}

export interface SlashResult {
  response: SlashResponse;
  /** Slack work done after the reply, so the 3-second acknowledgement is never late. */
  after?: () => Promise<void>;
}

// ── text ──────────────────────────────────────────────────────────────────────

/**
 * The one help text, for `help`, `!help` and `/cc help`: what you can do, in
 * the order you need it, one example per line.
 */
export function helpText(f: Fmt, slash = "/cc"): string {
  return [
    `🤖 ${f.b("CC on Slack")}: your Claude Code sessions, from Slack`,
    "",
    f.b("💬 Talk to a session"),
    "• `api: fix the failing test`: send a task. Any unique start of the name works.",
    "• No name: goes to the only session listening, or with several to the one you talked to here in the last 30 min (otherwise the bot asks which).",
    "• Reply in a thread to continue with the session that answered there.",
    "",
    f.b("🚀 Start and steer sessions"),
    "• `!new fix the login bug dir=api model=sonnet`: a new session on your computer",
    "• `!status` · `!context` · `!compact` · `!clear`: in a session's thread, or `api: !status`",
    "• `!model opus` · `!mode plan` · `!cd web` · `!stop` · `!end`",
    "• `/review`, `/regenloop:regenloop-run …`: slash commands and plugin commands, in its thread",
    "• Approvals and questions arrive as buttons: tap *Allow*, *Deny* or your answer.",
    "",
    f.b("🖥️ Run on your computer"),
    "• `$ git status`: a shell command, after you tap *Run*. `api: $ npm test` runs in that session's folder. `!kill` stops it.",
    "• `!secret set GITHUB_TOKEN`: saved in a private form. Sessions use `$GITHUB_TOKEN` but never see it.",
    "• `!env set REGION=eu`: a plain variable for new sessions and `$` commands",
    "",
    f.b("📍 Anywhere in Slack"),
    `• \`${slash} sessions\` in any channel, only you see it. Also \`${slash} send api <task>\` · \`${slash} stop api\` · \`${slash} forget api\` · \`${slash} status\` · \`${slash} whoami\` · \`${slash} help\``,
    "• `@CC on Slack api: <task>` in a channel: tasks only, answered in the thread",
    "• On any message: ⋯ → *Send to a session*",
    "• The bot's *Home* tab: every session, what it's doing, and its controls",
    "",
    "👀 received · ✅ done · ❌ failed · ⏸ waiting on you  ·  `sessions` and `help` never wake a session",
  ].join("\n");
}

function ago(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const h = Math.floor(min / 60);
  return h < 24 ? `${h} h ago` : `${Math.floor(h / 24)} d ago`;
}

function since(ms: number): string {
  const min = Math.floor(ms / 60_000);
  return min < 1 ? "<1 min" : min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
}

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function shortPath(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

const OUTCOME_ICON = { done: "✅", failed: "❌", waiting: "⏸" } as const;

/** One entry per session: how to address it, what it is, and what it is doing. */
export function sessionLine(l: Listener, f: Fmt, now = Date.now()): string {
  const head = `\`${l.handle}:\` ${l.title} · \`${shortPath(l.cwd)}\``;
  let state: string;
  if (l.current) {
    const task = l.current.link ? f.link(l.current.link, clip(l.current.text, 50)) : `"${clip(l.current.text, 50)}"`;
    state = `🔵 working ${since(now - l.current.since)} on ${task}${l.current.note ? ` (${clip(l.current.note, 60)})` : ""}`;
  } else {
    const t = terminalState(l, now);
    state = t === "working" ? `🔵 working in the terminal ${since(now - (l.activity?.since ?? now))}` : t === "needs-you" ? "🟡 needs you in the terminal" : "🟢 idle";
  }
  const done = l.handled ? ` · ${l.handled} done` : "";
  const last =
    l.last && !l.current
      ? ` · last ${OUTCOME_ICON[l.last.outcome]} ${l.last.link ? f.link(l.last.link, clip(l.last.text, 40)) : `"${clip(l.last.text, 40)}"`} ${ago(now - l.last.at)}`
      : "";
  return `• ${head}\n    ${state}${done}${last}`;
}

export function sessionsText(listeners: Listener[], f: Fmt, now = Date.now()): string {
  const live = listeners.filter((l) => isLive(l, now));
  if (!live.length) return "📭 No session is listening. Run `/cc-on-slack:inbox` in a Claude Code session.";
  const closed = listeners.length - live.length;
  return [
    f.b(`Listening now (${live.length})`),
    ...live.map((l) => sessionLine(l, f, now)),
    ...(closed ? [`_${closed} closed session${closed > 1 ? "s" : ""} not shown; \`/cc forget <name>\` removes one._`] : []),
  ].join("\n");
}

export function statusText(cfg: Config, listeners: Listener[], f: Fmt, now = Date.now()): string {
  const live = listeners.filter((l) => isLive(l, now));
  const working = live.filter((l) => l.current).length;
  const closed = listeners.length - live.length;
  return [
    f.b("CC on Slack status"),
    `• Daemon: running${cfg.team ? ` in ${cfg.team.name}` : ""}`,
    `• Access: ${cfg.policy === "allowlist" ? "locked to paired users" : "pairing open"} (${cfg.allowlist.length} paired)`,
    `• Sessions: ${live.length} listening (${working} working)${closed ? `, ${closed} closed` : ""}`,
  ].join("\n");
}

// ── names ─────────────────────────────────────────────────────────────────────

type Resolved = { ok: true; listener: Listener } | { ok: false; text: string };

/** Strict name lookup for commands: exact handle, else one unique prefix. Never guesses. */
export function resolveSession(name: string, candidates: Listener[], f: Fmt): Resolved {
  const token = slugify(name);
  if (!token) return { ok: false, text: "Name a session. `/cc sessions` lists them." };
  const exact = candidates.filter((l) => l.handle === token);
  const matches = exact.length ? exact : candidates.filter((l) => l.handle.startsWith(token));
  if (matches.length === 1 && matches[0]) return { ok: true, listener: matches[0] };
  if (matches.length > 1) {
    return {
      ok: false,
      text: `${f.b(`\`${token}\` matches ${matches.length} sessions.`)} Use more of the name:\n${matches.map((l) => `• \`${l.handle}\``).join("\n")}`,
    };
  }
  return { ok: false, text: `No session is called \`${token}\`. \`/cc sessions\` lists them.` };
}

// ── /cc ───────────────────────────────────────────────────────────────────────

/**
 * Answer `/cc …`. Read-only commands answer at once. `send` and `stop` answer at
 * once and post into the user's DM with the bot afterwards (`after`), because
 * Slack drops a slash command whose acknowledgement takes over 3 seconds.
 * Only allowlisted users get any answer beyond "not paired".
 */
export function handleSlash(p: SlashPayload, port: SlashPort, log: (line: string) => void = () => {}, now = Date.now()): SlashResult {
  const f = MRKDWN;
  const reply = (text: string, after?: () => Promise<void>): SlashResult => ({ response: { response_type: "ephemeral", text }, after });
  const cfg = loadConfig();
  if (!cfg.allowlist.includes(p.user_id)) {
    log(`slash refused: ${p.user_id} is not on the allowlist (${cfg.allowlist.length} paired)`);
    return reply(
      [
        `🔒 This \`${p.command}\` reached a CC on Slack bot that is not paired with you.`,
        `Slack gives a command name to only one app per workspace: the one installed most recently. If you run your own CC on Slack, its DM and \`!\` commands still work; for a slash command of your own, run \`cc-on-slack manifest --json --command /another-name\` and paste that into your app's manifest. Your Slack id is \`${p.user_id}\`.`,
      ].join("\n"),
    );
  }

  const raw = fromSlack(p.text ?? "").trim();
  const [first = "", ...rest] = raw.split(/\s+/);
  const sub = first.toLowerCase();
  const listeners = allListeners();
  const live = listeners.filter((l) => isLive(l, now));

  switch (sub) {
    case "":
    case "sessions":
    case "ls":
    case "list":
      return reply(sessionsText(listeners, f, now));

    case "status":
      return reply(statusText(cfg, listeners, f, now));

    case "help":
    case "?":
      return reply(helpText(f, p.command));

    case "whoami":
      return reply(`You are \`${p.user_id}\`, paired with this bot${cfg.team ? ` in ${cfg.team.name}` : ""}.`);

    case "send":
    case "ask": {
      const [name = "", ...words] = rest;
      const task = words.join(" ").trim();
      if (!name || !task) return reply("Usage: `/cc send <name> <task>`, for example `/cc send api run the tests`.");
      const r = resolveSession(name, live, f);
      if (!r.ok) return reply(r.text);
      const to = r.listener;
      return reply(`📨 Sent to \`${to.handle}\`. Follow it in your DM with *CC on Slack*.`, async () => {
        const dm = await dmChannel(p.user_id, port);
        const from = p.channel_id && p.channel_id !== dm ? ` (sent with \`/cc\` from <#${p.channel_id}>)` : "";
        const [ts] = await port.postMarkdown(dm, `📨 **Task for \`${to.handle}\`**${from}\n> ${task.replace(/\n/g, "\n> ")}`);
        if (!ts) throw new Error("posting the task returned no ts");
        appendEvent({
          to: to.sessionId,
          handle: to.handle,
          channel: dm,
          ts,
          threadTs: ts,
          text: task,
          link: messageLink(loadConfig().team?.url, dm, ts),
        });
        await port.react(dm, ts, "eyes").catch(() => {});
        log(`slash send ${ts} -> ${to.handle}`);
      });
    }

    case "stop": {
      const r = resolveSession(rest.join(" "), live, f);
      if (!r.ok) return reply(r.text);
      const to = r.listener;
      return reply(`📴 Asked \`${to.handle}\` to stop listening.`, async () => {
        const dm = await dmChannel(p.user_id, port);
        const [ts] = await port.postMarkdown(dm, `📴 **Stop listening, \`${to.handle}\`** (from \`/cc stop\`)`);
        if (!ts) throw new Error("posting the stop returned no ts");
        appendEvent({ to: to.sessionId, handle: to.handle, channel: dm, ts, threadTs: ts, text: "stop" });
        log(`slash stop ${ts} -> ${to.handle}`);
      });
    }

    case "forget": {
      const closed = listeners.filter((l) => !isLive(l, now));
      const r = resolveSession(rest.join(" "), closed, f);
      if (!r.ok) {
        const stillLive = resolveSession(rest.join(" "), live, f);
        return reply(
          stillLive.ok ? `\`${stillLive.listener.handle}\` is still listening. Use \`/cc stop ${stillLive.listener.handle}\` instead.` : r.text,
        );
      }
      removeListener(r.listener.sessionId);
      return reply(`🧹 Forgot \`${r.listener.handle}\`.`);
    }

    default:
      return reply(`Unknown command \`${first}\`.\n\n${helpText(f, p.command)}`);
  }
}

/** The user's DM with the bot: remembered from pairing or their messages, else opened. */
export async function dmChannel(user: string, port: Pick<SlashPort, "openDm">): Promise<string> {
  const known = loadConfig().dmChannels?.[user];
  if (known) return known;
  const dm = await port.openDm(user);
  // Re-read after the await and change only this entry.
  updateConfig((cfg) => ({ ...cfg, dmChannels: { ...cfg.dmChannels, [user]: dm } }));
  return dm;
}
