import { homedir } from "node:os";
import { join } from "node:path";

/** Where CC on Slack keeps its state. Override with CC_ON_SLACK_HOME (tests use this). */
export function stateDir(): string {
  return process.env.CC_ON_SLACK_HOME || join(homedir(), ".cc-on-slack");
}

/** Claude Code's own config dir: CLAUDE_CONFIG_DIR, else ~/.claude. */
export function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

export const paths = {
  get listeners() {
    return join(stateDir(), "listeners");
  },
  get spool() {
    return join(stateDir(), "events.jsonl");
  },
  get config() {
    return join(stateDir(), "config.json");
  },
  get tokens() {
    return join(stateDir(), "tokens.json");
  },
  get daemonPid() {
    return join(stateDir(), "daemon.pid");
  },
  get daemonLog() {
    return join(stateDir(), "daemon.log");
  },
  get asks() {
    return join(stateDir(), "asks");
  },
  get daemonState() {
    return join(stateDir(), "daemon.json");
  },
  /** Tasks behind task cards' Retry buttons, by random id. */
  get cards() {
    return join(stateDir(), "cards");
  },
  /** Attachments sent to sessions, one folder per Slack message. */
  get files() {
    return join(stateDir(), "files");
  },
};
