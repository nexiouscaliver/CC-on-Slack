# Roadmap

Ideas move from here into issues when someone picks them up. Comments and votes on issues decide the order.

## v0.3: control from your phone

- **Approve tool calls from Slack.** A `PermissionRequest` hook posts the pending call with Allow / Deny / Always allow buttons and returns your choice; the terminal prompt stays as the fallback.
- **"Done" and "needs you" pings.** `Stop` and `Notification` hooks post into the task's thread.
- **Sessions from Slack.** `new <project>: <task>` starts a background session in an allowed project folder, and `stop <name>` stops one.
- **Sticky routing.** A message with no name goes to the session you talked to last.

## v0.4: polish

- One live progress message per task, edited in place.
- Files both ways: download attachments for the session; upload results.
- An App Home tab listing sessions and their state, and a `/cc` slash command in any channel.
- An optional channel mode (Claude Code channels) for sessions started with that flag.

## Later

- Windows support (Credential Manager for tokens).
- Several workspaces at once.
