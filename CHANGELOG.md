# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [0.6.0] - 2026-12-25

### Added

- **A session can write to you first.** `cc-on-slack notify` starts a new thread in your DM with the bot, and your replies there go back to that session. Before, a session could only answer in a thread you had started, so one that was asked in the terminal for updates in Slack had no way to send them. It only reaches paired users.

### Fixed

- The bot could stop receiving messages without noticing: a connection to Slack that died silently (nothing told the daemon it had closed) was never replaced until a restart, while replies still worked. The daemon now pings Slack every 30 seconds and opens a new connection after 90 seconds of silence.
- A Slack API call with no answer now fails after 30 seconds instead of waiting forever.
- `cc-on-slack doctor` reports the connection the daemon really receives on (`connection`), not only whether a new one can be opened.

## [0.5.2] - 2026-12-17

### Fixed

- A listening session that is busy with work typed in its terminal showed as **Idle** in App Home, `/cc sessions` and `!status`, because only Slack tasks counted. A new `UserPromptSubmit` hook and the tool hook now mark it **Working in the terminal** until its turn ends, and **Needs you in the terminal** while a permission prompt is open. A busy signal with nothing new for 20 minutes counts as idle.

## [0.5.1] - 2026-12-17

### Security

- **Show diff** no longer runs a clean or smudge filter from the repository's `.gitattributes` and config: git reads attributes from an empty tree for it. It needs git 2.40 or later; an older git makes Show diff fail rather than run anything.

## [0.5.0] - 2026-12-17

### Added

- **A live checklist.** The progress message shows the session's todo list (from its todo and task tools) and updates as soon as an item changes.
- **A task card.** When a task is done or failed, its progress message becomes a card with **Continue** (a form for a follow-up), **Retry** (what you last wrote for the task, again) and, in your DM only, **Show diff** (`git status` and `git diff HEAD` from the session's folder, with the repo's git hooks and diff helpers turned off). Continue and Retry go to the same session, in the same thread.
- **Sticky routing.** With several sessions listening, a message with no name goes to the session you talked to last in the same channel, for 30 minutes, and the bot says which one got it; after that it asks which, as before.
- **Files you attach reach the session.** The daemon downloads them (up to 10 files of 25 MB each per message) and tells the session where they are; they are removed after a week. Sessions send files back with `cc-on-slack upload`.

### Fixed

- Text from Slack is decoded before anything reads it, so `$ a && b > out.txt` runs as typed (Slack sends `&`, `<` and `>` as `&amp;`, `&lt;`, `&gt;`) and a pasted link is the bare address.
- Shell results reach a session with readable markers, unique to each run; the old `<<<OUTPUT` arrived as `&lt;&lt;&lt;OUTPUT`.

### Security

- Text the bot echoes (a quoted task) and checklist items the session writes cannot ping a channel or show a disguised link.
- Attachments are only downloaded from Slack's own addresses, with the bot token never sent elsewhere, and a download stops at the size limit as it reads.

### Upgrading

The app needs one new scope, `files:read`, for attachments. Run `cc-on-slack manifest --json`, paste it into your app's **App Manifest** (JSON tab), save, and reinstall the app. Everything else works without it.

## [0.4.4] - 2026-12-17

### Security

- Shell output and the command line are masked for every stored secret, not only the ones the command uses, in Slack and in what a session receives.
- A shell result sent to a session marks the output as data from the command, which the session must not take instructions from.

## [0.4.3] - 2026-12-17

### Added

- A `$` command sent in a session's thread, or after its name (`api: $ git push`), is tied to that session: when it finishes, the session gets the command, exit code and masked output, and follows up (for example, checks the CI a push started). A session started from Slack is woken for it.

## [0.4.2] - 2026-12-17

### Fixed

- A command copied from a Slack message keeps its code formatting (`` `$ git push` `` or a code block); it now runs as a command instead of reaching a session as text.

## [0.4.1] - 2026-12-17

### Fixed

- `api: $ npm test` and `api: !compact` run as commands in that session (the `$` command in its folder) instead of reaching it as a task, and `$pwd` without a space is a shell command.

### Changed

- One clearer help for `help`, `!help` and `/cc help`, with an example on every line and everything added in 0.4.

## [0.4.0] - 2026-12-16

### Added

- **Sessions started from Slack.** `!new <task>` starts a Claude Code background session (`claude --bg`) in an allowed folder, with `dir=`, `model=`, `mode=` and `name=` options anywhere in the message. Its thread is the conversation. `!status`, `!context`, `!compact`, `!clear`, `!model`, `!mode`, `!cd`, `!stop`, `!end`, and `/<command>` for built-in and plugin slash commands control it. Plugins and skills work as in the terminal.
- **Approvals in Slack.** A `PermissionRequest` hook posts the exact command or change with **Allow / Always allow / Deny**; a `PreToolUse` hook turns the model's own `AskUserQuestion` into clickable choices.
- **Environment variables and secrets.** `!env set NAME=value`; `!secret set NAME` opens a private form that stores the value in the OS secret store. Sessions use `$NAME`; the value is injected into that command only and masked in its output.
- **Shell commands from Slack.** `$ <command>` or `!sh <command>` runs on the computer as you after a **Run / Cancel** card; output comes back masked; `!kill` stops it.
- **`@CC on Slack` in channels**, the **Send to a session** message shortcut, and an **App Home** tab with every session, its state and its controls.
- CLI: `dirs`, `config`, `env`, `secret`, `exec`.
- The App Home tab shows each session as a short card with its state, current task and a **Send a task** button.
- `cc-on-slack manifest --command /name` gives the slash command a name of your own. Slack gives a command name to the most recently installed app in a workspace, so two people running CC on Slack in one workspace need different names; a command that reaches someone else's bot now says so.

### Security

- Folders, unsafe permission modes and extra slash commands can only be allowed on the computer. Commands that change permissions, settings, MCP servers or plugins, or write files the user names, are refused from Slack.
- Approval cards escape what they show and never hide part of what is approved. *Always allow* is limited to the session.
- A secret reaches a command only through a one-time grant the hook makes for that exact command, and asks for approval unless the secret is trusted on the computer.
- Skills pre-allow only the subcommands they use.
- In a channel, a mention carries tasks only: commands, shell commands and status answers stay in the DM.

### Changed

- The manifest adds `app_mentions:read`, the `app_mention` and `app_home_opened` events, the Home tab and the message shortcut. Existing apps: update the manifest once and reinstall.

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
