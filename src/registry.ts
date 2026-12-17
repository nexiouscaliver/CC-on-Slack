import { readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { pidAlive, readJson, writeJson } from "./fsutil.ts";
import { paths } from "./paths.ts";

/** One Claude Code session that listens to the inbox. */
export interface Listener {
  sessionId: string;
  handle: string;
  title: string;
  cwd: string;
  startedAt: number; // epoch ms
  lastSeen: number; // epoch ms, refreshed by the watcher
  watcherPid: number | null;
  spoolOffset: number;
  deliveredTs: number; // newest Slack ts printed, guards replays
  /** Threads this session answered in: thread ts -> last touched (epoch ms). */
  threads: Record<string, number>;
  handled: number;
  /** The task being worked on, set by the watcher when it delivers one. */
  current?: CurrentTask;
  /** The last finished task, set by `cc-on-slack done`. */
  last?: LastTask;
  /**
   * "attached": a terminal session that ran the inbox skill.
   * "managed": a background session the daemon started (`!new`), which it can
   * stop and resume to run slash commands or change model or mode.
   */
  kind?: "attached" | "managed";
  /** Managed only: the short id `claude attach`, `stop` and `rm` take. */
  bgId?: string;
  model?: string;
  mode?: string;
  /** Managed only: a control command (stop+resume) is running; new tasks wait. */
  busyWith?: string;
  /** What the session is doing, Slack task or not, kept by the plugin's hooks. */
  activity?: Activity;
}

/**
 * Busy from a prompt or a tool call until a turn really ends. `idleAt` lets a late
 * background hook that started before the turn ended be ignored.
 */
export interface Activity {
  busy: boolean;
  since: number; // epoch ms the current stretch of work began
  at: number; // epoch ms of the latest signal
  idleAt?: number;
  needsYou?: boolean; // a permission prompt or dialog is open in the terminal
}

/** A busy signal older than this is treated as idle (a session killed without its hooks). */
export const ACTIVITY_STALE_MS = 20 * 60_000;

/** What a session is doing outside any Slack task: working, waiting on you, or nothing. */
export function terminalState(l: Listener, now = Date.now()): "working" | "needs-you" | undefined {
  const a = l.activity;
  if (!a?.busy || now - a.at > ACTIVITY_STALE_MS) return undefined;
  return a.needsYou ? "needs-you" : "working";
}

export interface CurrentTask {
  text: string;
  /** What the user last wrote for this task (never a shell result or an answer): what Retry sends. */
  request?: string;
  channel: string;
  ts: string;
  threadTs: string;
  link?: string;
  since: number; // epoch ms
  note?: string; // set by `cc-on-slack progress`
  /** Waiting on the user (a question or `done waiting`): the Stop hook lets the turn end. */
  waiting?: boolean;
  /** Tool calls so far and the latest few, kept by the PostToolUse hook. */
  steps?: number;
  recent?: string[];
  /** The live progress message in the thread, edited in place. */
  progressTs?: string;
  progressAt?: number;
  /** Set once the Stop hook has asked for a final report. */
  reportAsked?: boolean;
  /** The session's todo list while it works on this task, from its todo tools. */
  checklist?: ChecklistItem[];
}

export interface ChecklistItem {
  /** The todo tool's own id (TaskCreate); none for TodoWrite, which replaces the whole list. */
  id?: string;
  text: string;
  /** Present tense, shown while the item is in progress ("Running the tests"). */
  active?: string;
  status: "pending" | "in_progress" | "completed";
}

export type Outcome = "done" | "failed" | "waiting";

export interface LastTask {
  text: string;
  outcome: Outcome;
  at: number; // epoch ms
  link?: string;
}

export const LIVE_MS = 5 * 60_000;
export const THREAD_TTL_MS = 2 * 60 * 60_000;
const MAX_THREADS = 20;

function file(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, "");
  return join(paths.listeners, `${safe}.json`);
}

export function loadListener(sessionId: string): Listener | undefined {
  return readJson<Listener>(file(sessionId));
}

export function saveListener(l: Listener): void {
  writeJson(file(l.sessionId), l);
}

/** Re-read, change and save, so concurrent writers (watcher, CLI) lose as little as possible. */
export function updateListener(sessionId: string, change: (l: Listener) => Listener): Listener | undefined {
  const l = loadListener(sessionId);
  if (!l) return undefined;
  const next = change(l);
  saveListener(next);
  return next;
}

/** Move a listener to a new session id (a model or mode change starts a copy of the session). */
export function moveListener(from: string, to: Listener): void {
  saveListener(to);
  if (to.sessionId !== from) removeListener(from);
}

export function removeListener(sessionId: string): boolean {
  try {
    unlinkSync(file(sessionId));
    return true;
  } catch {
    return false;
  }
}

export function allListeners(): Listener[] {
  let names: string[] = [];
  try {
    names = readdirSync(paths.listeners).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  return names
    .map((n) => readJson<Listener>(join(paths.listeners, n)))
    .filter((l): l is Listener => !!l && typeof l.handle === "string");
}

/**
 * Live: its watcher process runs, or it was seen in the last five minutes. A
 * session started from Slack always counts: the daemon wakes it when needed.
 */
export function isLive(l: Listener, now = Date.now()): boolean {
  return l.kind === "managed" || pidAlive(l.watcherPid) || now - l.lastSeen < LIVE_MS;
}

export function touchThread(l: Listener, threadTs: string, now = Date.now()): Listener {
  const kept = Object.entries(l.threads)
    .filter(([, t]) => now - t < THREAD_TTL_MS)
    .concat([[threadTs, now]])
    .sort((a, b) => a[1] - b[1])
    .slice(-MAX_THREADS);
  return { ...l, threads: Object.fromEntries(kept) };
}
