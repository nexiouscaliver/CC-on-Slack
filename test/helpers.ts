import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Listener } from "../src/registry.ts";

export function listener(handle: string, extra: Partial<Listener> = {}): Listener {
  return {
    sessionId: `sid-${handle}`,
    handle,
    title: handle.replace(/-/g, " "),
    cwd: "/tmp/project",
    startedAt: Date.now(),
    lastSeen: Date.now(),
    watcherPid: null,
    spoolOffset: 0,
    deliveredTs: 0,
    threads: {},
    handled: 0,
    ...extra,
  };
}

/** Point CC_ON_SLACK_HOME at a fresh temp dir; returns a cleanup function. */
export function tempHome(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "ccs-test-"));
  const previous = process.env.CC_ON_SLACK_HOME;
  process.env.CC_ON_SLACK_HOME = dir;
  return {
    dir,
    cleanup: () => {
      if (previous === undefined) delete process.env.CC_ON_SLACK_HOME;
      else process.env.CC_ON_SLACK_HOME = previous;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
