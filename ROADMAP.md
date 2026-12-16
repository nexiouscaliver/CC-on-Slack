# Roadmap

Ideas move from here into issues when someone picks them up. Comments and votes on issues decide the order.

## Done in v0.3

Clickable questions; live progress messages; "needs you" pings; guaranteed final reports (see the [CHANGELOG](CHANGELOG.md)).

## Done in v0.4

Sessions started and controlled from Slack, approvals and questions as cards, environment variables and hidden secrets, shell commands, `@mention`, the message shortcut and App Home.

## v0.5: work with results

- Files both ways: attachments you send are downloaded for the session; results come back as files.
- A live checklist in the progress message, built from the session's todo list, and buttons on the final report (Open diff, Retry, Continue).
- Slack's assistant status indicator while a session works.
- Sticky routing: a message with no name goes to the session you talked to last.

## v0.6: scheduled and shared

- Scheduled tasks from Slack (`!every 1h check the deploy`).
- Channel mode: a session bound to a channel, answering everyone you allow there.

## Later

- Windows support (Credential Manager for tokens).
- Several workspaces at once.
