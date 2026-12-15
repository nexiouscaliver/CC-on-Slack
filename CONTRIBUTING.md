# Contributing to CC on Slack

Thanks for helping. Bug reports, ideas, docs fixes and code are all welcome.

## Ground rules

- Be kind. This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).
- Security problems go to [SECURITY.md](SECURITY.md), not to public issues.
- One concern per pull request. If the description says "also", split it.

## Development setup

You need [Bun](https://bun.sh) 1.1 or newer.

```bash
git clone https://github.com/nexiouscaliver/CC-on-Slack.git
cd CC-on-Slack
bun install
bun run check        # typecheck + tests
```

To try your working copy in Claude Code, add the folder as a local marketplace:

```
/plugin marketplace add /path/to/CC-on-Slack
/plugin install cc-on-slack@cc-on-slack
```

Use a separate state folder while you experiment, so you don't disturb a real setup:

```bash
export CC_ON_SLACK_HOME=/tmp/ccs-dev
```

## Project layout

| Path | What |
|---|---|
| `src/router.ts` | Pure routing: which session gets a message |
| `src/access.ts` | Message filter, allowlist and pairing |
| `src/daemon.ts` | Socket Mode daemon and the message handler |
| `src/watch.ts` | Per-session watcher that prints only that session's messages |
| `src/slack.ts`, `src/socket.ts` | Slack Web API and Socket Mode clients (no SDK) |
| `src/cli.ts` | The `cc-on-slack` command |
| `skills/` | Claude Code skills: `inbox`, `setup`, `access` |
| `monitors/monitors.json` | Plugin monitor that runs the watcher |
| `test/` | `bun test` suites, including watcher integration tests |

## Pull requests

1. Fork, branch from `main`, and keep the change focused.
2. Add or update tests for behaviour changes. Routing and access rules must stay covered.
3. Run `bun run check` and, if you touched the plugin files, `claude plugin validate . --strict`.
4. Use a [Conventional Commits](https://www.conventionalcommits.org/) title, in plain language: `fix(router): thread replies keep the owner's prefix`.
5. Describe the problem in a sentence or two, then how you fixed it.
6. Add yourself to [CONTRIBUTORS.md](CONTRIBUTORS.md).

## Design principles

- **No runtime dependencies.** Slack's Web API and Socket Mode are small; keep it that way.
- **Route before waking.** Decisions about who gets a message happen in the daemon, never in a model.
- **Safe by default.** New ways in (commands, file access) must respect the allowlist and the user's permission mode.
