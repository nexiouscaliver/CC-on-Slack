import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { paths } from "./paths.ts";

/**
 * Attachments on a message for a session: downloaded by the daemon (which holds the
 * bot token; the session never sees it) into ~/.cc-on-slack/files/<message ts>/, and
 * handed to the session as paths. Folders are owner-only and removed after a week.
 */

export const FILE_MAX_BYTES = 25 * 1024 * 1024;
export const MAX_FILES = 10;
export const KEEP_MS = 7 * 24 * 60 * 60_000;

export interface SlackFile {
  id: string;
  name?: string;
  url_private_download?: string;
  url_private?: string;
  size?: number;
}

/** What the session gets for each attachment: where it was saved, or why it was not. */
export interface SavedFile {
  id: string;
  name: string;
  path?: string;
  bytes?: number;
  error?: string;
}

export type Downloader = (url: string, maxBytes: number) => Promise<Buffer>;

const REASONS: Record<string, string> = {
  too_big: `larger than ${FILE_MAX_BYTES / 1024 / 1024} MB`,
  missing_scope_files_read: "the Slack app lacks the files:read scope: update its manifest and reinstall it",
  not_a_slack_url: "not a file stored in Slack",
  no_url: "Slack gave no download address (an external or hidden file)",
};

/** A file name that is safe as one path segment: no folders, no leading dot, nothing odd. */
export function safeName(name: string | undefined, fallback: string): string {
  const base = (name ?? "").split(/[\\/]/).pop() ?? "";
  const clean = base
    .replace(/[^\w.\- ()]/g, "_")
    .replace(/^\.+/, "")
    .trim()
    .slice(0, 120);
  return clean || fallback;
}

function folderFor(ts: string): string {
  return join(paths.files, ts.replace(/[^0-9.]/g, "") || "unknown");
}

/** Download a message's attachments. Never throws: a file that fails carries its reason. */
export async function saveAttachments(files: SlackFile[], ts: string, download: Downloader): Promise<SavedFile[]> {
  const dir = folderFor(ts);
  const used = new Set<string>();
  const out: SavedFile[] = [];
  for (const [i, f] of files.entries()) {
    let name = safeName(f.name, `file-${i + 1}`);
    while (used.has(name)) name = `${i + 1}-${name}`;
    used.add(name);
    if (i >= MAX_FILES) {
      out.push({ id: f.id, name, error: `only the first ${MAX_FILES} attachments are downloaded` });
      continue;
    }
    const url = f.url_private_download ?? f.url_private;
    if (!url) {
      out.push({ id: f.id, name, error: REASONS.no_url });
      continue;
    }
    if ((f.size ?? 0) > FILE_MAX_BYTES) {
      out.push({ id: f.id, name, error: REASONS.too_big });
      continue;
    }
    try {
      const body = await download(url, FILE_MAX_BYTES);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const path = join(dir, name);
      writeFileSync(path, body, { mode: 0o600 });
      out.push({ id: f.id, name, path, bytes: body.length });
    } catch (err) {
      const code = (err as { code?: string }).code ?? (err as Error).message;
      out.push({ id: f.id, name, error: REASONS[code] ?? `download failed (${code})` });
    }
  }
  return out;
}

/** Remove attachment folders older than KEEP_MS. */
export function pruneFiles(now = Date.now()): void {
  if (!existsSync(paths.files)) return;
  for (const entry of readdirSync(paths.files)) {
    const dir = join(paths.files, entry);
    try {
      if (now - statSync(dir).mtimeMs > KEEP_MS) rmSync(dir, { recursive: true, force: true });
    } catch {
      // gone already
    }
  }
}

/** The lines added to the task text, so the session knows where its attachments are. */
export function attachmentNote(saved: SavedFile[]): string {
  if (!saved.length) return "";
  const lines = saved.map((f) => (f.path ? `- ${f.name}: ${f.path} (${f.bytes} bytes)` : `- ${f.name}: not downloaded, ${f.error}`));
  return ["", "[attachments] The user attached these files; they are saved on this computer:", ...lines].join("\n");
}
