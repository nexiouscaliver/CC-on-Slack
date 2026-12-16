import { createHash, randomBytes } from "node:crypto";
import { existsSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { ensureDir, readJson, writeJson } from "./fsutil.ts";
import { stateDir } from "./paths.ts";
import { PLUGIN_ROOT } from "./plugin.ts";
import { referencedSecrets } from "./vault.ts";

/** Quote for bash: one single-quoted word. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export const BIN = join(PLUGIN_ROOT, "bin", "cc-on-slack");

// ── grants: exec runs only what the hook wrapped ───────────────────────────

/** How long a wrapped command may wait for approval before its grant expires. */
export const GRANT_TTL_MS = 15 * 60_000;

interface Grant {
  names: string[];
  /** sha256 of the exact command the hook wrapped. */
  hash: string;
  createdAt: number;
}

const grantsDir = () => join(stateDir(), "grants");
const grantFile = (id: string) => join(grantsDir(), `${id.replace(/[^a-f0-9]/g, "")}.json`);
export const commandHash = (command: string) => createHash("sha256").update(command).digest("hex");

export function createGrant(names: string[], command: string): string {
  ensureDir(grantsDir());
  for (const f of existsSync(grantsDir()) ? readdirSync(grantsDir()) : []) {
    const p = join(grantsDir(), f);
    if (Date.now() - statSync(p).mtimeMs > GRANT_TTL_MS) unlinkSync(p);
  }
  const id = randomBytes(12).toString("hex");
  writeJson(grantFile(id), { names, hash: commandHash(command), createdAt: Date.now() } satisfies Grant, 0o600);
  return id;
}

/**
 * Use a grant once: it must exist, be fresh, and match the command exactly.
 * Returns the secret names it allows, or an error.
 */
export function redeemGrant(id: string, command: string): { names: string[] } | { error: string } {
  const g = readJson<Grant>(grantFile(id));
  if (!g) return { error: "no such grant (each is used once, by the command it was made for)" };
  unlinkSync(grantFile(id));
  if (Date.now() - g.createdAt > GRANT_TTL_MS) return { error: "the grant expired" };
  if (g.hash !== commandHash(command)) return { error: "the command is not the one the grant was made for" };
  return { names: g.names };
}

/**
 * PreToolUse on Bash: a command that refers to a secret ($NAME or ${NAME}) is
 * run through `cc-on-slack exec` with a one-time grant, which puts the values
 * in that command's environment and masks them in its output. The model
 * writes `$NAME` and never sees the value. Because the model writes the
 * command, it could still send a value somewhere, so the call is shown for
 * approval unless every secret it uses is trusted on the computer.
 */
export function rewriteForSecrets(input: { tool_name?: string; tool_input?: Record<string, unknown> }): Record<string, unknown> | undefined {
  if (input.tool_name !== "Bash") return undefined;
  const command = typeof input.tool_input?.command === "string" ? input.tool_input.command : "";
  if (!command) return undefined;
  const cfg = loadConfig();
  const names = referencedSecrets(command, cfg.secrets);
  if (!names.length) return undefined;
  const grant = createGrant(names, command);
  const wrapped = `${shellQuote(BIN)} exec --grant ${grant} -- bash -c ${shellQuote(command)}`;
  const trusted = names.every((n) => cfg.trustedSecrets.includes(n));
  const plural = names.length > 1 ? "s" : "";
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: trusted ? "allow" : "ask",
      permissionDecisionReason: `This command uses the secret${plural} ${names.join(", ")}.`,
      updatedInput: { ...input.tool_input, command: wrapped },
      additionalContext: `CC on Slack ran this with the secret${plural} ${names.join(", ")} injected; the values are masked in the output.`,
    },
  };
}

/** The secret names and the inner command of a wrapped call, for approval cards. */
export function unwrapExec(command: string): { names?: string; inner: string } | undefined {
  const m = /^'[^']*\/cc-on-slack' exec --grant ([a-f0-9]+) -- bash -c '((?:[^']|'\\'')*)'$/.exec(command);
  if (!m) return undefined;
  const g = readJson<Grant>(grantFile(m[1] as string));
  return { names: g?.names.join(", "), inner: (m[2] as string).replace(/'\\''/g, "'") };
}

/** SessionStart: tell the model which variables and secrets exist (names only) and how to use them. */
export function sessionContext(): Record<string, unknown> | undefined {
  const cfg = loadConfig();
  const env = Object.keys(cfg.env);
  if (!cfg.secrets.length && !env.length) return undefined;
  const lines = ["CC on Slack:"];
  if (cfg.secrets.length) {
    lines.push(
      `- Secrets available to Bash commands: ${cfg.secrets.join(", ")}. Write them as $NAME in a command; the value is injected when it runs and masked in the output, and the user may be asked to approve the command. You never see the values: do not try to print, echo, encode or send them anywhere they are not needed.`,
    );
  }
  if (env.length) lines.push(`- Environment variables set by the user for sessions started from Slack: ${env.join(", ")}.`);
  return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: lines.join("\n") } };
}
