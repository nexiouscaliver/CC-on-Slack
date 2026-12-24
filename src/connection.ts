import { readJson, writeJson } from "./fsutil.ts";
import { paths } from "./paths.ts";
import { DEAD_MS } from "./socket.ts";

/** When the daemon last heard anything from Slack on its live connection. */
export interface ConnectionState {
  pid: number;
  lastHeard: number;
}

export function recordConnection(pid: number, now = Date.now()): void {
  writeJson(paths.daemonState, { pid, lastHeard: now });
}

export function readConnection(): ConnectionState | undefined {
  return readJson<ConnectionState>(paths.daemonState);
}

/**
 * The state of the connection the daemon receives messages on. Being able to open a
 * new connection says nothing about this one, so `doctor` reports both.
 */
export function connectionReport(pid: number, now = Date.now()): { ok: boolean; text: string } {
  const state = readConnection();
  if (!state || state.pid !== pid) return { ok: false, text: "unknown (the daemon has not reported a connection)" };
  const age = Math.max(0, Math.round((now - state.lastHeard) / 1000));
  // Twice the limit: the daemon needs a moment to notice and reconnect by itself.
  const ok = now - state.lastHeard < 2 * DEAD_MS;
  return { ok, text: `${ok ? "live" : "silent"} (last heard from Slack ${age}s ago)` };
}
