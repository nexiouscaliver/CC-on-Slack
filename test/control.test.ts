import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCli, commandOutputSince, contextUsage, type AgentRow, type Runner } from "../src/claude.ts";
import { DEFAULT_CONFIG, loadConfig, saveConfig, type Config } from "../src/config.ts";
import {
  createControl,
  isSlashCommand,
  MANAGED_PROMPT,
  modeProblem,
  slashProblem,
  parseBang,
  parseOptions,
  resolveDir,
  uniqueHandle,
  type ControlPort,
} from "../src/control.ts";
import { allListeners, loadListener, saveListener } from "../src/registry.ts";
import { readFrom } from "../src/spool.ts";
import { listener, tempHome } from "./helpers.ts";

describe("parsing", () => {
  test("options anywhere, quoted or not, known keys only", () => {
    expect(parseOptions('fix it dir=~/work/api model=opus name="api tests" x=1')).toEqual({
      opts: { dir: "~/work/api", model: "opus", name: "api tests" },
      rest: "fix it x=1",
    });
  });

  test("bang commands", () => {
    expect(parseBang("!new dir=api run the tests")).toEqual({ cmd: "new", opts: { dir: "api" }, rest: "run the tests" });
    expect(parseBang("!STATUS")).toEqual({ cmd: "status", opts: {}, rest: "" });
    expect(parseBang("hello !new")).toBeUndefined();
    expect(parseBang("! new")).toBeUndefined();
  });

  test("slash commands, not paths", () => {
    expect(isSlashCommand("/compact keep the API notes")).toBe(true);
    expect(isSlashCommand("/regenloop:regenloop-run fix it")).toBe(true);
    expect(isSlashCommand("/context")).toBe(true);
    expect(isSlashCommand("/usr/bin/env is broken")).toBe(false);
    expect(isSlashCommand("run /compact")).toBe(false);
  });
});

describe("what Slack may not do", () => {
  const cfg = (over: Partial<Config> = {}): Config => ({ ...DEFAULT_CONFIG, ...over });

  test("only safe built-in and plugin slash commands", () => {
    const plugins = new Set(["regenloop"]);
    for (const ok of ["/compact keep notes", "/context", "/clear", "/regenloop:regenloop-run fix it"]) {
      expect(slashProblem(ok, cfg(), plugins)).toBeUndefined();
    }
    for (const bad of [
      "/permissions", "/add-dir /", "/hooks", "/config", "/mcp", "/login", "/plugin install x", "/my-command",
      "/export /etc/x", "/memory", "/project:deploy", "/user:thing", "/other:cmd",
    ]) {
      expect(slashProblem(bad, cfg(), plugins)).toBeString();
    }
    expect(slashProblem("/my-command", cfg({ slashAllow: ["my-command"] }))).toBeUndefined();
  });

  test("modes that skip permission checks need a local opt-in", () => {
    expect(modeProblem("plan", cfg())).toBeUndefined();
    expect(modeProblem("bypassPermissions", cfg())).toContain("allow-unsafe-modes");
    expect(modeProblem("dontAsk", cfg())).toContain("allow-unsafe-modes");
    expect(modeProblem("bypassPermissions", cfg({ allowUnsafeModes: true }))).toBeUndefined();
    expect(modeProblem("yolo", cfg())).toContain("Unknown mode");
  });

  test("no folder is allowed until one is set on the computer", () => {
    const r = resolveDir(undefined, cfg());
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.text).toContain("dirs root");
  });
});

describe("folders and names", () => {
  let root: string;
  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ccs-root-")));
    mkdirSync(join(root, "api"));
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));
  const cfg = (over: Partial<Config> = {}): Config => ({ ...DEFAULT_CONFIG, roots: [root], ...over });

  test("a folder inside a root, by path, relative path or short name", () => {
    expect(resolveDir(join(root, "api"), cfg())).toEqual({ ok: true, path: join(root, "api") });
    expect(resolveDir("api", cfg())).toEqual({ ok: true, path: join(root, "api") });
    expect(resolveDir("svc", cfg({ dirs: { svc: join(root, "api") } }))).toEqual({ ok: true, path: join(root, "api") });
    expect(resolveDir(undefined, cfg())).toEqual({ ok: true, path: root });
  });

  test("refuses folders outside the roots and missing folders", () => {
    const outside = resolveDir(tmpdir(), cfg());
    expect(outside.ok).toBe(false);
    expect(resolveDir(join(root, "nope"), cfg()).ok).toBe(false);
    // A sibling whose name starts like the root is still outside it.
    const sibling = realpathSync(mkdtempSync(`${root}-x`));
    expect(resolveDir(sibling, cfg()).ok).toBe(false);
    rmSync(sibling, { recursive: true, force: true });
  });

  test("unique handles", () => {
    const taken = [listener("api"), listener("api-2")];
    expect(uniqueHandle("API", taken)).toBe("api-3");
    expect(uniqueHandle("web", taken)).toBe("web");
  });
});

/** A fake `claude` command: background sessions in memory, transcripts on disk. */
class FakeClaude {
  calls: Array<{ args: string[]; cwd?: string }> = [];
  rows: AgentRow[] = [];
  next = 0;
  constructor(private readonly projects: string) {}

  private newId(): string {
    this.next += 1;
    return `${String(this.next).padStart(8, "a")}`.slice(-8);
  }

  transcript(cwd: string, sid: string): string {
    const dir = join(this.projects, cwd.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(dir, { recursive: true });
    return join(dir, `${sid}.jsonl`);
  }

  runner: Runner = async (args, opts) => {
    this.calls.push({ args, cwd: opts.cwd });
    const ok = (stdout: string) => ({ code: 0, stdout, stderr: "" });
    if (args[0] === "agents") return ok(JSON.stringify(this.rows));
    if (args[0] === "plugin") return ok("[]");
    if (args[0] === "stop" || args[0] === "rm") {
      const row = this.rows.find((r) => r.id === args[1]);
      if (row) row.state = "stopped";
      if (args[0] === "rm") this.rows = this.rows.filter((r) => r.id !== args[1]);
      return ok("");
    }
    const prompt = args[args.length - 1] ?? "";
    if (args[0] === "--bg") {
      const id = this.newId();
      const sid = `${id}-0000-0000-0000-000000000000`;
      this.rows.push({ id, sessionId: sid, cwd: opts.cwd ?? "", kind: "background", state: "working", status: "idle" });
      writeFileSync(this.transcript(opts.cwd ?? "", sid), "");
      return ok(`claude attach ${id}    open in this terminal\n`);
    }
    if (args[0] === "--resume") {
      const sid = args[1] ?? "";
      const flagged = args.slice(3, -1).length > 0;
      const old = this.rows.find((r) => r.sessionId === sid);
      if (flagged) {
        const id = this.newId();
        const nsid = `${id}-1111-1111-1111-111111111111`;
        this.rows.push({ id, sessionId: nsid, cwd: opts.cwd ?? "", kind: "background", state: "working", status: "idle" });
        writeFileSync(this.transcript(opts.cwd ?? "", nsid), "");
        return ok(`note: started a copy as ${id}.\n  claude attach ${id}    open in this terminal\n`);
      }
      if (old) old.state = "working";
      if (prompt.startsWith("/compact")) {
        appendFileSync(
          this.transcript(opts.cwd ?? "", sid),
          `${JSON.stringify({ type: "system", subtype: "local_command", content: "<local-command-stdout>\u001b[2mCompacted. Summary kept.\u001b[22m</local-command-stdout>" })}\n`,
        );
      }
      return ok(`claude attach ${sid.slice(0, 8)}    open in this terminal\n`);
    }
    return { code: 1, stdout: "", stderr: "unexpected" };
  };
}

class FakePort implements ControlPort {
  posts: Array<{ text: string; threadTs?: string }> = [];
  reactions: string[] = [];
  async postMarkdown(_c: string, text: string, threadTs?: string) {
    this.posts.push({ text, threadTs });
    return ["1.1"];
  }
  async react(_c: string, _ts: string, name: string) {
    this.reactions.push(name);
  }
  last(): string {
    return this.posts[this.posts.length - 1]?.text ?? "";
  }
}

describe("control", () => {
  let home: ReturnType<typeof tempHome>;
  let projects: string;
  let work: string;
  let fake: FakeClaude;
  let port: FakePort;
  let control: ReturnType<typeof createControl>;
  const prevConfigDir = process.env.CLAUDE_CONFIG_DIR;

  beforeEach(() => {
    home = tempHome();
    projects = join(home.dir, "claude", "projects");
    process.env.CLAUDE_CONFIG_DIR = join(home.dir, "claude");
    work = realpathSync(mkdtempSync(join(tmpdir(), "ccs-work-")));
    saveConfig({ ...loadConfig(), roots: [work], env: { FOO: "bar" } });
    fake = new FakeClaude(projects);
    port = new FakePort();
    control = createControl({ port, claude: new ClaudeCli(fake.runner), log: () => {}, pluginDir: () => "/plugin", settleMs: 0 });
  });
  afterEach(() => {
    home.cleanup();
    rmSync(work, { recursive: true, force: true });
    if (prevConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prevConfigDir;
  });

  const where = { user: "U1", channel: "D1", ts: "100.1" };

  test("!new starts a background session, registers it and hands it the task", async () => {
    await control.handle(parseBang("!new model=sonnet name=api fix the tests") as never, where);
    const start = fake.calls.find((c) => c.args[0] === "--bg");
    expect(start?.cwd).toBe(work);
    expect(start?.args).toEqual([
      "--bg", "--name", "api", "--model", "sonnet", "--settings", JSON.stringify({ env: { FOO: "bar" } }),
      "--plugin-dir", "/plugin", MANAGED_PROMPT,
    ]);
    const [l] = allListeners();
    expect(l).toMatchObject({ handle: "api", kind: "managed", bgId: "aaaaaaa1", model: "sonnet", cwd: work });
    expect(l?.threads["100.1"]).toBeDefined();
    const { events } = readFrom(0);
    expect(events).toEqual([expect.objectContaining({ to: l?.sessionId, text: "fix the tests", ts: "100.1", threadTs: "100.1" })]);
    expect(port.last()).toContain("is running");
  });

  test("!new refuses a folder outside the allowed roots", async () => {
    await control.handle(parseBang(`!new dir=${tmpdir()} hi`) as never, where);
    expect(fake.calls.some((c) => c.args[0] === "--bg")).toBe(false);
    expect(port.last()).toContain("outside the allowed folders");
  });

  test("!model continues the conversation in a copy and moves the listener", async () => {
    await control.handle(parseBang("!new name=api") as never, where);
    const before = allListeners()[0];
    if (!before) throw new Error("no listener");
    await control.handle(parseBang("!model opus") as never, { ...where, threadTs: "100.1", owner: before });
    await Bun.sleep(20);
    const after = allListeners();
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ handle: "api", model: "opus", bgId: "aaaaaaa2" });
    expect(after[0]?.sessionId).not.toBe(before.sessionId);
    expect(loadListener(before.sessionId)).toBeUndefined();
    expect(fake.calls.some((c) => c.args[0] === "rm" && c.args[1] === "aaaaaaa1")).toBe(true);
    expect(port.last()).toContain("model → opus");
  });

  test("a slash command runs through stop and resume, and its output is posted", async () => {
    await control.handle(parseBang("!new name=api") as never, where);
    const l = allListeners()[0];
    if (!l) throw new Error("no listener");
    await control.runSlash({ ...where, threadTs: "100.1" }, l, "/compact keep the API notes");
    const resume = fake.calls.find((c) => c.args[0] === "--resume");
    expect(resume?.args).toEqual(["--resume", l.sessionId, "--bg", "/compact keep the API notes"]);
    expect(fake.calls.some((c) => c.args[0] === "stop")).toBe(true);
    expect(port.last()).toContain("Compacted. Summary kept.");
    expect(loadListener(l.sessionId)?.busyWith).toBeUndefined();
  });

  test("/model typed as a slash command changes the model without touching the default", async () => {
    await control.handle(parseBang("!new name=api") as never, where);
    const l = allListeners()[0];
    if (!l) throw new Error("no listener");
    await control.runSlash({ ...where, threadTs: "100.1" }, l, "/model haiku");
    expect(fake.calls.some((c) => c.args.includes("/model haiku"))).toBe(false);
    expect(allListeners()[0]?.model).toBe("haiku");
  });

  test("a terminal session refuses model and slash commands", async () => {
    const term = listener("term");
    saveListener(term);
    await control.handle(parseBang("!model opus") as never, { ...where, owner: term });
    expect(port.last()).toContain("runs in a terminal");
    await control.runSlash(where, term, "/compact");
    expect(port.last()).toContain("runs in a terminal");
    expect(fake.calls.filter((c) => c.args[0] !== "agents")).toEqual([]);
  });

  test("!new mode=bypassPermissions is refused without the local opt-in", async () => {
    await control.handle(parseBang("!new mode=bypassPermissions do it") as never, where);
    expect(fake.calls.some((c) => c.args[0] === "--bg")).toBe(false);
    expect(port.last()).toContain("allow-unsafe-modes");
  });

  test("a dangerous slash command is refused before the session is touched", async () => {
    await control.handle(parseBang("!new name=api") as never, where);
    const l = allListeners()[0];
    if (!l) throw new Error("no listener");
    await control.runSlash({ ...where, threadTs: "100.1" }, l, "/add-dir /");
    expect(fake.calls.some((c) => c.args[0] === "stop" || c.args[0] === "--resume")).toBe(false);
    expect(port.last()).toContain("can't be run from Slack");
  });

  test("a session in the middle of a turn is not interrupted by a control command", async () => {
    await control.handle(parseBang("!new name=api") as never, where);
    const l = allListeners()[0];
    if (!l) throw new Error("no listener");
    const row = fake.rows[0];
    if (row) row.status = "busy";
    await control.runSlash({ ...where, threadTs: "100.1" }, l, "/compact");
    expect(fake.calls.some((c) => c.args[0] === "stop")).toBe(false);
    expect(port.last()).toContain("middle of a turn");
  });

  test("a command without a thread needs a name when several sessions run", async () => {
    saveListener(listener("one", { kind: "managed", bgId: "11111111" }));
    saveListener(listener("two", { kind: "managed", bgId: "22222222" }));
    await control.handle(parseBang("!status") as never, where);
    expect(port.last()).toContain("Which session?");
    await control.handle(parseBang("!status two") as never, where);
    expect(port.last()).toContain("`two`");
  });
});

describe("transcripts", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "ccs-tr-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("context in use from the last assistant message, window from /context", () => {
    const f = join(dir, "t.jsonl");
    const lines = [
      { type: "assistant", message: { model: "claude-x", usage: { input_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 90 } } },
      { type: "user", message: { content: "## Context Usage\n\n**Model:** claude-x  **Tokens:** 96.4k / 1m (10%)" } },
      { type: "assistant", message: { model: "claude-x", usage: { input_tokens: 5, cache_read_input_tokens: 2000, cache_creation_input_tokens: 0 } } },
    ];
    writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n"));
    expect(contextUsage(f)).toEqual({ model: "claude-x", tokens: 2005, window: 1_000_000 });
  });

  test("command output prefers the markdown /context leaves for Claude", () => {
    const f = join(dir, "t.jsonl");
    const lines = [
      { type: "system", subtype: "local_command", content: "<local-command-stdout>\u001b[1mContext usage\u001b[22m ⛁ ⛁</local-command-stdout>" },
      { type: "user", message: { content: "## Context Usage\n\n**Tokens:** 1k / 1m" } },
    ];
    writeFileSync(f, lines.map((l) => JSON.stringify(l)).join("\n"));
    expect(commandOutputSince(f, 0)).toEqual(["## Context Usage\n\n**Tokens:** 1k / 1m"]);
  });
});
