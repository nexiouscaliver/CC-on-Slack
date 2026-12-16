import { decidedBlocks, loadApproval, saveApproval, verdictText, type Decision } from "./approve.ts";
import { answeredBlocks, answersText, loadAsk, readAnswers, saveAsk } from "./ask.ts";
import { loadConfig } from "./config.ts";
import { decidedShellBlocks, loadRun, runShell, saveRun, type ShellPort } from "./shell.ts";
import { setSecret, validName } from "./vault.ts";
import { pidAlive } from "./fsutil.ts";
import { updateListener } from "./registry.ts";
import { appendEvent } from "./spool.ts";

/** What the interaction handler needs from Slack; a fake in tests. */
export interface InteractPort {
  update(channel: string, ts: string, text: string, blocks?: unknown[]): Promise<void>;
  /** A private note to the person who clicked (through the payload's response_url). */
  respond(responseUrl: string, text: string): Promise<void>;
}

export interface BlockActionsPayload {
  type?: string;
  user?: { id: string };
  response_url?: string;
  trigger_id?: string;
  view?: { callback_id?: string; private_metadata?: string; state?: { values?: Record<string, Record<string, { value?: string }>> } };
  actions?: Array<{ action_id: string; block_id?: string; value?: string; action_ts?: string; selected_option?: { value: string } }>;
  callback_id?: string;
  state?: { values?: Record<string, Record<string, never>> };
}

/** Slack's response_url accepts a JSON message without a token. */
export async function respondViaUrl(responseUrl: string, text: string): Promise<void> {
  await fetch(responseUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ response_type: "ephemeral", replace_original: false, text }),
  });
}

/**
 * Handle a click. Changing a radio button or checkbox needs nothing (Slack keeps
 * the selection); `Submit answers` reads every selection from `state.values`,
 * replaces the question with the answers, and delivers them to the session that
 * asked: straight to a waiting `cc-on-slack ask --wait`, else through the watcher.
 */
/** Buttons and forms beyond questions and approvals: secrets and shell commands. */
export interface ExtraActions {
  /** Return true when the click was handled. */
  onAction(action: { action_id: string; value?: string; selected_option?: { value: string } }, p: BlockActionsPayload): Promise<boolean>;
  onViewSubmission(p: BlockActionsPayload): Promise<void>;
  /** A message shortcut (the ⋯ menu on a message). */
  onShortcut?(p: Record<string, unknown>): Promise<void>;
}

export function createInteractionHandler(port: InteractPort, log: (line: string) => void, extra?: ExtraActions) {
  return async (raw: Record<string, unknown>): Promise<void> => {
    const p = raw as BlockActionsPayload;
    if (p.type === "view_submission" && p.user && extra) {
      if (!loadConfig().allowlist.includes(p.user.id)) return log(`form ignored: ${p.user.id} is not on the allowlist`);
      return extra.onViewSubmission(p);
    }
    if ((p.type === "message_action" || p.type === "shortcut") && extra?.onShortcut) return extra.onShortcut(raw);
    if (p.type !== "block_actions" || !p.user || !p.actions?.length) return;
    if (extra && loadConfig().allowlist.includes(p.user.id)) {
      for (const a of p.actions) if (await extra.onAction(a, p)) return;
    }
    const respond = (text: string) =>
      p.response_url ? port.respond(p.response_url, text).catch((err) => log(`respond: ${(err as Error).message}`)) : Promise.resolve();
    const perm = p.actions.find((a) => a.action_id.startsWith("perm_"));
    const action = p.actions.find((a) => a.action_id === "submit");
    if (!perm && !action) return; // a selection change; nothing to do until Submit

    if (!loadConfig().allowlist.includes(p.user.id)) {
      log(`click ignored: ${p.user.id} is not on the allowlist`);
      await respond("🔒 You are not paired with this CC on Slack bot.");
      return;
    }

    if (perm) {
      const decision = ({ perm_allow: "allow", perm_always: "always", perm_deny: "deny" } as Record<string, Decision>)[perm.action_id];
      const a = loadApproval(perm.value ?? "");
      if (!decision || !a) return respond("This request has expired.");
      if (a.status !== "open") return respond("This request is already answered.");
      if ((decision === "allow" && a.canAllow === false) || (decision === "always" && !a.canAlways)) {
        return respond("That choice was not offered for this request.");
      }
      saveApproval({ ...a, status: "decided", decision, by: p.user.id, at: Date.now() });
      const verdict = verdictText(decision, p.user.id);
      await port.update(a.channel, a.messageTs, verdict, decidedBlocks(a, verdict)).catch((err) => log(`update approval: ${(err as Error).message}`));
      log(`approval ${a.id} for ${a.handle}: ${decision}`);
      return;
    }
    if (!action) return;
    const askId = action.value ?? "";
    const state = loadAsk(askId);
    if (!state) {
      await respond("This question has expired.");
      return;
    }
    if (state.status === "answered") {
      await respond("This question is already answered.");
      return;
    }
    const read = readAnswers(state.spec, p.state?.values);
    if ("missing" in read) {
      await respond(`Pick an answer for question ${read.missing} first.`);
      return;
    }

    const answered = { ...state, status: "answered" as const, answers: read.answers, answeredBy: p.user.id, answeredAt: Date.now() };
    saveAsk(answered);
    const text = answersText(read.answers);
    await port
      .update(state.channel, state.messageTs, `✅ Answered: ${text}`, answeredBlocks(state, read.answers, p.user.id))
      .catch((err) => log(`update question: ${(err as Error).message}`));

    if (state.waiterPid && pidAlive(state.waiterPid)) {
      log(`ask ${askId} answered; handed to the waiting process`);
    } else {
      appendEvent({
        to: state.sessionId,
        handle: state.handle,
        channel: state.channel,
        ts: action.action_ts ?? `${Date.now() / 1000}`,
        threadTs: state.threadTs,
        text: `Answers to your question${read.answers.length > 1 ? "s" : ""}:\n${text}`,
        askId,
        answers: read.answers,
      });
      log(`ask ${askId} answered -> ${state.handle}`);
    }
    // The session is no longer waiting on the user.
    updateListener(state.sessionId, (l) => (l.current ? { ...l, current: { ...l.current, waiting: false, note: "answers received" } } : l));
  };
}

/** What the extra actions need from Slack. */
export interface ExtraPort extends ShellPort {
  openView(triggerId: string, view: unknown): Promise<void>;
}

/**
 * Secret entry and shell-command confirmation. A secret's value arrives in a
 * modal's submission over Socket Mode: it never appears in a message, and the
 * bot only confirms the name.
 */
export function createExtraActions(port: ExtraPort, log: (line: string) => void): ExtraActions {
  return {
    async onAction(action, p) {
      if (action.action_id === "secret_open" && p.trigger_id) {
        let meta: { name?: string; channel?: string; threadTs?: string } = {};
        try {
          meta = JSON.parse(action.value ?? "{}");
        } catch {
          return true;
        }
        if (!meta.name || !validName(meta.name)) return true;
        await port.openView(p.trigger_id, {
          type: "modal",
          callback_id: "secret_set",
          private_metadata: JSON.stringify(meta),
          title: { type: "plain_text", text: "Set a secret" },
          submit: { type: "plain_text", text: "Save" },
          close: { type: "plain_text", text: "Cancel" },
          blocks: [
            {
              type: "input",
              block_id: "v",
              label: { type: "plain_text", text: meta.name },
              element: { type: "plain_text_input", action_id: "value", placeholder: { type: "plain_text", text: "Paste the value" } },
              hint: { type: "plain_text", text: `Saved in the computer's secret store. Sessions can use it as $${meta.name} but never see it.` },
            },
          ],
        });
        return true;
      }
      if (action.action_id === "sh_run" || action.action_id === "sh_cancel") {
        const r = loadRun(action.value ?? "");
        if (!r || r.status !== "asked") return true;
        if (action.action_id === "sh_cancel") {
          saveRun({ ...r, status: "cancelled" });
          if (r.messageTs) await port.update(r.channel, r.messageTs, "Cancelled", decidedShellBlocks(r, `Cancelled by <@${p.user?.id}>`)).catch(() => {});
          return true;
        }
        saveRun({ ...r, status: "running" });
        if (r.messageTs) await port.update(r.channel, r.messageTs, "Running", decidedShellBlocks(r, `▶️ Started by <@${p.user?.id}>`)).catch(() => {});
        void runShell(r, port, log).catch((err) => log(`shell ${r.id}: ${(err as Error).message}`));
        return true;
      }
      return false;
    },

    async onViewSubmission(p) {
      if (p.view?.callback_id !== "secret_set") return;
      let meta: { name?: string; channel?: string; threadTs?: string } = {};
      try {
        meta = JSON.parse(p.view.private_metadata ?? "{}");
      } catch {
        return;
      }
      const value = p.view.state?.values?.v?.value?.value ?? "";
      if (!meta.name || !validName(meta.name) || !value) return;
      const where = setSecret(meta.name, value);
      log(`secret ${meta.name} set (${where})`);
      if (meta.channel) {
        await port
          .postMarkdown(meta.channel, `🔑 \`${meta.name}\` saved in the ${where === "keychain" ? "computer's secret store" : "secrets file (mode 600)"}. Use it as \`$${meta.name}\`.`, meta.threadTs)
          .catch(() => {});
      }
    },
  };
}
