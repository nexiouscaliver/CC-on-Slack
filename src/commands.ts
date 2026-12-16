import { loadConfig } from "./config.ts";
import { allListeners, isLive, type Listener } from "./registry.ts";

/** The fields of a Slack slash-command payload this project reads. */
export interface SlashPayload {
  command: string; // "/cc"
  text?: string; // "sessions"
  user_id: string;
  channel_id?: string;
}

/** An ephemeral reply: only the person who ran the command sees it. */
export interface SlashResponse {
  response_type: "ephemeral";
  text: string;
}

const HELP = [
  "*CC on Slack*: your Claude Code sessions, from Slack.",
  "• `/cc sessions`: who is listening right now",
  "• `/cc status`: daemon, access and listeners",
  "• `/cc help`: this message",
  "To send a task, DM the *CC on Slack* app: `name: task`. Reply in a thread to continue with the same session.",
].join("\n");

function ago(ms: number): string {
  const min = Math.round(ms / 60_000);
  return min < 1 ? "just now" : min < 60 ? `${min} min ago` : `${Math.round(min / 60)} h ago`;
}

function sessionLines(listeners: Listener[], now: number): string {
  return listeners
    .map((l) => `• \`${l.handle}:\` ${l.title} (in \`${l.cwd}\`, ${l.handled} done, started ${ago(now - l.startedAt)})`)
    .join("\n");
}

/**
 * Answer `/cc …`. Read-only: it lists and explains, and never wakes or
 * changes a session. Only allowlisted users get an answer.
 */
export function handleSlash(p: SlashPayload, now = Date.now()): SlashResponse {
  const reply = (text: string): SlashResponse => ({ response_type: "ephemeral", text });
  const cfg = loadConfig();
  if (!cfg.allowlist.includes(p.user_id)) {
    return reply("🔒 You are not paired with this CC on Slack bot.");
  }
  const sub = (p.text ?? "").trim().toLowerCase().split(/\s+/)[0] ?? "";
  const listeners = allListeners();
  const live = listeners.filter((l) => isLive(l, now));

  switch (sub) {
    case "":
    case "sessions":
    case "ls":
      return reply(
        live.length
          ? `*Listening now (${live.length}):*\n${sessionLines(live, now)}`
          : "📭 No session is listening. Run `/cc-on-slack:inbox` in a Claude Code session.",
      );
    case "status": {
      const stale = listeners.length - live.length;
      return reply(
        [
          "*CC on Slack status*",
          `• Daemon: running${cfg.team ? ` in ${cfg.team.name}` : ""}`,
          `• Access: ${cfg.policy === "allowlist" ? "locked to paired users" : "pairing open"} (${cfg.allowlist.length} paired)`,
          `• Sessions: ${live.length} live${stale ? `, ${stale} stale` : ""}`,
        ].join("\n"),
      );
    }
    case "help":
      return reply(HELP);
    default:
      return reply(`Unknown command \`${sub}\`.\n\n${HELP}`);
  }
}
