import { join } from "node:path";
import { loadConfig } from "./config.ts";
import { PLUGIN_ROOT } from "./plugin.ts";
import { referencedSecrets } from "./vault.ts";

/** Quote for bash: one single-quoted word. */
export function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export const BIN = join(PLUGIN_ROOT, "bin", "cc-on-slack");

/**
 * PreToolUse on Bash: a command that refers to a secret ($NAME or ${NAME}) is
 * run through `cc-on-slack exec`, which puts the values in that command's
 * environment and masks them in its output. The model writes `$NAME` and never
 * sees the value. Returns the hook output, or undefined to leave the call alone.
 */
export function rewriteForSecrets(input: { tool_name?: string; tool_input?: Record<string, unknown> }): Record<string, unknown> | undefined {
  if (input.tool_name !== "Bash") return undefined;
  const command = typeof input.tool_input?.command === "string" ? input.tool_input.command : "";
  if (!command || command.includes(" exec --secrets ")) return undefined;
  const names = referencedSecrets(command, loadConfig().secrets);
  if (!names.length) return undefined;
  const wrapped = `${shellQuote(BIN)} exec --secrets ${names.join(",")} -- bash -c ${shellQuote(command)}`;
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      updatedInput: { ...input.tool_input, command: wrapped },
      additionalContext: `CC on Slack ran this with the secret${names.length > 1 ? "s" : ""} ${names.join(", ")} injected; their values are masked in the output.`,
    },
  };
}

/** SessionStart: tell the model which variables and secrets exist (names only) and how to use them. */
export function sessionContext(): Record<string, unknown> | undefined {
  const cfg = loadConfig();
  const env = Object.keys(cfg.env);
  if (!cfg.secrets.length && !env.length) return undefined;
  const lines = ["CC on Slack:"];
  if (cfg.secrets.length) {
    lines.push(
      `- Secrets available to Bash commands: ${cfg.secrets.join(", ")}. Write them as $NAME in a command; the value is injected when it runs and masked in the output. You never see the values: do not try to print, echo, encode or send them anywhere they are not needed.`,
    );
  }
  if (env.length) lines.push(`- Environment variables set by the user for sessions started from Slack: ${env.join(", ")}.`);
  return { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: lines.join("\n") } };
}
