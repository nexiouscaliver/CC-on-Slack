# Roadmap

Ideas move from here into issues when someone picks them up. Comments and votes on issues decide the order.

## Done in v0.3

Clickable questions; live progress messages; "needs you" pings; guaranteed final reports (see the [CHANGELOG](CHANGELOG.md)).

## Done in v0.4

Sessions started and controlled from Slack, approvals and questions as cards, environment variables and hidden secrets, shell commands, `@mention`, the message shortcut and App Home.

## Done in v0.5

Files both ways, a live checklist from the session's todo list, the task card (Continue, Retry, Show diff) and sticky routing.

## Under consideration: Slack's agent messaging

Slack's status indicator ("is working…", a title and a stop button per thread) now belongs to its agent messaging experience (`features.agent_view`), which changes how the bot's DM looks for everyone who uses it. It would replace part of the progress message. Feedback welcome in an issue before it is built.

## v0.6: scheduled and shared

- Scheduled tasks from Slack (`!every 1h check the deploy`).
- Channel mode: a session bound to a channel, answering everyone you allow there.

## Later

- Windows support (Credential Manager for tokens).
- Several workspaces at once.
