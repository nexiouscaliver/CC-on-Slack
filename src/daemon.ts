import { spawn } from "node:child_process";
import { openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { decideAccess, isPersonDm, issuePairing, type SlackMessageEvent } from "./access.ts";
import { pruneAsks } from "./ask.ts";
import { attachmentNote, pruneFiles, saveAttachments } from "./files.ts";
import { createExtraActions, createInteractionHandler, respondViaUrl } from "./interact.ts";
import { handleSlash, helpText, MARKDOWN, sessionsText, statusText, type SlashPayload } from "./commands.ts";
import { loadConfig, updateConfig } from "./config.ts";
import { recordConnection } from "./connection.ts";
import { ensureDir, pidAlive } from "./fsutil.ts";
import { paths, stateDir } from "./paths.ts";
import { allListeners, isLive, type Listener } from "./registry.ts";
import { route } from "./router.ts";
import { getToken } from "./secrets.ts";
import { Slack, fromSlack, isFatal, messageLink } from "./slack.ts";
import { SocketModeClient } from "./socket.ts";
import { appendEvent } from "./spool.ts";
import { ClaudeCli } from "./claude.ts";
import { createControl, isSlashCommand, parseBang, type Bang, type Control } from "./control.ts";
import { pluginDirFor } from "./plugin.ts";
import { shellHooks } from "./shell.ts";
import { createCardActions, pruneCards, type CardActions } from "./card.ts";
import { createSurfaces, stripMention, type Surfaces } from "./surfaces.ts";
import type { ExtraActions } from "./interact.ts";

const IDLE_EXIT_MS = 15 * 60_000;
const CLI = fileURLToPath(new URL("./cli.ts", import.meta.url));

function log(line: string): void {
  console.log(`${new Date().toISOString()} ${line}`);
}

export function daemonPid(): number | undefined {
  try {
    const pid = Number(readFileSync(paths.daemonPid, "utf8").trim());
    return pidAlive(pid) ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** Start the daemon in the background unless one already runs. */
export function ensureDaemon(): string {
  const pid = daemonPid();
  if (pid) return `running (pid ${pid})`;
  ensureDir(stateDir());
  const out = openSync(paths.daemonLog, "a", 0o600);
  const child = spawn(process.execPath, [CLI, "daemon"], { detached: true, stdio: ["ignore", out, out] });
  child.unref();
  return `started (pid ${child.pid})`;
}

export function stopDaemon(): boolean {
  const pid = daemonPid();
  if (!pid) return false;
  process.kill(pid, "SIGTERM");
  return true;
}

function listOf(candidates: Listener[]): string {
  return candidates.map((l) => `• \`${l.handle}:\` ${l.title}`).join("\n");
}

export async function runDaemon(): Promise<void> {
  const existing = daemonPid();
  if (existing && existing !== process.pid) {
    log(`another daemon runs (pid ${existing}); exiting`);
    return;
  }
  ensureDir(stateDir());
  writeFileSync(paths.daemonPid, String(process.pid), { mode: 0o600 });
  const cleanup = () => {
    try {
      if (readFileSync(paths.daemonPid, "utf8").trim() === String(process.pid)) unlinkSync(paths.daemonPid);
    } catch {
      // already gone
    }
  };
  process.on("exit", cleanup);
  process.on("SIGTERM", () => process.exit(0));
  process.on("SIGINT", () => process.exit(0));

  const botToken = getToken("bot");
  const appToken = getToken("app");
  if (!botToken || !appToken) {
    log(`missing ${!botToken ? "bot" : "app"} token; run \`cc-on-slack setup\``);
    process.exit(1);
  }
  const bot = new Slack(botToken);
  const app = new Slack(appToken);

  try {
    const me = await bot.authTest();
    updateConfig((cfg) => ({ ...cfg, botUserId: me.user_id, team: { id: me.team_id, name: me.team, url: me.url } }));
    log(`bot ${me.user_id} in ${me.team}`);
  } catch (err) {
    log(`auth.test failed: ${(err as Error).message}`);
    if (isFatal(err)) process.exit(1);
  }

  const claude = new ClaudeCli();
  const pluginDir = await pluginDirFor(claude);
  log(pluginDir ? `sessions from Slack load the plugin from ${pluginDir}` : "sessions from Slack use the installed plugin");
  const control = createControl({ port: bot, claude, log, pluginDir: () => loadConfig().pluginDir ?? pluginDir });
  shellHooks.wake = async (sessionId) => {
    const l = allListeners().find((x) => x.sessionId === sessionId && isLive(x));
    if (l) await control.ensureAwake(l);
  };
  const onMessage = createMessageHandler(bot, log, control);
  const surfaces = createSurfaces(bot, control, log);
  const onEvent = async (ev: Record<string, unknown>): Promise<void> => {
    if (ev.type === "app_home_opened") return surfaces.onHomeOpened(ev as { user?: string; tab?: string });
    return onMessage(ev);
  };
  const onSlashCommand = (payload: Record<string, unknown>) => {
    const p = payload as unknown as SlashPayload;
    log(`slash ${p.command} ${(p.text ?? "").split(/\s+/)[0] ?? ""} from ${p.user_id}`);
    const r = handleSlash(p, bot, log);
    // Runs after the acknowledgement is sent; a failure is reported in the DM when possible.
    if (r.after) {
      setTimeout(() => {
        r.after?.().catch((err) => log(`slash follow-up failed: ${(err as Error).message}`));
      }, 0);
    }
    return r.response;
  };
  const onInteractive = createInteractionHandler(
    { update: (c, ts, text, blocks) => bot.update(c, ts, text, blocks), respond: respondViaUrl },
    log,
    combineExtras(createExtraActions(bot, log), surfaces, createCardActions(bot, (l) => control.ensureAwake(l), log)),
  );
  pruneAsks();
  pruneFiles();
  pruneCards();
  let recorded = 0;
  const onAlive = () => {
    if (Date.now() - recorded < 10_000) return;
    recorded = Date.now();
    try {
      recordConnection(process.pid);
    } catch (err) {
      log(`connection state: ${(err as Error).message}`); // a full disk must not stop the daemon
    }
  };
  const socket = new SocketModeClient(app, { onEvent, onSlashCommand, onInteractive, onAlive, log });

  let lastLive = Date.now();
  const idle = setInterval(() => {
    if (allListeners().some((l) => isLive(l))) lastLive = Date.now();
    else if (Date.now() - lastLive > IDLE_EXIT_MS) {
      log("no live listener for 15 minutes; exiting");
      socket.stop();
      clearInterval(idle);
      process.exit(0);
    }
  }, 30_000);

  log("daemon up");
  try {
    await socket.start();
  } catch (err) {
    log(`socket stopped: ${(err as Error).message}`);
    process.exit(1);
  }
}

/** `!cmd …`, or `$ command` / `$command` as a shell command (the same as `!sh command`). */
export function asCommand(raw: string): Bang | undefined {
  // A command copied from a message arrives wrapped in its code formatting: `…` or ```…```.
  const text = raw.replace(/^(`{1,3})(?:[a-z]+\n)?([\s\S]*?)\1$/, "$2").trim();
  const bang = parseBang(text);
  if (bang) return bang;
  const m = /^\$\s*(\S[\s\S]*)$/.exec(text);
  return m ? { cmd: "sh", opts: {}, rest: (m[1] as string).trim() } : undefined;
}

/** Secret and shell buttons first, then task cards, then the App Home and shortcut surfaces. */
export function combineExtras(base: ExtraActions, surfaces: Surfaces, card?: CardActions): ExtraActions {
  return {
    onAction: async (a, p) => (await base.onAction(a, p)) || (card ? await card.onAction(a, p) : false) || surfaces.onAction(a, p),
    onViewSubmission: async (p) => {
      if (card && (await card.onViewSubmission(p))) return;
      if (!(await surfaces.onViewSubmission(p))) await base.onViewSubmission(p);
    },
    onShortcut: (p) => surfaces.onShortcut(p),
  };
}

/** What the message handler needs from Slack; a fake in tests. */
export interface BotPort {
  postMarkdown(channel: string, markdown: string, threadTs?: string): Promise<string[]>;
  react(channel: string, ts: string, name: string): Promise<void>;
  /** Download a Slack file with the bot token; attachments are passed by name only without it. */
  download?(url: string, maxBytes: number): Promise<Buffer>;
}

/**
 * Handle one Socket Mode event: access check, pairing, `help`/`sessions`,
 * then routing to exactly one session's spool. Reads config and listeners
 * fresh each time, so CLI changes apply without a restart.
 */
export function createMessageHandler(bot: BotPort, log: (line: string) => void, control?: Control) {
  const seen = new Set<string>(); // Slack may redeliver an event; handle each ts once

  return async (raw: Record<string, unknown>): Promise<void> => {
    const ev = raw as unknown as SlackMessageEvent;
    let cfg = loadConfig();
    // `@CC on Slack name: task` in a channel: the same as a DM, answered in the channel's thread.
    const mention = ev.type === "app_mention";
    if (mention) {
      if (!ev.user || ev.bot_id || ev.user === cfg.botUserId) return;
    } else if (!isPersonDm(ev, cfg.botUserId) || !ev.user) return;
    if (seen.has(ev.ts)) return;
    seen.add(ev.ts);
    if (seen.size > 1000) seen.delete(seen.values().next().value as string);

    const access = decideAccess(ev.user, cfg);
    if (mention && access !== "allowed") {
      log(`${ev.ts} mention ignored: ${ev.user} is not paired (pairing happens in the DM)`);
      return;
    }
    if (access === "ignore") {
      log(`${ev.ts} ignored: ${ev.user} is not on the allowlist`);
      return;
    }
    if (access === "offer-pairing") {
      const user = ev.user;
      let r!: ReturnType<typeof issuePairing>;
      updateConfig((c) => {
        r = issuePairing(c, user, ev.channel);
        return r.cfg;
      });
      await bot.postMarkdown(
        ev.channel,
        [
          "🔐 **This bot is not paired with you yet.**",
          `On the computer that runs Claude Code, run \`cc-on-slack pair ${r.code}\``,
          `(or \`/cc-on-slack:access pair ${r.code}\` inside a session). The code expires in 10 minutes.`,
        ].join("\n"),
        ev.ts,
      );
      log(`${ev.ts} pairing code ${r.reused ? "re-sent" : "issued"} to ${ev.user}`);
      return;
    }

    if (!mention && cfg.dmChannels?.[ev.user] !== ev.channel) {
      const user = ev.user;
      updateConfig((c) => ({ ...c, dmChannels: { ...c.dmChannels, [user]: ev.channel } }));
    }

    const text = fromSlack(mention ? (stripMention(ev.text ?? "", cfg.botUserId) ?? "") : (ev.text ?? "")).trim();
    const listeners = allListeners();
    const live = listeners.filter((l) => isLive(l));
    const word = text.toLowerCase();
    // `sessions` and `status` are answered by the bot anywhere; `help` only as a new
    // message, because "help" inside a thread is more likely a question for the session.
    // In a channel everyone there sees the answer: tasks only, never commands whose
    // output (variables, shell output, context, session state) belongs in the DM.
    const dmOnly = "🔒 Commands work only in your DM with the bot, where nobody else sees the answer. In a channel, send a task: `@CC on Slack name: task`.";
    if (mention && word === "status") {
      await bot.postMarkdown(ev.channel, dmOnly, ev.thread_ts ?? ev.ts);
      return;
    }
    if (word === "sessions" || (word === "status" && !mention) || (word === "help" && !ev.thread_ts)) {
      const body =
        word === "help"
          ? helpText(MARKDOWN)
          : word === "status"
            ? statusText(loadConfig(), listeners, MARKDOWN)
            : sessionsText(listeners, MARKDOWN);
      await bot.postMarkdown(ev.channel, body, ev.thread_ts ?? ev.ts);
      return;
    }

    let owner = ev.thread_ts ? live.find((l) => l.threads[ev.thread_ts as string] !== undefined) : undefined;
    // A command as the whole message, or after a session's name (`api: $ git status`,
    // `api: !compact`): the name picks the session, and its folder for `$` commands.
    let bang = asCommand(text);
    if (!bang) {
      const named = route(text, ev.thread_ts, live);
      if (named.kind === "deliver" && named.body.trim() !== text) {
        bang = asCommand(named.body.trim());
        if (bang) owner = named.to;
      }
    }
    if (mention && bang && !["sessions", "ls", "list", "help"].includes(bang.cmd)) {
      await bot.postMarkdown(ev.channel, dmOnly, ev.thread_ts ?? ev.ts);
      log(`${ev.ts} mention command refused: !${bang.cmd}`);
      return;
    }
    if (bang) {
      if (bang.cmd === "help" && mention) {
        await bot.postMarkdown(ev.channel, helpText(MARKDOWN), ev.thread_ts ?? ev.ts);
        return;
      }
      if (["sessions", "ls", "list"].includes(bang.cmd)) {
        await bot.postMarkdown(ev.channel, sessionsText(listeners, MARKDOWN), ev.thread_ts ?? ev.ts);
        return;
      }
      if (control) {
        await control.handle(bang, { user: ev.user, channel: ev.channel, ts: ev.ts, threadTs: ev.thread_ts, owner });
        return;
      }
    }

    // Sticky routing is per user and per channel: a choice made in the DM never carries into a channel.
    const stickyKey = `${ev.user}:${ev.channel}`;
    const r = route(text, ev.thread_ts, live, Date.now(), cfg.lastTalked?.[stickyKey]);
    const replyTs = ev.thread_ts ?? ev.ts;
    if (r.kind === "deliver" && mention && isSlashCommand(r.body)) {
      await bot.postMarkdown(ev.channel, dmOnly, replyTs);
      return;
    }
    if (r.kind === "deliver" && control && isSlashCommand(r.body)) {
      const w = { user: ev.user, channel: ev.channel, ts: ev.ts, threadTs: replyTs };
      void control.runSlash(w, r.to, r.body.trim()).catch((err) => log(`slash: ${(err as Error).message}`));
      return;
    }
    if (r.kind === "deliver") {
      cfg = loadConfig();
      const saved = ev.files?.length && bot.download ? await saveAttachments(ev.files, ev.ts, (u, max) => (bot.download as NonNullable<BotPort["download"]>)(u, max)) : undefined;
      if (saved?.some((f) => f.error)) log(`${ev.ts} attachments: ${saved.filter((f) => f.error).map((f) => `${f.name}: ${f.error}`).join("; ")}`);
      const body = saved?.length ? `${r.body || "(no message, only attachments)"}${attachmentNote(saved)}` : r.body;
      appendEvent({
        to: r.to.sessionId,
        handle: r.to.handle,
        channel: ev.channel,
        ts: ev.ts,
        threadTs: replyTs,
        text: body,
        link: messageLink(cfg.team?.url, ev.channel, ev.ts),
        files: saved ?? ev.files?.map((f) => ({ id: f.id, name: f.name })),
      });
      const to = r.to.sessionId;
      updateConfig((c) => ({ ...c, lastTalked: { ...c.lastTalked, [stickyKey]: { sessionId: to, at: Date.now() } } }));
      if (r.sticky) {
        await bot
          .postMarkdown(ev.channel, `↪️ To \`${r.to.handle}\`, the session you talked to last. Start with a name to pick another.`, replyTs)
          .catch((err) => log(`sticky note: ${(err as Error).message}`));
      }
      await bot.react(ev.channel, ev.ts, "eyes").catch((err) => log(`react: ${(err as Error).message}`));
      log(`${ev.ts} -> ${r.to.handle}${r.sticky ? " (last talked to)" : ""}`);
      if (control) await control.ensureAwake(r.to).catch((err) => log(`wake ${r.to.handle}: ${(err as Error).message}`));
      return;
    }
    const note =
      r.kind === "nobody"
        ? "📭 No session is listening. Start one here with `!new <task>` (options: `dir=` `model=`), or run `/cc-on-slack:inbox` in a Claude Code session."
        : `⚠️ **Which session?** Start the message with one of:\n${listOf(r.candidates)}`;
    await bot.postMarkdown(ev.channel, note, replyTs);
    log(`${ev.ts} not delivered: ${r.kind}`);
  };
}
