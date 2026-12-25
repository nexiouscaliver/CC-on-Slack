#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
import { loadAsk, newAskId, questionBlocks, questionsFallback, saveAsk, validateSpec, type AskState } from "./ask.ts";
import { redeemGrant, rewriteForSecrets, sessionContext } from "./secretsHook.ts";
import { deleteSecret, loadSecrets, Masker, secretNames, setSecret, validName } from "./vault.ts";
import { onAskUserQuestion, onPermissionRequest, type PermissionInput } from "./approve.ts";
import { finishProgress, markIdle, onNotification, onPostToolUse, onPromptSubmit, onSessionEnd, onStop, type HookInput, type HookPort } from "./hooks.ts";
import { fileURLToPath } from "node:url";
import { confirmPairing } from "./access.ts";
import { loadConfig, saveConfig, updateConfig } from "./config.ts";
import { connectionReport } from "./connection.ts";
import { expandHome, roots } from "./control.ts";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { daemonPid, ensureDaemon, runDaemon, stopDaemon } from "./daemon.ts";
import { pidAlive } from "./fsutil.ts";
import { notify } from "./notify.ts";
import { paths } from "./paths.ts";
import {
  allListeners,
  isLive,
  loadListener,
  removeListener,
  saveListener,
  touchThread,
  type Listener,
  updateListener,
  type Outcome,
} from "./registry.ts";
import { getToken, storeToken, tokenEnvNames, tokenSource, validateToken, type TokenKind } from "./secrets.ts";
import { Slack, SlackError } from "./slack.ts";
import { slugify, resolveTitle } from "./titles.ts";
import { runWatcher } from "./watch.ts";

const VERSION = "0.6.0";
const MANIFEST = fileURLToPath(new URL("../slack-app-manifest.yaml", import.meta.url));

function die(msg: string, code = 1): never {
  process.stderr.write(`cc-on-slack: ${msg}\n`);
  process.exit(code);
}

function sessionId(): string {
  const sid = process.env.CLAUDE_CODE_SESSION_ID;
  if (!sid) die("CLAUDE_CODE_SESSION_ID is not set: run this from a Claude Code session", 3);
  return sid;
}

/** Used by hooks when no bot token is stored: Slack calls become no-ops. */
const NO_SLACK: HookPort = {
  postText: async () => "",
  update: async () => {},
  react: async () => {},
};

function out(value: unknown): void {
  process.stdout.write(typeof value === "string" ? `${value}\n` : `${JSON.stringify(value, null, 2)}\n`);
}

async function readStdin(): Promise<string> {
  return (await Bun.stdin.text()).trim();
}

function botClient(): Slack {
  const token = getToken("bot");
  if (!token) die("no bot token; run `cc-on-slack setup`");
  return new Slack(token);
}

function whoami(nameArgs: string[]) {
  const sid = sessionId();
  const resolved = nameArgs.length
    ? { title: nameArgs.join(" "), source: "typed" as const }
    : resolveTitle(sid);
  let handle = slugify(resolved.title) || "session";
  const clash = allListeners().some((l) => l.handle === handle && l.sessionId !== sid && isLive(l));
  if (clash) handle = `${handle.slice(0, 35)}-${sid.slice(0, 4)}`;
  return { sessionId: sid, handle, title: resolved.title, source: resolved.source, cwd: process.cwd() };
}

const commands: Record<string, (args: string[]) => Promise<void> | void> = {
  version: () => out(VERSION),

  whoami: (args) => out(whoami(args)),

  /** Register this session as a listener and make sure the daemon runs. */
  start: (args) => {
    const me = whoami(args);
    const prev = loadListener(me.sessionId);
    if (prev?.kind === "managed") {
      // Started from Slack: already registered by the daemon; resetting would drop its first task.
      saveListener({ ...prev, lastSeen: Date.now() });
      out({ handle: prev.handle, title: prev.title, cwd: prev.cwd, managed: true, daemon: ensureDaemon() });
      return;
    }
    const spoolOffset = (() => {
      try {
        return readFileSync(paths.spool).length;
      } catch {
        return 0;
      }
    })();
    const listener: Listener = {
      sessionId: me.sessionId,
      handle: me.handle,
      title: me.title,
      cwd: me.cwd,
      startedAt: Date.now(),
      lastSeen: Date.now(),
      watcherPid: prev?.watcherPid && pidAlive(prev.watcherPid) ? prev.watcherPid : null,
      spoolOffset,
      deliveredTs: 0,
      threads: {},
      handled: 0,
    };
    saveListener(listener);
    const missing = (["bot", "app"] as TokenKind[]).filter((k) => !getToken(k));
    out({
      handle: me.handle,
      title: me.title,
      titleSource: me.source,
      cwd: me.cwd,
      daemon: missing.length ? `not started: missing ${missing.join(" and ")} token` : ensureDaemon(),
      watcher: listener.watcherPid ? "running" : "none",
    });
  },

  /** Exit 0 once a live watcher serves this session, 1 after <seconds>. */
  "wait-watcher": async (args) => {
    const sid = sessionId();
    const deadline = Date.now() + Number(args[0] ?? "5") * 1000;
    while (Date.now() < deadline) {
      const l = loadListener(sid);
      if (l?.watcherPid && pidAlive(l.watcherPid)) {
        out(`watcher running (pid ${l.watcherPid})`);
        return;
      }
      await Bun.sleep(250);
    }
    out("no watcher");
    process.exit(1);
  },

  watch: async () => {
    const sid = process.env.CLAUDE_CODE_SESSION_ID;
    if (!sid) die("no session id in this environment; arm the watcher with the Monitor tool instead", 3);
    await runWatcher(sid);
  },

  /** Post markdown from stdin as a thread reply; follow-ups in that thread come back here. */
  reply: async (args) => {
    const [channel, threadTs] = args;
    if (!channel || !threadTs) die("usage: cc-on-slack reply <channel> <thread_ts>  (markdown on stdin)", 2);
    const text = await readStdin();
    if (!text) die("nothing on stdin", 2);
    const ts = await botClient().postMarkdown(channel, text, threadTs);
    const sid = process.env.CLAUDE_CODE_SESSION_ID;
    const l = sid ? loadListener(sid) : undefined;
    if (l) saveListener(touchThread(l, threadTs));
    out({ ok: true, ts });
  },

  /** Start a new thread in the paired user's DM with markdown from stdin; replies there come back here. */
  notify: async (args) => {
    const [flag, to] = args;
    if (args.length && (flag !== "--to" || !to || args.length > 2)) die("usage: cc-on-slack notify [--to <user_id>]  (markdown on stdin)", 2);
    const text = await readStdin();
    if (!text) die("nothing on stdin", 2);
    const { channel, threadTs } = await notify(sessionId(), text, botClient(), to);
    out({ ok: true, channel, thread_ts: threadTs });
  },

  react: async (args) => {
    const [channel, ts, emoji] = args;
    if (!channel || !ts || !emoji) die("usage: cc-on-slack react <channel> <ts> <emoji>", 2);
    try {
      await botClient().react(channel, ts, emoji.replace(/:/g, ""));
    } catch (err) {
      // An answer event's ts is the click, not a message: there is nothing to react to.
      if (err instanceof SlackError && err.code === "message_not_found") {
        out({ ok: true, note: "no message at that ts (answers to questions cannot be reacted to)" });
        return;
      }
      throw err;
    }
    out({ ok: true });
  },

  upload: async (args) => {
    const [channel, threadTs, file, ...comment] = args;
    if (!channel || !threadTs || !file) die("usage: cc-on-slack upload <channel> <thread_ts> <file> [comment]", 2);
    await botClient().upload(channel, file, threadTs, comment.join(" ") || undefined);
    out({ ok: true });
  },

  /** Finish the current task: `done` (default), `failed`, or `waiting` (on the user; the task stays open). */
  done: async (args) => {
    const outcome = (args[0] ?? "done") as Outcome;
    if (!["done", "failed", "waiting"].includes(outcome)) die("usage: cc-on-slack done [done|failed|waiting]", 2);
    const before = loadListener(sessionId());
    const l = updateListener(sessionId(), (cur) => {
      const task = cur.current;
      if (outcome === "waiting") {
        return task ? { ...cur, current: { ...task, waiting: true, note: "⏸ waiting on you" } } : cur;
      }
      return {
        ...cur,
        handled: cur.handled + 1,
        current: undefined,
        last: task ? { text: task.text, outcome, at: Date.now(), link: task.link } : cur.last,
      };
    });
    if (before?.current && getToken("bot")) {
      await finishProgress(before, before.current, outcome, botClient());
    }
    out({ ok: !!l, outcome });
  },

  /**
   * Ask clickable questions in a thread. Spec JSON on stdin:
   * {"title"?, "questions":[{"question","header"?,"multiSelect"?,"options":[{"label","description"?,"recommended"?}]}]}
   * Without --wait it returns at once and the answers arrive later through the watcher.
   * With --wait <seconds> it blocks until answered and prints the answers.
   */
  ask: async (args) => {
    const waitAt = args.indexOf("--wait");
    const waitSec = waitAt >= 0 ? Number(args[waitAt + 1] ?? "300") : 0;
    const positional = waitAt >= 0 ? args.filter((_, i) => i !== waitAt && i !== waitAt + 1) : args;
    const [channel, threadTs] = positional;
    if (!channel || !threadTs) die("usage: cc-on-slack ask <channel> <thread_ts> [--wait <seconds>]  (questions JSON on stdin)", 2);
    let raw: unknown;
    try {
      raw = JSON.parse(await readStdin());
    } catch {
      die("stdin is not JSON", 2);
    }
    const v = validateSpec(raw);
    if ("error" in v) die(`bad questions: ${v.error}`, 2);
    const sid = sessionId();
    const me = loadListener(sid);
    const handle = me?.handle ?? "session";
    const askId = newAskId();
    const messageTs = await botClient().postBlocks(channel, questionBlocks(askId, v.spec, handle), questionsFallback(v.spec, handle), threadTs);
    const state: AskState = {
      askId,
      sessionId: sid,
      handle,
      channel,
      threadTs,
      messageTs,
      spec: v.spec,
      createdAt: Date.now(),
      status: "open",
      waiterPid: waitSec > 0 ? process.pid : null,
    };
    saveAsk(state);
    updateListener(sid, (cur) => (cur.current ? { ...cur, current: { ...cur.current, waiting: true, note: "⏸ waiting on your answer" } } : cur));
    if (waitSec <= 0) {
      out({ ok: true, askId, status: "asked", note: "the answers arrive as a watcher event with ask_id" });
      return;
    }
    const deadline = Date.now() + waitSec * 1000;
    while (Date.now() < deadline) {
      const s = loadAsk(askId);
      if (s?.status === "answered") {
        out({ ok: true, askId, status: "answered", answers: s.answers });
        return;
      }
      await Bun.sleep(1000);
    }
    // Hand over to the watcher; re-check once, in case the answer landed meanwhile.
    const last = loadAsk(askId);
    if (last) saveAsk({ ...last, waiterPid: null });
    const final = loadAsk(askId);
    if (final?.status === "answered") {
      out({ ok: true, askId, status: "answered", answers: final.answers });
      return;
    }
    out({ ok: true, askId, status: "pending", note: "not answered yet; the answers will arrive as a watcher event" });
  },

  /** Entry point for the plugin's hooks: `cc-on-slack hook <event>` with the hook JSON on stdin. */
  hook: async (args) => {
    let input: HookInput = {};
    try {
      input = JSON.parse((await readStdin()) || "{}") as HookInput;
    } catch {
      return; // never break the session over a hook
    }
    const port = getToken("bot") ? botClient() : NO_SLACK;
    try {
      // When this hook's process started: a background hook that started before the
      // turn ended must not mark the session busy again.
      const startedAt = Math.floor(performance.timeOrigin);
      switch (args[0]) {
        case "user-prompt-submit":
          onPromptSubmit(input, startedAt);
          break;
        case "post-tool-use":
          await onPostToolUse(input, port, Date.now(), startedAt);
          break;
        case "stop": {
          const d = await onStop(input, port);
          if (d.decision) out(d);
          else if (input.session_id) markIdle(input.session_id);
          break;
        }
        case "notification":
          await onNotification(input, port);
          break;
        case "session-end":
          await onSessionEnd(input, port);
          break;
        case "permission-request": {
          if (!getToken("bot")) break; // no Slack: the terminal asks as usual
          const d = await onPermissionRequest(input as PermissionInput, botClient());
          if (d) out(d);
          break;
        }
        case "pre-tool-use": {
          const secrets = rewriteForSecrets(input as PermissionInput);
          if (secrets) {
            out(secrets);
            break;
          }
          if (!getToken("bot")) break;
          const d = await onAskUserQuestion(input as PermissionInput, botClient());
          if (d) out(d);
          break;
        }
        case "session-start": {
          const d = sessionContext();
          if (d) out(d);
          break;
        }
      }
    } catch (err) {
      try {
        appendFileSync(paths.daemonLog, `${new Date().toISOString()} hook ${args[0]}: ${(err as Error).message}\n`);
      } catch {
        // nowhere to log
      }
    }
  },

  /** Say what the current task is doing now; shown by `/cc sessions`. */
  progress: (args) => {
    const note = args.join(" ").trim();
    if (!note) die("usage: cc-on-slack progress <short note>", 2);
    const l = updateListener(sessionId(), (cur) => (cur.current ? { ...cur, current: { ...cur.current, note } } : cur));
    out({ ok: !!l?.current });
  },

  stop: () => {
    out(removeListener(sessionId()) ? "stopped" : "this session was not listening");
  },

  forget: (args) => {
    const handle = args[0] ?? die("usage: cc-on-slack forget <handle>", 2);
    const gone = allListeners().filter((l) => l.handle === handle);
    for (const l of gone) removeListener(l.sessionId);
    out(`forgot ${gone.length}`);
  },

  /**
   * Run a command with secrets in its environment and their values masked in
   * its output: `cc-on-slack exec --secrets A,B -- <command...>`.
   */
  exec: async (args) => {
    const sep = args.indexOf("--");
    const head = sep >= 0 ? args.slice(0, sep) : args;
    const cmd = sep >= 0 ? args.slice(sep + 1) : [];
    if (!cmd.length) die("usage: cc-on-slack exec (--grant ID | --secrets A,B) -- <command...>", 2);
    const flag = (name: string) => (head.indexOf(name) >= 0 ? head[head.indexOf(name) + 1] : undefined);
    let names: string[];
    const grant = flag("--grant");
    if (grant) {
      // Made by the Bash hook for exactly this command: `bash -c <command>`.
      const r = redeemGrant(grant, cmd[0] === "bash" && cmd[1] === "-c" ? (cmd[2] ?? "") : "\0");
      if ("error" in r) die(`exec refused: ${r.error}`, 2);
      names = r.names;
    } else {
      // Naming secrets directly is for a person at a terminal, not for a session's commands.
      if (!process.stdin.isTTY) die("exec refused: --secrets needs a terminal; sessions use $NAME and the hook", 2);
      names = (flag("--secrets") ?? "").split(",").filter(Boolean);
    }
    const { values, missing } = loadSecrets(names);
    if (missing.length) die(`no secret called ${missing.join(", ")} (cc-on-slack secret list)`, 2);
    const proc = Bun.spawn(cmd, { env: { ...process.env, ...values }, stdin: "inherit", stdout: "pipe", stderr: "pipe" });
    const pump = async (stream: ReadableStream<Uint8Array>, to: NodeJS.WriteStream) => {
      const m = new Masker(values);
      const dec = new TextDecoder();
      for await (const chunk of stream) to.write(m.push(dec.decode(chunk, { stream: true })));
      to.write(m.flush());
    };
    await Promise.all([pump(proc.stdout, process.stdout), pump(proc.stderr, process.stderr)]);
    process.exit(await proc.exited);
  },

  /** Secrets: names in the config, values in the OS secret store. */
  secret: async (args) => {
    const [sub = "list", name] = args;
    if (sub === "list") return out(secretNames());
    if (!name || !validName(name)) die("usage: cc-on-slack secret set|rm NAME   (NAME: upper case, digits, _)", 2);
    if (sub === "set") {
      const value = await readStdin();
      if (!value) die("pipe the value on stdin: cc-on-slack secret set NAME  (then paste, Enter, Ctrl-D)", 2);
      return out(`stored ${name} in the ${setSecret(name, value)}`);
    }
    if (sub === "rm") return out(deleteSecret(name) ? `removed ${name}` : `no secret called ${name}`);
    if (sub === "trust" || sub === "untrust") {
      if (sub === "trust" && !secretNames().includes(name)) die(`no secret called ${name}`, 2);
      updateConfig((c) => ({
        ...c,
        trustedSecrets: sub === "trust" ? [...new Set([...c.trustedSecrets, name])] : c.trustedSecrets.filter((n) => n !== name),
      }));
      return out(sub === "trust" ? `${name}: commands that use it run without asking` : `${name}: commands that use it ask first`);
    }
    die("usage: cc-on-slack secret [list | set NAME | rm NAME | trust NAME | untrust NAME]", 2);
  },

  /** Plain environment variables for sessions started from Slack and for $ commands. */
  env: (args) => {
    const [sub = "list", pair] = args;
    if (sub === "list") return out(loadConfig().env);
    if (sub === "set" && pair && /^[A-Za-z_][A-Za-z0-9_]*=/.test(pair)) {
      const [k, ...v] = pair.split("=");
      updateConfig((c) => ({ ...c, env: { ...c.env, [k as string]: v.join("=") } }));
      return out(`set ${k}`);
    }
    if (sub === "unset" && pair) {
      updateConfig((c) => {
        const { [pair]: _gone, ...env } = c.env;
        return { ...c, env };
      });
      return out(`unset ${pair}`);
    }
    die("usage: cc-on-slack env [list | set NAME=value | unset NAME]", 2);
  },

  /** Settings only the computer may change. */
  config: (args) => {
    const [key, value] = args;
    if (key === "allow-unsafe-modes" && (value === "on" || value === "off")) {
      updateConfig((c) => ({ ...c, allowUnsafeModes: value === "on" }));
      return out(`bypassPermissions/dontAsk from Slack: ${value}`);
    }
    if (key === "slash-allow" && value) {
      const name = value.replace(/^\//, "");
      updateConfig((c) => ({ ...c, slashAllow: [...new Set([...c.slashAllow, name])] }));
      return out(`/${name} may run from Slack`);
    }
    if (key === "slash-deny" && value) {
      const name = value.replace(/^\//, "");
      updateConfig((c) => ({ ...c, slashAllow: c.slashAllow.filter((x) => x !== name) }));
      return out(`/${name} no longer runs from Slack`);
    }
    if (key === "shell-confirm" && (value === "on" || value === "off")) {
      updateConfig((c) => ({ ...c, shellConfirm: value === "on" }));
      return out(`confirm $ commands from Slack: ${value}`);
    }
    if (key === "default-model" || key === "default-mode") {
      updateConfig((c) => ({ ...c, [key === "default-model" ? "defaultModel" : "defaultMode"]: value || undefined }));
      return out(`${key}: ${value ?? "(none)"}`);
    }
    if (!key) {
      const c = loadConfig();
      return out({ allowUnsafeModes: !!c.allowUnsafeModes, slashAllow: c.slashAllow, defaultModel: c.defaultModel, defaultMode: c.defaultMode });
    }
    die("usage: cc-on-slack config [allow-unsafe-modes on|off | slash-allow <cmd> | slash-deny <cmd> | default-model <m> | default-mode <m>]", 2);
  },

  /** Folders sessions started from Slack may use: roots, short names and the default. */
  dirs: (args) => {
    const [sub = "list", a, b] = args;
    const abs = (p: string) => resolve(expandHome(p));
    if (sub === "list") {
      const cfg = loadConfig();
      return out({ roots: roots(cfg), default: cfg.defaultDir ?? roots(cfg)[0], names: cfg.dirs });
    }
    if (sub === "root" && a) {
      const path = abs(a);
      if (!existsSync(path)) die(`no folder ${path}`, 2);
      updateConfig((c) => ({ ...c, roots: [...new Set([...c.roots, path])] }));
      return out(`allowed ${path}`);
    }
    if (sub === "unroot" && a) {
      const path = abs(a);
      updateConfig((c) => ({ ...c, roots: c.roots.filter((r) => r !== path) }));
      return out(`no longer allowed: ${path}`);
    }
    if (sub === "add" && a && b) {
      const path = abs(b);
      if (!existsSync(path)) die(`no folder ${path}`, 2);
      updateConfig((c) => ({ ...c, dirs: { ...c.dirs, [a]: path } }));
      return out(`dir=${a} → ${path}`);
    }
    if (sub === "rm" && a) {
      updateConfig((c) => {
        const { [a]: _gone, ...dirs } = c.dirs;
        return { ...c, dirs };
      });
      return out(`removed ${a}`);
    }
    if (sub === "default" && a) {
      const path = abs(a);
      if (!existsSync(path)) die(`no folder ${path}`, 2);
      updateConfig((c) => ({ ...c, defaultDir: path }));
      return out(`default folder ${path}`);
    }
    die("usage: cc-on-slack dirs [list | root <path> | unroot <path> | add <name> <path> | rm <name> | default <path>]", 2);
  },

  status: () => {
    const sid = process.env.CLAUDE_CODE_SESSION_ID;
    const pid = daemonPid();
    const cfg = loadConfig();
    out({
      version: VERSION,
      daemon: pid ? `running (pid ${pid})` : "stopped",
      workspace: cfg.team?.name,
      access: { policy: cfg.policy, allowed: cfg.allowlist.length, pendingCodes: cfg.pending.length },
      tokens: { bot: tokenSource("bot"), app: tokenSource("app") },
      listeners: allListeners().map((l) => ({
        handle: l.handle,
        title: l.title,
        cwd: l.cwd,
        state: isLive(l) ? "live" : `stale ${Math.round((Date.now() - l.lastSeen) / 60_000)}m`,
        watcher: l.watcherPid && pidAlive(l.watcherPid) ? "running" : "none",
        handled: l.handled,
        thisSession: l.sessionId === sid,
      })),
    });
  },

  pair: (args) => {
    const code = args[0] ?? die("usage: cc-on-slack pair <code>", 2);
    const r = confirmPairing(loadConfig(), code);
    if (!r.ok) die(r.reason);
    saveConfig(r.cfg);
    out({
      ok: true,
      paired: r.userId,
      policy: r.cfg.policy,
      check: `Make sure ${r.userId} is your Slack user id (Slack: your profile → ⋮ → Copy member ID). If not, run \`cc-on-slack access revoke ${r.userId}\`.`,
    });
  },

  access: (args) => {
    const [sub, value] = args;
    const cfg = loadConfig();
    if (!sub) return out({ policy: cfg.policy, allowlist: cfg.allowlist, pending: cfg.pending.length });
    if (sub === "allow" && value) {
      saveConfig({ ...cfg, allowlist: [...new Set([...cfg.allowlist, value])] });
      return out(`allowed ${value}`);
    }
    if (sub === "revoke" && value) {
      saveConfig({ ...cfg, allowlist: cfg.allowlist.filter((u) => u !== value) });
      return out(`revoked ${value}`);
    }
    if (sub === "pairing" && (value === "on" || value === "off")) {
      saveConfig({ ...cfg, policy: value === "on" ? "pairing" : "allowlist", pending: value === "on" ? cfg.pending : [] });
      return out(`pairing ${value}`);
    }
    die("usage: cc-on-slack access [allow <user_id> | revoke <user_id> | pairing on|off]", 2);
  },

  /** The Slack app manifest, as YAML (default) or `--json` for the JSON tab of Slack's editor. */
  /**
   * The Slack app manifest, as YAML (default) or `--json`. `--command /name` renames
   * the slash command: Slack gives a command name to one app per workspace, so two
   * people running CC on Slack in the same workspace need different names.
   */
  manifest: (args) => {
    let yaml = readFileSync(MANIFEST, "utf8");
    const at = args.indexOf("--command");
    if (at >= 0) {
      const name = args[at + 1] ?? "";
      if (!/^\/[a-z0-9][a-z0-9_-]{0,30}$/.test(name)) die("usage: cc-on-slack manifest [--json] [--command /name]  (lower case, digits, - and _)", 2);
      yaml = yaml.replace("    - command: /cc\n", `    - command: ${name}\n`).replace("Try /cc help", `Try ${name} help`);
    }
    out(args.includes("--json") ? JSON.stringify(Bun.YAML.parse(yaml), null, 2) : yaml.trimEnd());
  },

  /** Store a token read from stdin: `cc-on-slack set-token bot` then paste. */
  "set-token": async (args) => {
    const kind = args[0] as TokenKind;
    if (kind !== "bot" && kind !== "app") die("usage: cc-on-slack set-token bot|app  (token on stdin)", 2);
    if (process.stdin.isTTY) process.stderr.write(`Paste the ${kind} token, then press Enter and Ctrl-D:\n`);
    const value = await readStdin();
    const problem = validateToken(kind, value);
    if (problem) die(problem, 2);
    out(`stored the ${kind} token in the ${storeToken(kind, value)}`);
  },

  /** Check tokens, scopes, workspace and daemon; print what to fix. */
  doctor: async () => {
    const report: Record<string, unknown> = { version: VERSION, bun: Bun.version };
    for (const kind of ["bot", "app"] as TokenKind[]) {
      report[`${kind}Token`] = tokenSource(kind);
    }
    const bot = getToken("bot");
    if (bot) {
      try {
        const me = await new Slack(bot).authTest();
        report.workspace = `${me.team} (${me.url})`;
        report.botUser = me.user_id;
      } catch (err) {
        report.botCheck = `failed: ${(err as Error).message}`;
      }
    }
    const app = getToken("app");
    if (app) {
      try {
        await new Slack(app).call("apps.connections.open");
        report.socketMode = "ok";
      } catch (err) {
        report.socketMode = `failed: ${(err as Error).message}`;
      }
    }
    const pid = daemonPid();
    report.daemon = pid ? `running (pid ${pid})` : "stopped";
    const connection = pid ? connectionReport(pid) : undefined;
    if (connection) report.connection = connection.text;
    const cfg = loadConfig();
    report.access = `${cfg.policy}, ${cfg.allowlist.length} allowed`;
    const fixes: string[] = [];
    if (!bot) fixes.push(`bot token missing: \`cc-on-slack set-token bot\` or ${tokenEnvNames.bot}`);
    if (!app) fixes.push(`app token missing: \`cc-on-slack set-token app\` or ${tokenEnvNames.app}`);
    if (String(report.socketMode ?? "").startsWith("failed")) fixes.push("enable Socket Mode and use an app-level token with connections:write");
    if (connection && !connection.ok) fixes.push("the daemon is not hearing from Slack: `cc-on-slack daemon restart`");
    if (cfg.allowlist.length === 0) fixes.push("nobody is paired yet: DM the bot, then run `cc-on-slack pair <code>`");
    report.fixes = fixes.length ? fixes : ["none"];
    out(report);
  },

  daemon: async (args) => {
    const sub = args[0];
    if (sub === "stop") return out(stopDaemon() ? "stopped" : "not running");
    if (sub === "restart") {
      stopDaemon();
      await Bun.sleep(500);
      return out(ensureDaemon());
    }
    if (sub === "status") {
      const pid = daemonPid();
      return out(pid ? `running (pid ${pid})` : "stopped");
    }
    await runDaemon(); // foreground
  },

  help: () =>
    out(`cc-on-slack ${VERSION}: drive Claude Code sessions from a Slack DM

Session commands (run inside a Claude Code session):
  start [name]                 listen in this session (default name: the session title)
  watch                        stream this session's messages (run under Monitor)
  wait-watcher [seconds]       exit 0 once a watcher serves this session
  reply <channel> <thread_ts>  post markdown from stdin as a thread reply
  notify [--to <user_id>]      start a new thread in your DM, markdown from stdin
  react <channel> <ts> <emoji> add a reaction
  upload <channel> <thread_ts> <file> [comment]
  done                         count a finished task
  stop                         stop listening in this session

Machine commands:
  status | doctor | manifest | version
  set-token bot|app            store a token read from stdin
  pair <code>                  confirm a pairing code a Slack user received
  access [allow|revoke <user_id> | pairing on|off]
  forget <handle>              remove a stale listener
  dirs [list|root|unroot|add|rm|default]
                               folders sessions started from Slack may use
  env [list | set NAME=value | unset NAME]
  secret [list | set NAME | rm NAME]   value on stdin; kept in the OS secret store
  secret trust|untrust NAME   let commands that use NAME run without asking (default: ask)
  exec --secrets A,B -- <cmd>  (in a terminal) run with secrets injected and masked
  config [allow-unsafe-modes on|off | slash-allow <cmd> | default-model <m> | default-mode <m>]
  daemon [stop|restart|status] run (foreground) or manage the daemon`),
};

const [cmd = "help", ...rest] = process.argv.slice(2);
const fn = commands[cmd] ?? commands.help!;
try {
  await fn(rest);
} catch (err) {
  die((err as Error).message);
}
