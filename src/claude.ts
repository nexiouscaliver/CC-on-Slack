import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { claudeConfigDir } from "./paths.ts";

/**
 * Drives real Claude Code sessions through the `claude` command line: start a
 * background session, list sessions, stop one, and resume one with a prompt.
 *
 * Facts this relies on (checked against Claude Code 2.1.348):
 *  - `claude --bg --name N "prompt"` prints `claude attach <id>`; `--session-id` is ignored with `--bg`.
 *  - `claude --resume <sessionId> --bg "prompt"` on a stopped session continues it under the same id,
 *    and a slash command as the prompt runs as if typed.
 *  - The same with any extra flag (`--model`, `--permission-mode`) starts a copy, with the whole
 *    conversation, under a new id, and prints a `note:` line naming it.
 *  - Environment variables of the calling shell do not reach a background session;
 *    `--settings '{"env":{…}}'` does.
 */

export interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type Runner = (args: string[], opts: { cwd?: string; timeoutMs?: number }) => Promise<RunResult>;

/** The daemon's environment minus what ties it to the session that started it. */
function childEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== "CLAUDE_CODE_SESSION_ID") env[k] = v;
  }
  return env;
}

export const defaultRunner: Runner = async (args, opts) => {
  const bin = process.env.CC_ON_SLACK_CLAUDE || "claude";
  const proc = Bun.spawn([bin, ...args], {
    cwd: opts.cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: childEnv(),
  });
  const timer = setTimeout(() => proc.kill(), opts.timeoutMs ?? 60_000);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  clearTimeout(timer);
  return { code, stdout, stderr };
};

/** One row of `claude agents --json`. */
export interface AgentRow {
  id?: string; // short id, background sessions only
  sessionId?: string;
  name?: string;
  cwd: string;
  kind: "interactive" | "background";
  state?: "working" | "blocked" | "done" | "failed" | "stopped";
  status?: "busy" | "waiting" | "idle";
  waitingFor?: string;
  pid?: number;
}

export class ClaudeError extends Error {
  constructor(
    message: string,
    readonly kind: "untrusted" | "failed" | "timeout",
  ) {
    super(message);
  }
}

export interface StartOptions {
  cwd: string;
  name: string;
  prompt: string;
  model?: string;
  mode?: string;
  env?: Record<string, string>;
  pluginDir?: string;
}

const ATTACH = /claude attach ([0-9a-f]{8})/;

function failure(r: RunResult): ClaudeError {
  const text = `${r.stderr}\n${r.stdout}`.trim();
  if (/not trusted/i.test(text)) {
    return new ClaudeError("this folder is not trusted yet: run `claude` in it once and accept the trust prompt", "untrusted");
  }
  const line = text.split("\n").find((l) => l.trim()) ?? `claude exited with ${r.code}`;
  return new ClaudeError(line.slice(0, 300), "failed");
}

function optionFlags(o: { model?: string; mode?: string; env?: Record<string, string>; pluginDir?: string }): string[] {
  const flags: string[] = [];
  if (o.model) flags.push("--model", o.model);
  if (o.mode) flags.push("--permission-mode", o.mode);
  if (o.env && Object.keys(o.env).length) flags.push("--settings", JSON.stringify({ env: o.env }));
  if (o.pluginDir) flags.push("--plugin-dir", o.pluginDir);
  return flags;
}

export class ClaudeCli {
  constructor(private readonly run: Runner = defaultRunner) {}

  async agents(): Promise<AgentRow[]> {
    const r = await this.run(["agents", "--json", "--all"], { timeoutMs: 30_000 });
    if (r.code !== 0) throw failure(r);
    try {
      const rows = JSON.parse(r.stdout) as AgentRow[];
      return Array.isArray(rows) ? rows : [];
    } catch {
      throw new ClaudeError("could not read `claude agents --json`", "failed");
    }
  }

  /** Names of the plugins installed and enabled for the user. */
  async enabledPlugins(): Promise<Set<string>> {
    const r = await this.run(["plugin", "list", "--json"], { timeoutMs: 30_000 });
    if (r.code !== 0) return new Set();
    try {
      const rows = JSON.parse(r.stdout) as Array<{ id?: string; enabled?: boolean }>;
      return new Set(rows.filter((p) => p.enabled === true && p.id).map((p) => (p.id as string).split("@")[0] as string));
    } catch {
      return new Set();
    }
  }

  /** Is a plugin named `name` installed and enabled for the user? */
  async pluginEnabled(name: string): Promise<boolean> {
    const r = await this.run(["plugin", "list", "--json"], { timeoutMs: 30_000 });
    if (r.code !== 0) return false;
    try {
      const rows = JSON.parse(r.stdout) as Array<{ id?: string; enabled?: boolean; scope?: string }>;
      return rows.some((p) => p.id?.split("@")[0] === name && p.enabled === true && p.scope === "user");
    } catch {
      return false;
    }
  }

  async row(id: string): Promise<AgentRow | undefined> {
    return (await this.agents()).find((a) => a.id === id || a.sessionId === id);
  }

  /** Start a background session; returns its short id and full session id. */
  async start(o: StartOptions): Promise<{ id: string; sessionId: string }> {
    const args = ["--bg", "--name", o.name, ...optionFlags(o), o.prompt];
    const r = await this.run(args, { cwd: o.cwd, timeoutMs: 60_000 });
    const id = ATTACH.exec(r.stdout + r.stderr)?.[1];
    if (r.code !== 0 || !id) throw failure(r);
    const sessionId = await this.sessionIdOf(id);
    return { id, sessionId };
  }

  /** The full session id of a short id; `claude agents` can lag a moment behind `--bg`. */
  async sessionIdOf(id: string, tries = 10): Promise<string> {
    for (let i = 0; i < tries; i++) {
      const row = await this.row(id);
      if (row?.sessionId) return row.sessionId;
      await Bun.sleep(1000);
    }
    throw new ClaudeError(`session ${id} did not appear in \`claude agents\``, "timeout");
  }

  async stop(id: string): Promise<void> {
    await this.run(["stop", id], { timeoutMs: 30_000 });
  }

  async remove(id: string): Promise<void> {
    await this.run(["rm", id], { timeoutMs: 30_000 });
  }

  /**
   * Send a prompt (a slash command included) to a background session. With no
   * flags the same session continues; with flags Claude Code starts a copy.
   */
  async resume(
    sessionId: string,
    prompt: string,
    o: { cwd: string; model?: string; mode?: string; env?: Record<string, string>; pluginDir?: string },
  ): Promise<{ id: string; sessionId: string; copied: boolean }> {
    const args = ["--resume", sessionId, "--bg", ...optionFlags(o), prompt];
    const r = await this.run(args, { cwd: o.cwd, timeoutMs: 60_000 });
    const id = ATTACH.exec(r.stdout + r.stderr)?.[1];
    if (r.code !== 0 || !id) throw failure(r);
    const copied = !sessionId.startsWith(id);
    return { id, sessionId: copied ? await this.sessionIdOf(id) : sessionId, copied };
  }

  /** Wait until a session is idle (or stopped), polling `claude agents`. */
  async waitIdle(id: string, timeoutMs: number, startedAfter = 0): Promise<AgentRow | undefined> {
    const deadline = Date.now() + timeoutMs;
    await Bun.sleep(Math.max(0, Math.min(3000, startedAfter)));
    while (Date.now() < deadline) {
      const row = await this.row(id).catch(() => undefined);
      if (!row || row.state === "stopped" || row.state === "failed") return row;
      if (row.status === "idle" || row.status === undefined) return row;
      await Bun.sleep(2000);
    }
    throw new ClaudeError("timed out waiting for the session to finish", "timeout");
  }
}

// ── transcripts ───────────────────────────────────────────────────────────────

/** A session's transcript file, under ~/.claude/projects/<encoded cwd>/<sessionId>.jsonl. */
export function transcriptPath(cwd: string, sessionId: string): string | undefined {
  const root = join(claudeConfigDir(), "projects");
  const direct = join(root, cwd.replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
  if (existsSync(direct)) return direct;
  try {
    for (const dir of readdirSync(root)) {
      const f = join(root, dir, `${sessionId}.jsonl`);
      if (existsSync(f)) return f;
    }
  } catch {
    // no projects folder
  }
  return undefined;
}

interface Entry {
  type?: string;
  subtype?: string;
  content?: unknown;
  message?: { model?: string; content?: unknown; usage?: Record<string, number> };
}

function entries(file: string): Entry[] {
  const out: Entry[] = [];
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line) as Entry);
    } catch {
      // a line being written
    }
  }
  return out;
}

export function lineCount(file: string | undefined): number {
  if (!file || !existsSync(file)) return 0;
  return readFileSync(file, "utf8").split("\n").filter(Boolean).length;
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === "object" && "text" in c ? String((c as { text: unknown }).text) : ""))
      .join("");
  }
  return "";
}

export function stripAnsi(s: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: terminal escape codes
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/\x1b\][^\x07]*\x07/g, "");
}

export interface ContextUsage {
  model?: string;
  tokens: number; // what the last request sent: input + cache reads + cache writes
  window?: number; // from the newest /context output, when there is one
}

/**
 * Context in use, from the last assistant message's usage. The window size is
 * only known when /context ran in this session (its "Tokens: 96.4k / 1m" line).
 */
export function contextUsage(file: string): ContextUsage | undefined {
  let last: ContextUsage | undefined;
  let window: number | undefined;
  for (const e of entries(file)) {
    const u = e.message?.usage;
    if (e.type === "assistant" && u) {
      const tokens =
        (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      if (tokens > 0) last = { model: e.message?.model, tokens };
    }
    const m = /\*\*Tokens:\*\*\s*[\d.]+k?\s*\/\s*([\d.]+)\s*([km]?)/i.exec(textOf(e.message?.content ?? e.content));
    if (m?.[1]) window = Number(m[1]) * (m[2]?.toLowerCase() === "m" ? 1_000_000 : m[2]?.toLowerCase() === "k" ? 1000 : 1);
  }
  return last ? { ...last, window } : undefined;
}

/**
 * What local commands printed after line `from`: the markdown a command leaves
 * for Claude (/context writes "## Context Usage") wins over its terminal text.
 */
export function commandOutputSince(file: string, from: number): string[] {
  const out: string[] = [];
  for (const e of entries(file).slice(from)) {
    const text = textOf(e.message?.content ?? e.content);
    if (/^\s*## Context Usage/.test(text)) {
      out.push(text.trim());
      continue;
    }
    const m = /<local-command-stdout>([\s\S]*?)<\/local-command-stdout>/.exec(text);
    if (m?.[1] !== undefined) {
      const clean = stripAnsi(m[1]).trim();
      if (clean) out.push(clean);
    }
  }
  // /context prints a terminal chart and leaves the same numbers as markdown; keep the markdown.
  const hasMarkdown = out.some((o) => o.startsWith("## Context Usage"));
  return hasMarkdown ? out.filter((o) => o.startsWith("## Context Usage") || !/^context usage/i.test(o)) : out;
}

/** Last time the transcript changed, as a liveness hint. */
export function transcriptMtime(file: string | undefined): number {
  try {
    return file ? statSync(file).mtimeMs : 0;
  } catch {
    return 0;
  }
}
