import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lastEntryValue, resolveTitle, slugify } from "../src/titles.ts";

describe("slugify", () => {
  test("lowercases and dashes", () => expect(slugify("Kleem Load Test!")).toBe("kleem-load-test"));
  test("trims stray dashes", () => expect(slugify("  [cleo] fix  ")).toBe("cleo-fix"));
  test("caps at 40 characters on a word boundary", () => {
    const s = slugify("a very long session title that keeps going and going forever");
    expect(s.length).toBeLessThanOrEqual(40);
    expect(s.endsWith("-")).toBe(false);
    expect(s).toBe("a-very-long-session-title-that-keeps");
  });
});

describe("resolveTitle", () => {
  let config: string;
  const sid = "11111111-2222-3333-4444-555555555555";
  const saved = { cfg: process.env.CLAUDE_CONFIG_DIR, job: process.env.CLAUDE_JOB_DIR };

  beforeEach(() => {
    config = mkdtempSync(join(tmpdir(), "ccs-claude-"));
    process.env.CLAUDE_CONFIG_DIR = config;
    delete process.env.CLAUDE_JOB_DIR;
    mkdirSync(join(config, "projects", "-tmp-project"), { recursive: true });
  });
  afterEach(() => {
    rmSync(config, { recursive: true, force: true });
    if (saved.cfg === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved.cfg;
    if (saved.job !== undefined) process.env.CLAUDE_JOB_DIR = saved.job;
  });

  const write = (lines: object[]) =>
    writeFileSync(
      join(config, "projects", "-tmp-project", `${sid}.jsonl`),
      `${lines.map((l) => JSON.stringify(l)).join("\n")}\n`,
    );

  test("a rename wins over the automatic title", () => {
    write([
      { type: "ai-title", aiTitle: "auto name" },
      { type: "custom-title", customTitle: "my name" },
    ]);
    expect(resolveTitle(sid)).toEqual({ title: "my name", source: "renamed" });
  });

  test("the latest automatic title is used", () => {
    write([
      { type: "ai-title", aiTitle: "first" },
      { type: "ai-title", aiTitle: "second" },
    ]);
    expect(resolveTitle(sid)).toEqual({ title: "second", source: "auto" });
  });

  test("a background job's name beats the automatic title", () => {
    write([{ type: "ai-title", aiTitle: "auto" }]);
    const job = mkdtempSync(join(tmpdir(), "ccs-job-"));
    writeFileSync(join(job, "state.json"), JSON.stringify({ name: "job name" }));
    process.env.CLAUDE_JOB_DIR = job;
    expect(resolveTitle(sid)).toEqual({ title: "job name", source: "job" });
    rmSync(job, { recursive: true, force: true });
  });

  test("falls back to the folder name", () => {
    expect(resolveTitle("no-such-session", "/work/my-repo")).toEqual({ title: "my-repo", source: "folder" });
  });

  test("tolerates a half-written last line", () => {
    expect(lastEntryValue('{"type":"ai-title","aiTitle":"ok"}\n{"type":"ai-title","aiT', "ai-title", "aiTitle")).toBe("ok");
  });
});
