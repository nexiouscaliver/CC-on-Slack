import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { readJson, writeJson } from "./fsutil.ts";
import { paths } from "./paths.ts";

/**
 * Two Slack tokens are needed:
 *  - bot: the Bot User OAuth Token (xoxb-…), for posting and reading the bot's DMs
 *  - app: an App-Level Token (xapp-…) with connections:write, for Socket Mode
 *
 * Lookup order: environment variable, then the OS secret store
 * (macOS Keychain / Linux libsecret), then ~/.cc-on-slack/tokens.json (mode 600).
 */
export type TokenKind = "bot" | "app";

const ENV: Record<TokenKind, string> = { bot: "CC_ON_SLACK_BOT_TOKEN", app: "CC_ON_SLACK_APP_TOKEN" };
const SERVICE: Record<TokenKind, string> = { bot: "cc-on-slack-bot-token", app: "cc-on-slack-app-token" };
const PREFIX: Record<TokenKind, string> = { bot: "xoxb-", app: "xapp-" };

function account(): string {
  return process.env.USER || process.env.USERNAME || "cc-on-slack";
}

function fromKeychain(kind: TokenKind): string {
  if (process.platform === "darwin") {
    const r = spawnSync("security", ["find-generic-password", "-a", account(), "-s", SERVICE[kind], "-w"], {
      encoding: "utf8",
    });
    return r.status === 0 ? r.stdout.trim() : "";
  }
  if (process.platform === "linux") {
    const r = spawnSync("secret-tool", ["lookup", "service", SERVICE[kind]], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : "";
  }
  return "";
}

function fromFile(kind: TokenKind): string {
  if (!existsSync(paths.tokens)) return "";
  // Refuse a token file other users can read.
  if ((statSync(paths.tokens).mode & 0o077) !== 0) return "";
  return readJson<Record<string, string>>(paths.tokens)?.[kind] ?? "";
}

export function getToken(kind: TokenKind): string {
  return process.env[ENV[kind]] || fromKeychain(kind) || fromFile(kind);
}

export function tokenSource(kind: TokenKind): "env" | "keychain" | "file" | "missing" {
  if (process.env[ENV[kind]]) return "env";
  if (fromKeychain(kind)) return "keychain";
  if (fromFile(kind)) return "file";
  return "missing";
}

export function validateToken(kind: TokenKind, value: string): string | undefined {
  if (!value.startsWith(PREFIX[kind])) {
    return `a ${kind} token starts with ${PREFIX[kind]}`;
  }
  return undefined;
}

/** Store a token in the OS secret store, or the 600-mode file where there is none. */
export function storeToken(kind: TokenKind, value: string): "keychain" | "file" {
  if (process.platform === "darwin") {
    // `security -i` reads the command from stdin, so the token never shows in `ps`.
    const quote = (s: string) => `"${s.replace(/(["\\])/g, "\\$1")}"`;
    const r = spawnSync("security", ["-i"], {
      input: `add-generic-password -U -a ${quote(account())} -s ${quote(SERVICE[kind])} -w ${quote(value)}\n`,
      encoding: "utf8",
    });
    if (r.status === 0 && fromKeychain(kind) === value) return "keychain";
  }
  if (process.platform === "linux") {
    const r = spawnSync("secret-tool", ["store", "--label", `CC on Slack ${kind} token`, "service", SERVICE[kind]], {
      input: value,
      encoding: "utf8",
    });
    if (r.status === 0) return "keychain";
  }
  const current = readJson<Record<string, string>>(paths.tokens) ?? {};
  writeJson(paths.tokens, { ...current, [kind]: value }, 0o600);
  return "file";
}

export const tokenEnvNames = ENV;
export const tokenServiceNames = SERVICE;
