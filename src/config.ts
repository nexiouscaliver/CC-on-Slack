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
  /** Per Slack user and channel (`U…:C…`): the session their last delivered message went to, for sticky routing. */
  lastTalked?: Record<string, { sessionId: string; at: number }>;
  /** Folders a session started from Slack may run in (and below). Default: the home folder. */
  roots: string[];
  /** Short names for folders: `dir=api` means dirs.api. */
  dirs: Record<string, string>;
  /** Folder for `!new` without `dir=`. Default: the first root. */
  defaultDir?: string;
  defaultModel?: string;
  defaultMode?: string;
  /** Plain environment variables for sessions started from Slack and for `$` commands. */
  env: Record<string, string>;
  /** Names of secrets; the values live in the OS secret store, never in this file. */
  secrets: string[];
  /** Load the plugin from here in sessions started from Slack, when it is not installed. */
  pluginDir?: string;
  /** Allow `mode=bypassPermissions` / `dontAsk` from Slack. Off unless set on the computer. */
  allowUnsafeModes?: boolean;
  /** Extra slash commands Slack may run, besides the safe built-ins and plugin commands. */
  slashAllow: string[];
  /** Secrets a model-written command may use without asking each time; set on the computer only. */
  trustedSecrets: string[];
  /** Ask before running a `$` command from Slack. On unless turned off on the computer. */
  shellConfirm: boolean;
}

export const DEFAULT_CONFIG: Config = {
  policy: "pairing",
  allowlist: [],
  pending: [],
  roots: [],
  dirs: {},
  env: {},
  secrets: [],
  slashAllow: [],
  shellConfirm: true,
  trustedSecrets: [],
};

const isRecord = (v: unknown): v is Record<string, string> =>
  !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");

export function loadConfig(): Config {
  const raw = readJson<Partial<Config>>(paths.config) ?? {};
  return {
    policy: raw.policy === "allowlist" ? "allowlist" : "pairing",
    allowlist: Array.isArray(raw.allowlist) ? raw.allowlist : [],
    pending: Array.isArray(raw.pending) ? raw.pending : [],
    team: raw.team,
    botUserId: raw.botUserId,
    dmChannels: raw.dmChannels && typeof raw.dmChannels === "object" ? raw.dmChannels : {},
    lastTalked: isObject(raw.lastTalked)
      ? (Object.fromEntries(
          Object.entries(raw.lastTalked).filter(([, v]) => isObject(v) && typeof v.sessionId === "string" && typeof v.at === "number"),
        ) as Config["lastTalked"])
      : {},
    roots: isStrings(raw.roots) ? raw.roots : [],
    dirs: isRecord(raw.dirs) ? raw.dirs : {},
    defaultDir: typeof raw.defaultDir === "string" ? raw.defaultDir : undefined,
    defaultModel: typeof raw.defaultModel === "string" ? raw.defaultModel : undefined,
    defaultMode: typeof raw.defaultMode === "string" ? raw.defaultMode : undefined,
    env: isRecord(raw.env) ? raw.env : {},
    secrets: isStrings(raw.secrets) ? raw.secrets : [],
    pluginDir: typeof raw.pluginDir === "string" ? raw.pluginDir : undefined,
    allowUnsafeModes: raw.allowUnsafeModes === true,
    slashAllow: isStrings(raw.slashAllow) ? raw.slashAllow : [],
    shellConfirm: raw.shellConfirm !== false,
    trustedSecrets: isStrings(raw.trustedSecrets) ? raw.trustedSecrets : [],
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
