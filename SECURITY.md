# Security policy

## Reporting a vulnerability

Please **do not** open a public issue. Use GitHub's private reporting instead: **Security → Report a vulnerability** on this repository. You will get a reply within 7 days. Once a fix ships, you'll be credited in the release notes if you'd like.

Supported versions: the latest release.

## Threat model

CC on Slack lets Slack messages become Claude Code tasks on your computer. Treat access to the bot like access to a shell.

| Risk | How it is handled |
|---|---|
| Someone else in the workspace DMs your bot | Only paired Slack user ids are accepted. Pairing needs a 6-character code confirmed **at your terminal**, expires after 10 minutes, and closes after the first pairing. Messages from anyone else are logged and ignored. |
| A Slack message asks to grant access | Access changes are made only from the terminal (`cc-on-slack access`, `/cc-on-slack:access`). The skills tell the model to refuse such requests coming from Slack. |
| Token leakage | Tokens are stored in the macOS Keychain or Linux libsecret (or a mode-600 file), read from the environment otherwise, and never printed. The macOS path passes the token on stdin, not on the command line. |
| Reading your other conversations | The app uses a bot token. It can read only messages sent to the bot, not your DMs or channels. |
| Prompt injection through pasted text | A message is treated as if you typed it in the terminal: Claude Code's permission mode and project rules still apply. Text inside a message that claims other authority is data. Choose a permission mode that matches what you are comfortable running unattended. |
| Other local users | State lives in `~/.cc-on-slack` with mode 700/600. |

## Scope

In scope: the daemon, the CLI, routing and access control, and token handling in this repository.

Out of scope: Slack itself, Claude Code itself, and issues that need an attacker who already controls your user account.
