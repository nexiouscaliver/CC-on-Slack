# Roadmap

Ideas move from here into issues when someone picks them up. Comments and votes on issues decide the order.

## Done in v0.3

Clickable questions; live progress messages; "needs you" pings; guaranteed final reports (see the [CHANGELOG](CHANGELOG.md)).

## v0.4: control from your phone

- **Approve tool calls from Slack.** A `PermissionRequest` hook posts the pending call with Allow / Deny buttons and returns your choice; the terminal prompt stays as the fallback.
- **Sessions from Slack.** `/cc new <project> <task>` starts a background session in an allowed project folder.
- **Sticky routing.** A message with no name goes to the session you talked to last.

## v0.5: polish

- Files both ways: download attachments for the session; upload results.
- An App Home tab listing sessions and their state, and a `/cc` slash command in any channel.
- An optional channel mode (Claude Code channels) for sessions started with that flag.

## Later

- Windows support (Credential Manager for tokens).
- Several workspaces at once.
