import { readJson, writeJson } from "./fsutil.ts";
import { paths } from "./paths.ts";

/**
 * Access policy for people who DM the bot.
 * - "pairing": an unknown sender gets a one-time code; it only takes effect
 *   once someone at the terminal runs `cc-on-slack pair <code>`.
 * - "allowlist": unknown senders are ignored (logged, never answered).
 * After the first successful pairing the policy switches to "allowlist".
 */
export type Policy = "pairing" | "allowlist";

export interface PendingPair {
  code: string;
  userId: string;
  channel: string;
  expiresAt: number; // epoch ms
}

export interface Config {
  policy: Policy;
  allowlist: string[]; // Slack user ids
  pending: PendingPair[];
  /** Filled in by `cc-on-slack doctor` / the daemon from auth.test. */
  team?: { id: string; name: string; url: string };
  botUserId?: string;
  /** Each paired user's DM channel with the bot, so `/cc send` can post there. */
  dmChannels?: Record<string, string>;
}

export const DEFAULT_CONFIG: Config = { policy: "pairing", allowlist: [], pending: [] };

export function loadConfig(): Config {
  const raw = readJson<Partial<Config>>(paths.config) ?? {};
  return {
    policy: raw.policy === "allowlist" ? "allowlist" : "pairing",
    allowlist: Array.isArray(raw.allowlist) ? raw.allowlist : [],
    pending: Array.isArray(raw.pending) ? raw.pending : [],
    team: raw.team,
    botUserId: raw.botUserId,
    dmChannels: raw.dmChannels && typeof raw.dmChannels === "object" ? raw.dmChannels : {},
  };
}

export function saveConfig(cfg: Config): void {
  writeJson(paths.config, cfg);
}

/**
 * Read, change and write the config in one synchronous step. Use this, never a
 * config read before an `await`: writing back a stale copy could undo an access
 * change (a revoke) made meanwhile from the terminal.
 */
export function updateConfig(change: (cfg: Config) => Config): Config {
  const next = change(loadConfig());
  saveConfig(next);
  return next;
}
