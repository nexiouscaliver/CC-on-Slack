import { decidedBlocks, loadApproval, saveApproval, verdictText, type Decision } from "./approve.ts";
import { answeredBlocks, answersText, loadAsk, readAnswers, saveAsk } from "./ask.ts";
import { loadConfig } from "./config.ts";
import { pidAlive } from "./fsutil.ts";
import { updateListener } from "./registry.ts";
import { appendEvent } from "./spool.ts";

/** What the interaction handler needs from Slack; a fake in tests. */
export interface InteractPort {
  update(channel: string, ts: string, text: string, blocks?: unknown[]): Promise<void>;
  /** A private note to the person who clicked (through the payload's response_url). */
  respond(responseUrl: string, text: string): Promise<void>;
}

interface BlockActionsPayload {
  type?: string;
  user?: { id: string };
  response_url?: string;
  actions?: Array<{ action_id: string; block_id?: string; value?: string; action_ts?: string }>;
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
export function createInteractionHandler(port: InteractPort, log: (line: string) => void) {
  return async (raw: Record<string, unknown>): Promise<void> => {
    const p = raw as BlockActionsPayload;
    if (p.type !== "block_actions" || !p.user || !p.actions?.length) return;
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
