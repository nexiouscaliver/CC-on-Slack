---
name: setup
description: One-time setup for CC on Slack. Guides the user through creating their own Slack app from the bundled manifest, storing the bot token and the app-level token, pairing their Slack account, and checking it all with `cc-on-slack doctor`. Use when the user installs CC on Slack, when `cc-on-slack start` reports a missing token, or when doctor reports a problem.
allowed-tools: Bash(cc-on-slack doctor:*), Bash(cc-on-slack manifest:*), Bash(cc-on-slack status:*), Bash(command -v cc-on-slack)
---

# CC on Slack: setup

Walk the user through these steps one at a time. Run `cc-on-slack doctor` first, then skip any step it already reports as done. **Never ask the user to paste a token into the chat, and never print one.**

## 1. Create the Slack app (about 2 minutes)

1. Run `cc-on-slack manifest` and show the output to the user in a code block.
2. They open https://api.slack.com/apps, choose **Create New App**, then **From a manifest**, pick their workspace, paste the **whole** manifest into the **YAML** tab (or the output of `cc-on-slack manifest --json` into the JSON tab), and choose **Create**. A partial paste fails with errors such as "slash commands require bot scope". This works on free and paid workspaces. A free workspace allows 10 apps, and this uses one. A company workspace may require an admin to approve the install.
3. **Install to Workspace**, then allow. If the workspace needs approval, an admin approves it first.

## 2. Create the two tokens

- **Bot token:** on **OAuth & Permissions**, copy the **Bot User OAuth Token** (`xoxb-…`).
- **App-level token:** on **Basic Information**, under **App-Level Tokens**, choose **Generate Token and Scopes**. Name it `socket`, add the scope `connections:write`, generate it, and copy it (`xapp-…`).

## 3. Store the tokens (the user does this, in their own terminal)

Run `command -v cc-on-slack` to get the full path. Then tell the user to run these in a terminal, outside this chat, pasting each token when prompted and ending the input with Enter then Ctrl-D:

```
<full path>/cc-on-slack set-token bot
<full path>/cc-on-slack set-token app
```

The tokens go to the macOS Keychain or Linux libsecret. Where neither exists, they go to `~/.cc-on-slack/tokens.json` with mode 600. Instead, the user can export `CC_ON_SLACK_BOT_TOKEN` and `CC_ON_SLACK_APP_TOKEN` in the environment that starts Claude Code.

## 4. Pair the user's Slack account

1. Run `/cc-on-slack:inbox` (or `cc-on-slack start`) so the daemon is running.
2. In Slack, the user opens the **CC on Slack** app (under **Apps** in the sidebar) and sends it any message.
3. The bot replies with a 6-character code. The user tells you the code, and you run `cc-on-slack pair <CODE>`. Pairing then closes: other people who DM the bot are ignored. `/cc-on-slack:access` can reopen it to add someone.

## 5. Check

Run `cc-on-slack doctor`. Every item should be ok and `fixes` should be `none`. Then suggest a first message to the bot: `<handle>: what branch are you on?`

## Updating an existing app

When a new version changes the manifest (new scopes or commands), the app must be updated once: **App Manifest** in the app's settings, replace everything with the new manifest (same YAML or JSON tab rule), **Save Changes**, then **Reinstall to Workspace** when Slack asks. The bot token usually stays the same; if it changes, store it again with `cc-on-slack set-token bot`.
