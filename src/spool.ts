import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { ensureDir } from "./fsutil.ts";
import { paths, stateDir } from "./paths.ts";

/** One routed message, written by the daemon and read by one session's watcher. */
export interface SpoolEvent {
  to: string; // session id
  handle: string;
  channel: string;
  ts: string;
  threadTs: string;
  text: string;
  link?: string;
  files?: Array<{ id: string; name?: string; path?: string; bytes?: number; error?: string }>;
  /** "shell": the result of a `$` command, not something the user wrote. */
  kind?: "shell";
  /** Set when this event is the answer to a clickable question. */
  askId?: string;
  answers?: Array<{ question: string; multiSelect: boolean; selected: string[] }>;
}

const MAX_BYTES = 1_000_000;
const KEEP_LINES = 500;

export function appendEvent(ev: SpoolEvent): void {
  ensureDir(stateDir());
  if (existsSync(paths.spool) && statSync(paths.spool).size > MAX_BYTES) {
    const lines = readFileSync(paths.spool, "utf8").split("\n").filter(Boolean).slice(-KEEP_LINES);
    writeFileSync(paths.spool, `${lines.join("\n")}\n`, { mode: 0o600 });
  }
  appendFileSync(paths.spool, `${JSON.stringify(ev)}\n`, { mode: 0o600 });
}

/**
 * Read complete lines after `offset`. Returns the events and the new offset.
 * A shrunken file (the daemon trimmed it) restarts from 0; callers dedupe by ts.
 */
export function readFrom(offset: number): { events: SpoolEvent[]; offset: number } {
  if (!existsSync(paths.spool)) return { events: [], offset: 0 };
  const size = statSync(paths.spool).size;
  let start = size < offset ? 0 : offset;
  if (size === start) return { events: [], offset: start };
  const chunk = readFileSync(paths.spool).subarray(start);
  const lastNl = chunk.lastIndexOf(0x0a);
  if (lastNl < 0) return { events: [], offset: start }; // partial line only
  const events: SpoolEvent[] = [];
  for (const line of chunk.subarray(0, lastNl).toString("utf8").split("\n")) {
    if (!line) continue;
    try {
      events.push(JSON.parse(line) as SpoolEvent);
    } catch {
      // skip a corrupt line rather than stall the watcher
    }
  }
  start += lastNl + 1;
  return { events, offset: start };
}

/** The spool's current end: a new listener starts reading here. */
export function spoolEnd(): number {
  try {
    return statSync(paths.spool).size;
  } catch {
    return 0;
  }
}
