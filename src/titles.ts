import { readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import { readJson } from "./fsutil.ts";
import { claudeConfigDir } from "./paths.ts";

const HANDLE_MAX = 40;

/** "Kleem load test!" -> "kleem-load-test", capped at 40 chars on a word boundary. */
export function slugify(text: string): string {
  let slug = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug.length > HANDLE_MAX) {
    const cut = slug.slice(0, HANDLE_MAX);
    const lastDash = cut.lastIndexOf("-");
    slug = lastDash > 0 ? cut.slice(0, lastDash) : cut;
  }
  return slug;
}

export type TitleSource = "typed" | "renamed" | "job" | "auto" | "folder";

/** Latest value of one entry type in a session transcript (JSON lines). */
export function lastEntryValue(transcriptText: string, type: string, key: string): string {
  let value = "";
  const marker = `"type":"${type}"`;
  for (const line of transcriptText.split("\n")) {
    if (!line.includes(marker)) continue;
    try {
      const v = (JSON.parse(line) as Record<string, unknown>)[key];
      if (typeof v === "string" && v) value = v;
    } catch {
      // a partially written last line; ignore
    }
  }
  return value;
}

function findTranscript(sessionId: string): string | undefined {
  const projects = join(claudeConfigDir(), "projects");
  let dirs: string[] = [];
  try {
    dirs = readdirSync(projects);
  } catch {
    return undefined;
  }
  for (const dir of dirs) {
    const file = join(projects, dir, `${sessionId}.jsonl`);
    try {
      return readFileSync(file, "utf8");
    } catch {
      // not in this project folder
    }
  }
  return undefined;
}

/**
 * Best-effort session title, in this order:
 *  1. a name the user gave with /rename (transcript "custom-title")
 *  2. the background-job name (when run as a background job)
 *  3. the automatic title (transcript "agent-name" / "ai-title")
 *  4. the folder name
 * The transcript format is not a public API, so every step degrades quietly.
 */
export function resolveTitle(sessionId: string, cwd = process.cwd()): { title: string; source: TitleSource } {
  const transcript = sessionId ? findTranscript(sessionId) : undefined;
  if (transcript) {
    const renamed = lastEntryValue(transcript, "custom-title", "customTitle");
    if (renamed) return { title: renamed, source: "renamed" };
  }
  const jobDir = process.env.CLAUDE_JOB_DIR;
  if (jobDir) {
    const name = readJson<{ name?: string }>(join(jobDir, "state.json"))?.name;
    if (name) return { title: name, source: "job" };
  }
  if (transcript) {
    const auto =
      lastEntryValue(transcript, "agent-name", "agentName") || lastEntryValue(transcript, "ai-title", "aiTitle");
    if (auto) return { title: auto, source: "auto" };
  }
  return { title: basename(cwd), source: "folder" };
}
