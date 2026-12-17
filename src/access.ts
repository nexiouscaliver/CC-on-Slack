import { randomInt } from "node:crypto";
import type { Config } from "./config.ts";

/** The subset of a Slack `message` event this project reads. */
export interface SlackMessageEvent {
  type: string;
  channel: string;
  channel_type?: string;
  user?: string;
  text?: string;
  ts: string;
  thread_ts?: string;
  subtype?: string;
  bot_id?: string;
  app_id?: string;
  files?: Array<{ id: string; name?: string; url_private_download?: string; url_private?: string; mimetype?: string; size?: number }>;
}

/**
 * True for a message a person typed to the bot in its DM. Edits, deletions,
 * joins and every bot post (including our own replies) are dropped.
 * `file_share` is kept: it is a normal message with an attachment.
 */
export function isPersonDm(ev: SlackMessageEvent, botUserId?: string): boolean {
  if (ev.type !== "message" || ev.channel_type !== "im") return false;
  if (ev.subtype && ev.subtype !== "file_share") return false;
  if (ev.bot_id || !ev.user) return false;
  return ev.user !== botUserId;
}

export type AccessDecision = "allowed" | "offer-pairing" | "ignore";

export function decideAccess(userId: string, cfg: Config): AccessDecision {
  if (cfg.allowlist.includes(userId)) return "allowed";
  return cfg.policy === "pairing" ? "offer-pairing" : "ignore";
}

const PAIR_TTL_MS = 10 * 60_000;
const MAX_PENDING = 3;
// No 0/O, 1/I/L: codes get read off a phone and typed into a terminal.
const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function newCode(length = 6): string {
  let code = "";
  for (let i = 0; i < length; i++) code += ALPHABET[randomInt(ALPHABET.length)];
  return code;
}

/** Give `userId` a pairing code, reusing a live one. Returns the new config and the code. */
export function issuePairing(
  cfg: Config,
  userId: string,
  channel: string,
  now = Date.now(),
  code = newCode(),
): { cfg: Config; code: string; reused: boolean } {
  const live = cfg.pending.filter((p) => p.expiresAt > now);
  const existing = live.find((p) => p.userId === userId);
  if (existing) return { cfg: { ...cfg, pending: live }, code: existing.code, reused: true };
  const pending = [...live, { code, userId, channel, expiresAt: now + PAIR_TTL_MS }].slice(-MAX_PENDING);
  return { cfg: { ...cfg, pending }, code, reused: false };
}

/** Confirm a code typed at the terminal. Adds the sender and closes pairing. */
export function confirmPairing(
  cfg: Config,
  code: string,
  now = Date.now(),
): { ok: true; cfg: Config; userId: string; channel: string } | { ok: false; reason: string } {
  if (cfg.policy !== "pairing") {
    return { ok: false, reason: "pairing is closed; run `cc-on-slack access pairing on` first" };
  }
  const wanted = code.trim().toUpperCase();
  const match = cfg.pending.find((p) => p.code === wanted);
  if (!match) return { ok: false, reason: "no such code" };
  if (match.expiresAt <= now) return { ok: false, reason: "code expired; DM the bot again for a new one" };
  return {
    ok: true,
    userId: match.userId,
    channel: match.channel,
    cfg: {
      ...cfg,
      policy: "allowlist",
      allowlist: [...new Set([...cfg.allowlist, match.userId])],
      // Closing pairing voids every other outstanding code, so none can be confirmed later.
      pending: [],
      dmChannels: { ...cfg.dmChannels, [match.userId]: match.channel },
    },
  };
}
