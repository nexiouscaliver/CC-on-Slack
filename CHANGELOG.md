# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [0.2.0] - 2026-12-16

The first public release.

### Added

- Slack bot DM as a prompt channel for Claude Code sessions, over Socket Mode (push, no polling).
- A daemon that routes each message to exactly one listening session before any model sees it: by name, by any unique beginning of a name, by thread, or to the only session listening.
- Per-session watcher that prints only that session's messages; runs as a plugin monitor for the whole session, with a `Monitor` fallback.
- Session names default to the session title (a rename, the background-job name, or the automatic title).
- Pairing with one-time codes confirmed at the terminal, then an allowlist; strangers are ignored.
- `/cc sessions | status | help` slash command: private answers in any channel, for paired users only.
- `help` and `sessions` answered by the bot without waking a session; "which session?" replies for ambiguous messages.
- `cc-on-slack` CLI: `start`, `watch`, `reply`, `react`, `upload`, `stop`, `status`, `doctor`, `pair`, `access`, `set-token`, `manifest`, `daemon`.
- Skills `/cc-on-slack:inbox`, `/cc-on-slack:setup`, `/cc-on-slack:access`.
- Tokens in the macOS Keychain or Linux libsecret, with environment and file fallbacks.
- Slack app manifest for free and paid workspaces.
- Test suite (routing, access, pairing, titles, spool, watcher integration, message handler) and CI on Ubuntu and macOS.

[0.2.0]: https://github.com/nexiouscaliver/CC-on-Slack/releases/tag/v0.2.0
