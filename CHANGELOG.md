# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [0.3.0] - 2026-12-16

### Added

- **Clickable questions.** `cc-on-slack ask` posts 1–5 questions as radio buttons (pick one) or checkboxes (pick any), with option descriptions, recommended options pre-selected and starred, and one **Submit answers** button. The message turns into the chosen answers, which reach the asking session directly (`--wait`) or through its watcher. Only paired users can answer.
- **Updates that do not depend on the model**, as plugin hooks:
  - `PostToolUse`: a live progress message in the task's thread (time, steps, latest actions, progress note), edited at most every 20 seconds. Shell commands are never shown in full.
  - `Stop`: a turn cannot end with a Slack task still open. The hook asks for the report once; if none comes, it posts the session's last message and closes the task.
  - `Notification`: permission prompts and dialogs are announced in the thread.
  - `SessionEnd`: an open task's thread is told the session closed, and the session stops listening.
- `cc-on-slack done` now also turns the progress message into its final state; `done waiting` lets the turn end while the task stays open.

### Changed

- The Slack app manifest turns on interactivity (Socket Mode, so no request URL). Existing apps: update the manifest once.
- The inbox skill no longer posts a separate "On it" message; the progress message replaces it.

## [0.2.0] - 2026-12-16

The first public release.

### Added

- Slack bot DM as a prompt channel for Claude Code sessions, over Socket Mode (push, no polling).
- A daemon that routes each message to exactly one listening session before any model sees it: by name, by any unique beginning of a name, by thread, or to the only session listening.
- Per-session watcher that prints only that session's messages; runs as a plugin monitor for the whole session, with a `Monitor` fallback.
- Session names default to the session title (a rename, the background-job name, or the automatic title).
- Pairing with one-time codes confirmed at the terminal, then an allowlist; strangers are ignored.
- `/cc` slash command, private to you and usable in any channel: `sessions` (what each session is working on, for how long, and its last result), `send <name> <task>` (dispatch from any channel; the answer comes in your DM), `stop`, `forget`, `status`, `whoami`, `help`.
- Session task state: the current task with a progress note (`cc-on-slack progress`) and the last outcome (`cc-on-slack done [done|failed|waiting]`).
- `cc-on-slack manifest --json` for Slack's JSON manifest editor.
- `help` and `sessions` answered by the bot without waking a session; "which session?" replies for ambiguous messages.
- `cc-on-slack` CLI: `start`, `watch`, `reply`, `react`, `upload`, `stop`, `status`, `doctor`, `pair`, `access`, `set-token`, `manifest`, `daemon`.
- Skills `/cc-on-slack:inbox`, `/cc-on-slack:setup`, `/cc-on-slack:access`.
- Tokens in the macOS Keychain or Linux libsecret, with environment and file fallbacks.
- Slack app manifest for free and paid workspaces.
- Test suite (routing, access, pairing, titles, spool, watcher integration, message handler) and CI on Ubuntu and macOS.

[0.3.0]: https://github.com/nexiouscaliver/CC-on-Slack/releases/tag/v0.3.0
[0.2.0]: https://github.com/nexiouscaliver/CC-on-Slack/releases/tag/v0.2.0
