<p align="center">
  <img src="assets/icon.png" width="96" alt="CC on Slack icon">
</p>

<h1 align="center">CC on Slack</h1>

<p align="center">
  <strong>Run and drive your Claude Code sessions from Slack.</strong><br>
  Start sessions, send tasks, approve tool calls, answer questions, run commands: all from your phone.
</p>

<p align="center">
  <a href="https://github.com/nexiouscaliver/CC-on-Slack/actions/workflows/ci.yml"><img src="https://github.com/nexiouscaliver/CC-on-Slack/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
  <img src="https://img.shields.io/badge/runtime-Bun-black" alt="Bun">
  <img src="https://img.shields.io/badge/dependencies-0-brightgreen" alt="No runtime dependencies">
</p>

---

You start a long task in Claude Code, step away, and want to check on it, nudge it, or give it the next job from your phone. CC on Slack turns a Slack DM with your own bot into a remote prompt for the sessions running on your computer:

```
you, in Slack:     api: run the migration tests and tell me what failed
bot:               👀
session "api":     👀 On it.
session "api":     ✅ 2 of 41 failed, both in billing_webhooks. Cause: …
you, in thread:    fix the first one
session "api":     ✅ Fixed in src/billing/webhooks.py, tests green.
```

## Features

- **Wakes only the right session.** Run several sessions at once; a message goes to exactly one of them, chosen by name *before* any model sees it. The others never hear about it.
- **Zero cost while idle.** Slack pushes messages over Socket Mode. Nothing polls Slack and no session spends tokens waiting.
- **Names you don't have to type out.** A session is named after its title (or a name you choose). Any unique beginning of the name works: `api:` for `api-migration-tests`. With one session listening you can skip the name.
- **Threads are conversations.** Reply in a thread and it goes back to the session that answered there. A new message with no name goes to the session you talked to last in that channel, and the bot says which.
- **Start sessions from Slack.** `!new fix the flaky test dir=api model=sonnet` starts a real Claude Code session on your computer, in a folder you allowed. Change its model or folder, `/compact` it, check its context or stop it, all from the thread. Plugins and skills work as usual, so `/regenloop:regenloop-run …` works from Slack too.
- **Approve from your phone.** Permission prompts arrive as cards with the exact command or change and **Allow / Always allow / Deny** buttons.
- **Secrets the model never sees.** `!secret set API_KEY` opens a private form; sessions write `$API_KEY` in a command and the value is injected only into that command and masked in its output.
- **Shell commands without a model.** `$ git push` runs on your computer after you confirm it, and the output comes back in the thread.
- **Everywhere in Slack.** `@CC on Slack api: …` in a channel, **Send to a session** on any message's ⋯ menu, and an App Home tab with every session and its controls.
- **Clickable questions.** A session can ask you to choose, like Claude Code's own questions: radio buttons or checkboxes, recommended options pre-selected, one **Submit**.
- **Updates you can count on.** Plugin hooks keep a live progress message in the thread, with the session's todo list as a checklist, announce permission prompts, and make sure every task ends with a report, whatever the model decides.
- **Act on the result.** A finished task ends in a card with **Continue**, **Retry** and **Show diff** buttons.
- **Files both ways.** Attach a log or a screenshot and the session gets it on disk; sessions send files back to the thread.
- **Locked to you.** The first person to DM the bot gets a pairing code that only someone at your terminal can confirm. After that, everyone else is ignored.
- **Works on free and paid Slack.** You create your own small Slack app from the bundled manifest, so nothing goes through a third-party server and Slack's limits on unlisted apps don't apply.
- **No dependencies.** TypeScript on [Bun](https://bun.sh), using only Slack's Web API and Socket Mode.

## How it works

```
Slack DM with your bot ──(Socket Mode push)──► cc-on-slack daemon  (one per computer)
                                                  │  checks access, picks ONE session
                                                  ▼
                                   ~/.cc-on-slack/events.jsonl  (tagged with a session id)
                                                  │
   session "api":    watcher (plugin monitor) ── prints only api's lines ─► wakes "api" only
   session "docs":   watcher (plugin monitor) ── prints only docs' lines ─► wakes "docs" only
```

Each Claude Code session that runs `/cc-on-slack:inbox` registers a listener. The daemon starts when the first session listens and stops itself 15 minutes after the last one leaves. A session replies with the `cc-on-slack reply` command, so it does not need any other Slack integration.

## Requirements

- [Claude Code](https://code.claude.com) with plugin support
- [Bun](https://bun.sh) 1.1 or newer
- A Slack workspace where you can create an app (free plans allow 10 apps; some company workspaces need an admin to approve installs)
- macOS or Linux

## Install

In Claude Code:

```
/plugin marketplace add nexiouscaliver/CC-on-Slack
/plugin install cc-on-slack@cc-on-slack
```

Or from a terminal:

```bash
claude plugin marketplace add nexiouscaliver/CC-on-Slack
claude plugin install cc-on-slack@cc-on-slack
```

## Set up (once, about five minutes)

Run `/cc-on-slack:setup` in a session and it walks you through these steps, or do them by hand:

1. **Create the Slack app.** At <https://api.slack.com/apps>, choose **Create New App → From a manifest**, pick your workspace and paste [`slack-app-manifest.yaml`](slack-app-manifest.yaml). Then **Install to Workspace**.
2. **Copy two tokens.**
   - *Bot token*: **OAuth & Permissions → Bot User OAuth Token** (`xoxb-…`).
   - *App-level token*: **Basic Information → App-Level Tokens → Generate Token and Scopes**, scope `connections:write` (`xapp-…`).
3. **Store them** in a terminal (not in the chat). `cc-on-slack` is on the PATH inside Claude Code; outside it, use the full path that `command -v cc-on-slack` prints there:
   ```bash
   cc-on-slack set-token bot   # paste, Enter, Ctrl-D
   cc-on-slack set-token app
   ```
   They go to the macOS Keychain or Linux libsecret (a mode-600 file where neither exists). Environment variables `CC_ON_SLACK_BOT_TOKEN` and `CC_ON_SLACK_APP_TOKEN` work too.
4. **Pair your account.** Run `/cc-on-slack:inbox` in a session, open the **CC on Slack** app in Slack (sidebar → *Apps*), send it any message, and confirm the code it replies with: `/cc-on-slack:access pair <CODE>`.
5. **Check:** `cc-on-slack doctor` should list no fixes.

## Use

**In Claude Code**

| Command | Does |
|---|---|
| `/cc-on-slack:inbox` | Listen in this session, named after the session title |
| `/cc-on-slack:inbox my-name` | Listen under a name you choose |
| `/cc-on-slack:inbox stop` · `status` | Stop listening · show who listens |

**In Slack: the `/cc` command** (Slack gives each command name to one app per workspace; if someone else in yours runs CC on Slack too, pick another name with `cc-on-slack manifest --json --command /mycc`) (works in any channel; only you see the answer, and nothing wakes)

| Command | Does |
|---|---|
| `/cc` or `/cc sessions` | Who is listening, what each one is working on and for how long, and its last result |
| `/cc send <name> <task>` | Send a task from any channel. It is posted in your DM with the bot, and the answer comes in that thread. |
| `/cc stop <name>` | Ask a session to stop listening |
| `/cc forget <name>` | Remove a closed session from the list |
| `/cc status` | Daemon, access and session counts |
| `/cc whoami` | Your Slack id and whether you are paired |
| `/cc help` | Every command, one line each |

**In your DM with the bot**

| You send | Goes to |
|---|---|
| `my-name: <task>` | That session. Any unique beginning of the name works: `api:` for `api-tests`. |
| `<task>` | With one session listening, that one; with several, the one you talked to in the last 30 minutes, otherwise the bot asks which |
| a reply in a thread | The session that answered in that thread |
| `sessions`, `status`, `help` | Answered by the bot; no session wakes |
| `my-name: stop` | That session stops listening |

A session can also write to you first. Ask it in the terminal (for example "send me updates in Slack") and it starts a thread in your DM with the bot; what you answer there goes back to it.

The session reacts 👀 when the message arrives and ✅, ❌ or ⏸ when it is done, failed, or waiting on you.

**Sessions started from Slack, and other `!` commands** (in your DM with the bot or one of its threads; `!help` lists them all. In a channel, `@CC on Slack` carries tasks only, so nobody else sees command output)

| You send | Does |
|---|---|
| `!new <task> [dir=… model=… mode=… name=…]` | Start a new session in an allowed folder, with the task; its thread is the conversation |
| `!status` · `!context [full]` | What the session is doing · how full its context is |
| `!compact [instructions]` · `!clear` | Compact or clear its conversation |
| `!model <name>` · `!mode <mode>` · `!cd <folder>` | Switch model or permission mode, or move to another folder |
| `!stop` · `!end` | Stop the current turn · end the session |
| `/<command>` | Run a slash command in the session: built-in ones such as `/compact` and `/review`, and any command of an installed plugin |
| `$ <command>` or `!sh <command>` | Run a shell command on the computer as you, after a **Run / Cancel** card; `!kill` stops it |
| `!env` · `!env set NAME=value` | Plain variables for new sessions and `$` commands |
| `!secret` · `!secret set NAME` | Secrets, entered in a private form; use them as `$NAME` |
| `!dirs` · `!sessions` | Allowed folders · who is listening |

Before the first `!new`, allow a folder on the computer: `cc-on-slack dirs root ~/work` (add short names with `cc-on-slack dirs add api ~/work/api`).

### What you see in a task's thread

| When | What appears | Who makes sure |
|---|---|---|
| The session starts working | 🔵 a progress message: time, steps, the latest actions, the session's own note. It is edited in place, at most every 20 seconds. | `PostToolUse` hook |
| It needs a decision | A question with radio buttons or checkboxes; your choice goes straight back to the session | the `inbox` skill (`cc-on-slack ask`) |
| It hits a permission prompt | 🔐 a card with the exact command or change: **Allow**, **Always allow** (this session only) or **Deny** | `PermissionRequest` hook |
| It asks you something itself | Its question as clickable choices | `PreToolUse` hook on `AskUserQuestion` |
| It finishes | Its report, ✅ or ❌ on your message, and the progress message turns into ✅ *Done* | `Stop` hook: a turn cannot end with the task open; if the model still sends no report, the hook posts its last message |
| The session closes mid-task | 📴 *closed before finishing* | `SessionEnd` hook |

## Security

Anyone who can send tasks through the bot can make your computer run Claude Code with your permissions. CC on Slack is built around that:

- Only paired Slack accounts are accepted; pairing needs a code confirmed at your terminal and closes after the first pairing. Installing the app makes it visible to the workspace, but anyone else who DMs it is ignored and `/cc` tells them they are not paired.
- The bot can only read messages sent to it. It cannot read your other DMs or channels.
- Tokens live in the OS keychain, never in the repo or the chat.
- Messages are treated as if you typed them in the terminal, so Claude Code's permission mode still applies. Pick the mode that matches what you want to allow from your phone.
- Sessions from Slack start only inside folders you allowed on the computer. From Slack, only safe built-in slash commands and commands of plugins you installed run; `bypassPermissions` and `dontAsk` need `cc-on-slack config allow-unsafe-modes on` on the computer.
- Approval cards escape everything they show, attach anything too long to show in full (or offer only **Deny**), and *Always allow* only adds a rule for the current session.
- Secret values stay in the OS secret store. A command that uses one runs through a one-time grant made for that exact command, and asks you first unless you trusted the secret on the computer (`cc-on-slack secret trust NAME`). A session could still misuse a secret it is allowed to use, so trust only what you would type yourself.
- `$` commands run as you without a model, after a confirmation card.

See [SECURITY.md](SECURITY.md) for the threat model and how to report a vulnerability.

## Limits

- A session receives messages only while it is open.
- Sessions started from Slack run in the background; open one in a terminal with `claude attach <id>` (shown by `!status`).
- Attachments you send are passed by name only for now.

## Roadmap

Files both ways, a live checklist and result buttons, scheduled tasks, and the road to a stable 1.0. See [ROADMAP.md](ROADMAP.md).

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md); `bun install && bun run check` runs the typecheck and the tests.

## License

[MIT](LICENSE) © Shahil Kadia

---

<sub>CC on Slack is an independent open-source project. It is not affiliated with, endorsed by, or sponsored by Anthropic or Slack Technologies. Claude Code is a product of Anthropic; Slack is a trademark of Slack Technologies, LLC.</sub>
