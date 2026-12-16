import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, sep } from "node:path";
import {
  ClaudeCli,
  ClaudeError,
  commandOutputSince,
  contextUsage,
  lineCount,
  transcriptPath,
  type AgentRow,
} from "./claude.ts";
import { loadConfig, updateConfig, type Config } from "./config.ts";
import { confirmBlocks, killInThread, newRun, runShell, saveRun } from "./shell.ts";
import { deleteSecret, validName } from "./vault.ts";
import { pidAlive } from "./fsutil.ts";
import {
  allListeners,
  isLive,
  loadListener,
  moveListener,
  removeListener,
  saveListener,
  touchThread,
  updateListener,
  type Listener,
} from "./registry.ts";
import { messageLink } from "./slack.ts";
import { appendEvent, spoolEnd } from "./spool.ts";
import { slugify } from "./titles.ts";

/**
 * `!` commands: everything you can do to a session from Slack besides sending
 * it a task. They work as new messages and inside a session's thread (where
 * Slack slash commands cannot reach), and they never wake the model unless
 * the command is a prompt for it.
 */

/** The prompt a session started from Slack runs first, and after a wake-up. */
export const MANAGED_PROMPT = "/cc-on-slack:inbox managed";

const OPTION_KEYS = ["dir", "model", "mode", "name"] as const;
export type OptionKey = (typeof OPTION_KEYS)[number];

export interface Bang {
  cmd: string;
  opts: Partial<Record<OptionKey, string>>;
  rest: string;
}

const MODES = ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions"];
/** Modes that skip permission checks: only when `allowUnsafeModes` is set on the computer. */
const UNSAFE_MODES = new Set(["dontAsk", "bypassPermissions"]);

export function modeProblem(mode: string | undefined, cfg: Config): string | undefined {
  if (!mode) return undefined;
  if (!MODES.includes(mode)) return `Unknown mode \`${mode}\`. One of: ${MODES.filter((m) => !UNSAFE_MODES.has(m) || cfg.allowUnsafeModes).map((m) => `\`${m}\``).join(", ")}`;
  if (UNSAFE_MODES.has(mode) && !cfg.allowUnsafeModes) {
    return `\`${mode}\` skips permission checks, so Slack can't choose it unless you allow it on the computer: \`cc-on-slack config allow-unsafe-modes on\`.`;
  }
  return undefined;
}

/**
 * Built-in commands safe to run from Slack: they read state or manage the
 * conversation. Anything that changes permissions, folders, hooks, settings,
 * MCP servers, plugins or sign-in (/permissions, /add-dir, /hooks, /config,
 * /mcp, /plugin, /login…), or writes files the user names (/export,
 * /memory), is refused. Commands of plugins enabled on the computer
 * (`/plugin:command`) are allowed; more with `cc-on-slack config slash-allow`.
 */
export const SAFE_SLASH = new Set([
  "compact", "context", "clear", "cost", "usage", "recap", "review", "security-review", "init",
  "todos", "status", "help", "effort", "fast", "rename", "release-notes", "doctor",
]);

/** `plugins`: names of the plugins enabled on the computer; `/plugin:command` runs only for those. */
export function slashProblem(command: string, cfg: Config, plugins: Set<string> = new Set()): string | undefined {
  const name = /^\/([\w:.-]+)/.exec(command.trim())?.[1] ?? "";
  const ns = name.includes(":") ? name.split(":")[0] : undefined;
  if (ns && plugins.has(ns)) return undefined;
  if (cfg.slashAllow.includes(name)) return undefined;
  if (ns) {
    return `\`/${name}\` is not a command of a plugin enabled on the computer. Allow it there with \`cc-on-slack config slash-allow ${name}\` if it should run from Slack.`;
  }
  if (SAFE_SLASH.has(name) || cfg.slashAllow.includes(name)) return undefined;
  return `\`/${name}\` can't be run from Slack: it could change what the session is allowed to do. Run it in a terminal, or allow it on the computer with \`cc-on-slack config slash-allow ${name}\`.`;
}

/** Read `key=value` and `key="a value"` options for the known keys, anywhere in the text. */
export function parseOptions(text: string): { opts: Partial<Record<OptionKey, string>>; rest: string } {
  const opts: Partial<Record<OptionKey, string>> = {};
  const rest = text
    .replace(/(^|\s)(dir|model|mode|name)=(?:"([^"]*)"|'([^']*)'|(\S+))/g, (_m, lead: string, key: OptionKey, a, b, c) => {
      opts[key] = (a ?? b ?? c ?? "").trim();
      return lead;
    })
    .replace(/\s+/g, " ")
    .trim();
  return { opts, rest };
}

/** `!cmd rest` → { cmd, opts, rest }. Anything not starting with `!` is not a command. */
export function parseBang(text: string): Bang | undefined {
  const m = /^\s*!([A-Za-z][\w-]*)\s*([\s\S]*)$/.exec(text);
  if (!m?.[1]) return undefined;
  const { opts, rest } = parseOptions(m[2] ?? "");
  // These take their text as typed: `name=` or `dir=` there is data, not an option.
  const raw = ["sh", "env", "secret"].includes(m[1].toLowerCase());
  return { cmd: m[1].toLowerCase(), opts: raw ? {} : opts, rest: raw ? (m[2] ?? "").trim() : rest };
}

/** A message that is a Claude Code slash command: `/compact`, `/regenloop:regenloop-run goal`. */
export function isSlashCommand(text: string): boolean {
  return /^\/[A-Za-z][\w:.-]*(\s|$)/.test(text.trim());
}

// ── folders ───────────────────────────────────────────────────────────────────

export function roots(cfg: Config): string[] {
  return cfg.roots.map(expandHome);
}

export function expandHome(p: string): string {
  return p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p;
}

function within(path: string, root: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Where a session started from Slack may run: an alias from `dirs`, a path,
 * or the default. It must exist and sit inside one of the allowed roots, so
 * Slack cannot start a session anywhere on the machine.
 */
export function resolveDir(input: string | undefined, cfg: Config): { ok: true; path: string } | { ok: false; text: string } {
  const allowed = roots(cfg).map((r) => (existsSync(r) ? realpathSync(r) : r));
  if (!allowed.length) {
    return { ok: false, text: "No folder is allowed for sessions from Slack yet. On the computer, run `cc-on-slack dirs root <folder>` (for example your projects folder)." };
  }
  const raw = input?.trim() || cfg.defaultDir || allowed[0] || homedir();
  const aliased = cfg.dirs[raw] ?? raw;
  const expanded = expandHome(aliased);
  const candidate = isAbsolute(expanded) ? expanded : join(allowed[0] ?? homedir(), expanded);
  if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
    return { ok: false, text: `No folder \`${raw}\`. Use a path or one of: ${Object.keys(cfg.dirs).map((k) => `\`${k}\``).join(", ") || "(no short names set; `!dirs` explains)"}` };
  }
  const real = realpathSync(candidate);
  if (!allowed.some((r) => within(real, r))) {
    return { ok: false, text: `\`${shortPath(real)}\` is outside the allowed folders (${allowed.map((r) => `\`${shortPath(r)}\``).join(", ")}).` };
  }
  return { ok: true, path: real };
}

export function shortPath(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}

export function uniqueHandle(wanted: string, taken: Listener[]): string {
  const base = slugify(wanted).slice(0, 36) || "session";
  const names = new Set(taken.filter((l) => isLive(l)).map((l) => l.handle));
  if (!names.has(base)) return base;
  for (let i = 2; ; i++) if (!names.has(`${base}-${i}`)) return `${base}-${i}`;
}

// ── text ──────────────────────────────────────────────────────────────────────

export function bangHelp(): string {
  return [
    "**Start and talk**",
    "• `!new <task>`: start a session for a task. Options anywhere: `dir=` `model=` `mode=` `name=`",
    "   e.g. `!new dir=~/work/api model=opus fix the failing tests`",
    "• Reply in a session's thread to continue it. `name: task` reaches a session from anywhere.",
    "• `/compact`, `/context`, `/regenloop:regenloop-run goal`: any Claude Code command, typed in a session's thread",
    "",
    "**Control a session** (in its thread, or add its name: `!model api opus`)",
    "• `!status`: state, model, folder, context and current task",
    "• `!context`: how full the context is · `!compact [focus]` · `!clear`",
    "• `!model <name>` · `!mode default|acceptEdits|plan|auto`",
    "• `!stop`: stop the current turn, keep the session · `!end`: close the session",
    "• `!cd <folder>`: start over in another folder",
    "",
    "**On the computer, without a model**",
    "• `$ <command>`: run a shell command (in the session's folder inside its thread). You confirm it first; `!kill` stops it.",
    "• `!env` · `!env set NAME=value`: plain variables for new sessions and `$` commands",
    "• `!secret` · `!secret set NAME`: keys and passwords, entered in a private form. Write `$NAME` to use one; the value is injected and masked, never shown to the model.",
    "",
    "**Everything else**",
    "• `!sessions` · `!dirs` · `!help`",
    "• In a channel: `@CC on Slack name: task`. On any message: ⋯ → *Send to a session*. The bot's *Home* tab shows every session with its controls.",
    "",
    "Model, mode, slash commands and `!stop` need a session started from Slack (`!new`); a terminal session can't be driven that way. Commands that change permissions, folders, hooks or settings are refused from Slack.",
  ].join("\n");
}

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function kTokens(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : `${(n / 1000).toFixed(1)}k`;
}

export function contextLine(l: Listener): string {
  const file = transcriptPath(l.cwd, l.sessionId);
  const u = file ? contextUsage(file) : undefined;
  if (!u) return "no messages yet";
  const pct = u.window ? ` (${Math.round((u.tokens / u.window) * 100)}% of ${kTokens(u.window)})` : "";
  return `${kTokens(u.tokens)} tokens in use${pct}${u.model ? ` · ${u.model}` : ""}`;
}

function stateOf(row: AgentRow | undefined): string {
  if (!row) return "not running";
  if (row.status === "waiting") return `⏸ waiting for ${row.waitingFor ?? "you"}`;
  if (row.status === "busy") return "🔵 working";
  if (row.state === "stopped") return "⏹ stopped";
  return "🟢 idle";
}

// ── the handler ───────────────────────────────────────────────────────────────

export interface ControlPort {
  postMarkdown(channel: string, markdown: string, threadTs?: string): Promise<string[]>;
  react(channel: string, ts: string, name: string): Promise<void>;
  postBlocks?(channel: string, blocks: unknown[], text: string, threadTs?: string): Promise<string>;
  update?(channel: string, ts: string, text: string, blocks?: unknown[]): Promise<void>;
  uploadText?(channel: string, name: string, text: string, threadTs?: string, comment?: string): Promise<void>;
}

export interface ControlDeps {
  port: ControlPort;
  claude: ClaudeCli;
  log: (line: string) => void;
  /** Plugin folder for sessions started from Slack, when the plugin is not installed. */
  pluginDir: () => string | undefined;
  /** How long a resumed session gets before its state is read (tests pass 0). */
  settleMs?: number;
}

export interface Where {
  user: string;
  channel: string;
  ts: string;
  threadTs?: string;
  /** The session that owns this thread, if any. */
  owner?: Listener;
}

export function createControl(deps: ControlDeps) {
  const { port, claude, log } = deps;
  const reply = (w: Where, md: string) => port.postMarkdown(w.channel, md, w.threadTs ?? w.ts).then(() => undefined);

  /** The session a command is about: the thread's owner, else a leading name, else the only live session. */
  function target(w: Where, rest: string): { l?: Listener; rest: string; error?: string } {
    if (w.owner) return { l: w.owner, rest };
    const live = allListeners().filter((l) => isLive(l));
    const [first = "", ...more] = rest.split(/\s+/);
    const token = slugify(first);
    if (token) {
      const exact = live.filter((l) => l.handle === token);
      const hits = exact.length ? exact : live.filter((l) => l.handle.startsWith(token));
      if (hits.length === 1) return { l: hits[0], rest: more.join(" ") };
    }
    if (live.length === 1) return { l: live[0], rest };
    return {
      rest,
      error: live.length
        ? `Which session? Use the command in its thread, or add its name: ${live.map((l) => `\`${l.handle}\``).join(", ")}`
        : "No session is running. Start one with `!new <task>`.",
    };
  }

  function managedOnly(l: Listener, what: string): string | undefined {
    if (l.kind === "managed" && l.bgId) return undefined;
    return `\`${l.handle}\` runs in a terminal, so ${what} can't be done from Slack. Sessions started with \`!new\` support it.`;
  }

  let pluginCache: { at: number; names: Set<string> } | undefined;
  async function plugins(): Promise<Set<string>> {
    if (!pluginCache || Date.now() - pluginCache.at > 5 * 60_000) {
      pluginCache = { at: Date.now(), names: await claude.enabledPlugins().catch(() => new Set<string>()) };
    }
    return pluginCache.names;
  }

  /** Make sure a managed session's process runs, so its watcher picks up spooled messages. */
  async function ensureAwake(l: Listener): Promise<void> {
    if (l.kind !== "managed" || !l.bgId) return;
    if (l.watcherPid && pidAlive(l.watcherPid)) return;
    const row = await claude.row(l.bgId).catch(() => undefined);
    if (row?.pid && pidAlive(row.pid)) return;
    log(`waking ${l.handle} (${l.bgId})`);
    await claude.resume(l.sessionId, MANAGED_PROMPT, { cwd: l.cwd });
  }

  /** Run `work` while the session is marked busy with a control command; refuses if it is working. */
  async function exclusive(w: Where, l: Listener, label: string, work: () => Promise<void>): Promise<void> {
    const fresh = loadListener(l.sessionId) ?? l;
    if (fresh.busyWith) return reply(w, `⏳ \`${l.handle}\` is busy with \`${fresh.busyWith}\`. Try again when it finishes.`);
    const row = l.bgId ? await claude.row(l.bgId).catch(() => undefined) : undefined;
    if (row?.status === "busy" || row?.status === "waiting") {
      return reply(w, `🔵 \`${l.handle}\` is in the middle of a turn. Wait for it, or \`!stop\` it first.`);
    }
    updateListener(l.sessionId, (x) => ({ ...x, busyWith: label }));
    try {
      await work();
    } catch (err) {
      const msg = err instanceof ClaudeError ? err.message : "something went wrong; see the daemon log";
      log(`${label} on ${l.handle} failed: ${(err as Error).message}`);
      await reply(w, `❌ \`${label}\` failed: ${msg}`);
    } finally {
      // The session may have moved to a new id meanwhile; clear the flag wherever it is now.
      for (const x of allListeners().filter((y) => y.handle === l.handle && y.busyWith)) {
        updateListener(x.sessionId, (y) => ({ ...y, busyWith: undefined }));
      }
    }
  }

  /** Run a slash command in a managed session by stopping it and resuming it with the command. */
  async function runSlash(w: Where, l: Listener, command: string): Promise<void> {
    const model = /^\/model\s+(\S+)/.exec(command.trim())?.[1];
    if (model) return changeOption(w, l, { model }); // /model would also change the user's default model
    const blocked = managedOnly(l, "a slash command");
    if (blocked) return reply(w, blocked);
    const refused = slashProblem(command, loadConfig(), await plugins());
    if (refused) return reply(w, `🔒 ${refused}`);
    await exclusive(w, l, command.split(/\s+/)[0] ?? command, async () => {
      await reply(w, `⚙️ Running \`${clip(command, 80)}\` in \`${l.handle}\`…`);
      const file = transcriptPath(l.cwd, l.sessionId);
      const before = lineCount(file);
      await claude.stop(l.bgId as string);
      const r = await claude.resume(l.sessionId, command, { cwd: l.cwd });
      await claude.waitIdle(r.id, 15 * 60_000, deps.settleMs ?? 3000);
      // /clear can start a new conversation under the same background id.
      const row = await claude.row(r.id).catch(() => undefined);
      let now = loadListener(l.sessionId) ?? l;
      if (row?.sessionId && row.sessionId !== l.sessionId) {
        now = { ...now, sessionId: row.sessionId, bgId: r.id, spoolOffset: spoolEnd() };
        moveListener(l.sessionId, now);
      }
      const outFile = transcriptPath(now.cwd, now.sessionId) ?? file;
      const outputs = outFile ? commandOutputSince(outFile, outFile === file ? before : 0) : [];
      const body = outputs.length
        ? outputs.map((o) => (o.length > 3500 ? `${o.slice(0, 3400)}\n…` : o)).join("\n\n")
        : "Done. (It printed nothing.)";
      await reply(w, `✅ \`${clip(command, 60)}\` in \`${now.handle}\`:\n${body}`);
    });
  }

  /** Change model or mode: Claude Code continues the conversation in a copy under a new id. */
  async function changeOption(w: Where, l: Listener, change: { model?: string; mode?: string }): Promise<void> {
    const bad = modeProblem(change.mode, loadConfig());
    if (bad) return reply(w, `🔒 ${bad}`);
    const blocked = managedOnly(l, change.model ? "changing the model" : "changing the mode");
    if (blocked) return reply(w, blocked);
    const what = change.model ? `model → ${change.model}` : `mode → ${change.mode}`;
    await exclusive(w, l, change.model ? "!model" : "!mode", async () => {
      const cfg = loadConfig();
      await claude.stop(l.bgId as string);
      const r = await claude.resume(l.sessionId, MANAGED_PROMPT, {
        cwd: l.cwd,
        model: change.model ?? l.model,
        mode: change.mode ?? l.mode,
        env: cfg.env,
        pluginDir: deps.pluginDir(),
      });
      const cur = loadListener(l.sessionId) ?? l;
      moveListener(l.sessionId, {
        ...cur,
        sessionId: r.sessionId,
        bgId: r.id,
        model: change.model ?? cur.model,
        mode: change.mode ?? cur.mode,
        spoolOffset: spoolEnd(),
        watcherPid: null,
      });
      if (r.copied) await claude.remove(l.bgId as string).catch(() => {});
      await reply(w, `🔁 \`${l.handle}\`: ${what}. Same conversation, continued as \`${r.id}\`.`);
    });
  }

  async function startSession(w: Where, b: Bang, opts: { handle?: string; threads?: Record<string, number> } = {}): Promise<Listener | undefined> {
    const cfg = loadConfig();
    const dir = resolveDir(b.opts.dir, cfg);
    if (!dir.ok) {
      await reply(w, `❌ ${dir.text}`);
      return undefined;
    }
    const model = b.opts.model || cfg.defaultModel;
    const mode = b.opts.mode || cfg.defaultMode;
    const bad = modeProblem(mode, cfg);
    if (bad) {
      await reply(w, `🔒 ${bad}`);
      return undefined;
    }
    const handle = opts.handle ?? uniqueHandle(b.opts.name || basename(dir.path), allListeners());
    const where = [`\`${shortPath(dir.path)}\``, model, mode].filter(Boolean).join(" · ");
    await reply(w, `🚀 Starting \`${handle}\` in ${where}…`);
    try {
      const s = await claude.start({
        cwd: dir.path,
        name: handle,
        prompt: MANAGED_PROMPT,
        model,
        mode,
        env: cfg.env,
        pluginDir: deps.pluginDir(),
      });
      const threadTs = w.threadTs ?? w.ts;
      const now = Date.now();
      const listener: Listener = touchThread(
        {
          sessionId: s.sessionId,
          handle,
          title: b.rest ? clip(b.rest, 60) : handle,
          cwd: dir.path,
          startedAt: now,
          lastSeen: now,
          watcherPid: null,
          spoolOffset: spoolEnd(),
          deliveredTs: 0,
          threads: opts.threads ?? {},
          handled: 0,
          kind: "managed",
          bgId: s.id,
          model,
          mode,
        },
        threadTs,
        now,
      );
      saveListener(listener);
      if (b.rest) {
        appendEvent({
          to: s.sessionId,
          handle,
          channel: w.channel,
          ts: w.ts,
          threadTs,
          text: b.rest,
          link: messageLink(cfg.team?.url, w.channel, w.ts),
        });
        await port.react(w.channel, w.ts, "eyes").catch(() => {});
      }
      await reply(w, `🟢 \`${handle}\` is running (\`${s.id}\`). Reply in this thread to talk to it; \`!help\` lists what you can do.`);
      log(`started ${handle} (${s.id}) in ${dir.path}`);
      return listener;
    } catch (err) {
      const msg = err instanceof ClaudeError ? err.message : "see the daemon log";
      log(`start ${handle} failed: ${(err as Error).message}`);
      await reply(w, `❌ Could not start \`${handle}\`: ${msg}`);
      return undefined;
    }
  }

  /** Handle a `!` command. Returns once the reply is posted; long work continues in the background. */
  async function handle(b: Bang, w: Where): Promise<void> {
    const cfg = loadConfig();
    switch (b.cmd) {
      case "help":
        return reply(w, bangHelp());

      case "new":
      case "start":
        await startSession(w, b);
        return;

      case "env": {
        const [sub = "", ...more] = b.rest.split(/\s+/);
        const arg = more.join(" ");
        if (!sub || sub === "list") {
          const names = Object.entries(cfg.env);
          return reply(w, names.length ? `**Environment variables** (sessions from Slack and \`$\` commands):\n${names.map(([k, v]) => `• \`${k}\` = \`${v}\``).join("\n")}` : "No environment variables. `!env set NAME=value` adds one; use `!secret` for keys and passwords.");
        }
        if (sub === "set" && /^[A-Za-z_][A-Za-z0-9_]*=/.test(arg)) {
          const [k, ...v] = arg.split("=");
          updateConfig((c) => ({ ...c, env: { ...c.env, [k as string]: v.join("=") } }));
          return reply(w, `✅ \`${k}\` set. Sessions started from now on get it, and so do \`$\` commands. Anything secret belongs in \`!secret\` instead: this value is visible to sessions.`);
        }
        if (sub === "unset" && arg) {
          updateConfig((c) => {
            const { [arg]: _gone, ...env } = c.env;
            return { ...c, env };
          });
          return reply(w, `✅ \`${arg}\` removed.`);
        }
        return reply(w, "Usage: `!env`, `!env set NAME=value`, `!env unset NAME`");
      }

      case "secret":
      case "secrets": {
        const [sub = "", name = ""] = b.rest.split(/\s+/);
        if (!sub || sub === "list") {
          return reply(w, cfg.secrets.length ? `🔑 **Secrets:** ${cfg.secrets.map((n) => `\`${n}\``).join(", ")}\nWrite \`$NAME\` in a task or a \`$\` command; the value is injected when a command runs and masked in its output.` : "🔑 No secrets yet. `!secret set NAME` adds one.");
        }
        if (!validName(name)) return reply(w, "A secret name is upper case letters, digits and `_`, starting with a letter: `!secret set GITHUB_TOKEN`.");
        if (sub === "set") {
          if (!port.postBlocks) return reply(w, "Set it on the computer: `cc-on-slack secret set " + name + "`");
          await port.postBlocks(
            w.channel,
            [
              { type: "section", text: { type: "mrkdwn", text: `🔑 *Set \`${name}\`*\nThe value goes into a private form, straight to the computer's secret store. Never paste it in a message.` } },
              { type: "actions", elements: [{ type: "button", action_id: "secret_open", value: JSON.stringify({ name, channel: w.channel, threadTs: w.threadTs ?? w.ts }), style: "primary", text: { type: "plain_text", text: `Enter ${name}` } }] },
            ],
            `Set ${name}`,
            w.threadTs ?? w.ts,
          );
          return;
        }
        if (sub === "rm" || sub === "unset") return reply(w, deleteSecret(name) ? `🗑️ \`${name}\` removed.` : `No secret called \`${name}\`.`);
        return reply(w, "Usage: `!secret`, `!secret set NAME`, `!secret rm NAME`");
      }

      case "sh": {
        let command = b.rest;
        let dirOpt: string | undefined;
        const lead = /^dir=(?:"([^"]+)"|(\S+))\s+([\s\S]+)$/.exec(command);
        if (lead) {
          dirOpt = lead[1] ?? lead[2];
          command = lead[3] ?? "";
        }
        if (!command.trim()) return reply(w, "Usage: `$ <command>` or `!sh [dir=<folder>] <command>`");
        let cwd: string;
        if (!dirOpt && w.owner) cwd = w.owner.cwd;
        else {
          const d = resolveDir(dirOpt, cfg);
          if (!d.ok) return reply(w, `❌ ${d.text}`);
          cwd = d.path;
        }
        if (!port.postBlocks || !port.update) return reply(w, "Shell commands need the full Slack client.");
        const shellPort = port as Required<ControlPort>;
        const r = newRun(command.trim(), cwd, w.channel, w.threadTs ?? w.ts, w.user);
        if (!cfg.shellConfirm) {
          saveRun(r);
          void runShell(r, shellPort, log).catch((err) => log(`shell: ${(err as Error).message}`));
          return;
        }
        r.messageTs = await shellPort.postBlocks(w.channel, confirmBlocks(r), `Run ${r.command}?`, r.threadTs);
        saveRun(r);
        return;
      }

      case "kill":
        return reply(w, killInThread(w.threadTs ?? w.ts) ? "🛑 Stopped the command running in this thread." : "No command is running in this thread.");

      case "dirs": {
        const lines = [
          `**Allowed folders:** ${roots(cfg).map((r) => `\`${shortPath(r)}\``).join(", ") || "none yet"}`,
          `**Default:** ${cfg.defaultDir || roots(cfg)[0] ? `\`${shortPath(cfg.defaultDir ? expandHome(cfg.defaultDir) : (roots(cfg)[0] as string))}\`` : "none"}`,
          Object.keys(cfg.dirs).length
            ? `**Short names:** ${Object.entries(cfg.dirs).map(([k, v]) => `\`${k}\` → \`${shortPath(expandHome(v))}\``).join(", ")}`
            : "**Short names:** none",
          "Set them on the computer: `cc-on-slack dirs add <name> <path>`, `cc-on-slack dirs root <path>`.",
        ];
        return reply(w, lines.join("\n"));
      }
    }

    const t = target(w, b.rest);
    if (!t.l) return reply(w, t.error ?? "No session.");
    const l = t.l;

    switch (b.cmd) {
      case "status": {
        const row = l.bgId ? await claude.row(l.bgId).catch(() => undefined) : undefined;
        const lines = [
          `**\`${l.handle}\`** · ${l.kind === "managed" ? `started from Slack (\`${l.bgId}\`)` : "terminal session"}`,
          `• State: ${l.kind === "managed" ? stateOf(row) : l.current ? "🔵 working" : "🟢 idle"}${l.busyWith ? ` · running \`${l.busyWith}\`` : ""}`,
          `• Folder: \`${shortPath(l.cwd)}\`${l.model ? ` · model \`${l.model}\`` : ""}${l.mode ? ` · mode \`${l.mode}\`` : ""}`,
          `• Context: ${contextLine(l)}`,
          l.current ? `• Task: ${l.current.link ? `[${clip(l.current.text, 60)}](${l.current.link})` : `"${clip(l.current.text, 60)}"`}${l.current.note ? ` (${clip(l.current.note, 80)})` : ""}` : "",
        ].filter(Boolean);
        return reply(w, lines.join("\n"));
      }

      case "context":
        if (/^full\b/i.test(t.rest)) {
          void runSlash(w, l, "/context");
          return;
        }
        return reply(w, `🧠 \`${l.handle}\`: ${contextLine(l)}${l.kind === "managed" ? ". `!context full` for the breakdown." : ""}`);

      case "compact":
        void runSlash(w, l, `/compact${t.rest ? ` ${t.rest}` : ""}`);
        return;

      case "clear":
        void runSlash(w, l, "/clear");
        return;

      case "run":
      case "cmd":
        if (!isSlashCommand(t.rest)) return reply(w, "Usage: `!run /command args`, for example `!run /regenloop:regenloop-run fix the flaky test`.");
        void runSlash(w, l, t.rest);
        return;

      case "model":
        if (!t.rest) return reply(w, `\`${l.handle}\` uses ${l.model ? `\`${l.model}\`` : "the default model"}. Change it with \`!model <name>\` (opus, sonnet, haiku or a full id).`);
        void changeOption(w, l, { model: t.rest.split(/\s+/)[0] });
        return;

      case "mode":
        if (!t.rest) return reply(w, `\`${l.handle}\` runs in mode \`${l.mode ?? "default"}\`. One of: ${MODES.map((m) => `\`${m}\``).join(", ")}`);
        void changeOption(w, l, { mode: t.rest.split(/\s+/)[0] });
        return;

      case "stop": {
        const blocked = managedOnly(l, "stopping a turn");
        if (blocked) return reply(w, `${blocked} Press Esc in its terminal.`);
        await claude.stop(l.bgId as string);
        const cur = loadListener(l.sessionId);
        if (cur?.current) await port.react(cur.current.channel, cur.current.ts, "black_square_for_stop").catch(() => {});
        updateListener(l.sessionId, (x) => ({ ...x, current: undefined, watcherPid: null }));
        await claude.resume(l.sessionId, `${MANAGED_PROMPT} stopped`, { cwd: l.cwd });
        return reply(w, `⏹ Stopped \`${l.handle}\`'s turn. It is still listening.`);
      }

      case "end":
      case "close": {
        if (l.kind === "managed" && l.bgId) {
          await claude.stop(l.bgId).catch(() => {});
          removeListener(l.sessionId);
          return reply(w, `📴 Closed \`${l.handle}\`. Its conversation stays on the computer (\`claude --resume ${l.sessionId}\`).`);
        }
        appendEvent({ to: l.sessionId, handle: l.handle, channel: w.channel, ts: w.ts, threadTs: w.threadTs ?? w.ts, text: "stop" });
        return reply(w, `📴 Asked \`${l.handle}\` to stop listening.`);
      }

      case "cd": {
        if (!t.rest) return reply(w, "Usage: `!cd <folder>`");
        const blocked = managedOnly(l, "changing folder");
        if (blocked) return reply(w, blocked);
        const next = await startSession(
          w,
          { cmd: "new", opts: { dir: t.rest, model: l.model, mode: l.mode }, rest: "" },
          { handle: l.handle, threads: l.threads },
        );
        if (next) {
          await claude.stop(l.bgId as string).catch(() => {});
          if (next.sessionId !== l.sessionId) removeListener(l.sessionId);
          await reply(w, `📂 \`${l.handle}\` now works in \`${shortPath(next.cwd)}\`, with a fresh conversation.`);
        }
        return;
      }

      default:
        return reply(w, `Unknown command \`!${b.cmd}\`. \`!help\` lists them.`);
    }
  }

  return { handle, runSlash, ensureAwake, startSession };
}

export type Control = ReturnType<typeof createControl>;
