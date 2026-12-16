import { fileURLToPath } from "node:url";
import type { ClaudeCli } from "./claude.ts";

/** This copy of the plugin: the folder above src/. */
export const PLUGIN_ROOT = fileURLToPath(new URL("..", import.meta.url)).replace(/\/$/, "");

/**
 * Sessions started from Slack need the plugin (its watcher, hooks and skills).
 * When it is installed for the user they get it anyway; otherwise they load it
 * from this folder with `--plugin-dir`. Never both, or every hook would run twice.
 */
export async function pluginDirFor(claude: ClaudeCli): Promise<string | undefined> {
  return (await claude.pluginEnabled("cc-on-slack").catch(() => false)) ? undefined : PLUGIN_ROOT;
}
