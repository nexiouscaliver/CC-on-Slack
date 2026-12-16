import { randomBytes } from "node:crypto";
import { readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { readJson, writeJson } from "./fsutil.ts";
import { paths } from "./paths.ts";

/**
 * Clickable questions, shaped like Claude Code's own AskUserQuestion:
 * each question has 2–10 options; one may be a single choice (radio buttons)
 * or several (checkboxes); options marked `recommended` are pre-selected.
 */
export interface AskOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface AskQuestion {
  question: string;
  header?: string; // short chip, e.g. "Release"
  multiSelect?: boolean;
  options: AskOption[];
}

export interface AskSpec {
  title?: string;
  questions: AskQuestion[];
}

export interface Answer {
  question: string;
  multiSelect: boolean;
  selected: string[]; // option labels, in option order
}

export interface AskState {
  askId: string;
  sessionId: string;
  handle: string;
  channel: string;
  threadTs: string;
  messageTs: string;
  spec: AskSpec;
  createdAt: number;
  status: "open" | "answered";
  answers?: Answer[];
  answeredBy?: string;
  answeredAt?: number;
  /** A `cc-on-slack ask --wait` process waiting for the answer; if alive, it receives it directly. */
  waiterPid?: number | null;
}

export const LIMITS = { questions: 5, options: 10, label: 60, description: 75, question: 300 };

/** Check a spec from a model; returns a readable error or null. */
export function validateSpec(raw: unknown): { spec: AskSpec } | { error: string } {
  const s = raw as Partial<AskSpec> | null;
  if (!s || typeof s !== "object" || !Array.isArray(s.questions)) return { error: 'expected {"questions": [...]}' };
  if (s.questions.length < 1 || s.questions.length > LIMITS.questions) {
    return { error: `ask 1 to ${LIMITS.questions} questions` };
  }
  for (const [i, q] of s.questions.entries()) {
    const n = i + 1;
    if (!q || typeof q.question !== "string" || !q.question.trim()) return { error: `question ${n} has no text` };
    if (!Array.isArray(q.options) || q.options.length < 2 || q.options.length > LIMITS.options) {
      return { error: `question ${n} needs 2 to ${LIMITS.options} options` };
    }
    for (const [j, o] of q.options.entries()) {
      if (!o || typeof o.label !== "string" || !o.label.trim()) return { error: `question ${n}, option ${j + 1} has no label` };
    }
    const labels = q.options.map((o) => o.label.trim().toLowerCase());
    if (new Set(labels).size !== labels.length) return { error: `question ${n} repeats an option label` };
    const recommended = q.options.filter((o) => o.recommended).length;
    if (!q.multiSelect && recommended > 1) return { error: `question ${n} is single-choice but recommends ${recommended} options` };
  }
  return { spec: s as AskSpec };
}

// ── Block Kit ────────────────────────────────────────────────────────────────

const LETTERS = "ABCDEFGHIJ";

function clip(text: string, max: number): string {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function option(o: AskOption, j: number) {
  const label = `${LETTERS[j]}. ${clip(o.label, LIMITS.label)}${o.recommended ? " ⭐" : ""}`;
  return {
    text: { type: "plain_text", text: label, emoji: true },
    value: String(j),
    ...(o.description || o.recommended
      ? {
          description: {
            type: "mrkdwn",
            text: clip(`${o.recommended ? "_Recommended._ " : ""}${o.description ?? ""}`, LIMITS.description),
          },
        }
      : {}),
  };
}

type Block = Record<string, unknown>;

/** The question message: each question with radio buttons or checkboxes, then one Submit button. */
export function questionBlocks(askId: string, spec: AskSpec, handle: string): Block[] {
  const blocks: Block[] = [
    {
      type: "section",
      text: { type: "mrkdwn", text: `⏸ *${clip(spec.title ?? `\`${handle}\` has ${spec.questions.length > 1 ? "questions" : "a question"} for you`, 150)}*` },
    },
  ];
  spec.questions.forEach((q, i) => {
    const opts = q.options.map(option);
    const rec = q.options.map((o, j) => (o.recommended ? opts[j] : undefined)).filter(Boolean);
    blocks.push({ type: "divider" });
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: `*${i + 1}. ${q.header ? `[${clip(q.header, 20)}] ` : ""}${clip(q.question, LIMITS.question)}*\n_${q.multiSelect ? "Pick any" : "Pick one"}_`,
      },
    });
    blocks.push({
      type: "actions",
      block_id: `q${i}`,
      elements: [
        q.multiSelect
          ? { type: "checkboxes", action_id: "pick", options: opts, ...(rec.length ? { initial_options: rec } : {}) }
          : { type: "radio_buttons", action_id: "pick", options: opts, ...(rec[0] ? { initial_option: rec[0] } : {}) },
      ],
    });
  });
  blocks.push({ type: "divider" });
  blocks.push({
    type: "actions",
    block_id: "submit",
    elements: [{ type: "button", action_id: "submit", value: askId, style: "primary", text: { type: "plain_text", text: "Submit answers" } }],
  });
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: "⭐ = recommended, pre-selected for you. You can also reply in the thread." }] });
  return blocks;
}

/** What replaces the question message once it is answered: the choices, no controls. */
export function answeredBlocks(state: AskState, answers: Answer[], user: string): Block[] {
  const lines = answers.map((a, i) => {
    const q = state.spec.questions[i];
    const picked = a.selected.length
      ? a.selected
          .map((label) => {
            const j = q?.options.findIndex((o) => o.label === label) ?? -1;
            return `${j >= 0 ? `${LETTERS[j]}. ` : ""}${label}`;
          })
          .join(", ")
      : "_nothing selected_";
    return `*${i + 1}. ${clip(a.question, 150)}*\n→ ${picked}`;
  });
  return [
    { type: "section", text: { type: "mrkdwn", text: `✅ *Answered* · ${clip(state.spec.title ?? `questions from \`${state.handle}\``, 120)}` } },
    { type: "section", text: { type: "mrkdwn", text: lines.join("\n\n") } },
    { type: "context", elements: [{ type: "mrkdwn", text: `Answered by <@${user}>. Sent to \`${state.handle}\`.` }] },
  ];
}

/** A plain-text version for notifications and the session. */
export function answersText(answers: Answer[]): string {
  return answers.map((a, i) => `${i + 1}. ${a.question}\n   → ${a.selected.length ? a.selected.join(", ") : "(nothing selected)"}`).join("\n");
}

export function questionsFallback(spec: AskSpec, handle: string): string {
  return `⏸ ${handle} asks: ${spec.questions.map((q) => q.question).join(" / ")}`;
}

// ── reading a submission ─────────────────────────────────────────────────────

type StateValues = Record<string, Record<string, { selected_option?: { value: string } | null; selected_options?: Array<{ value: string }> }>>;

/** Turn Slack's `state.values` into answers, or say which single-choice question is unanswered. */
export function readAnswers(spec: AskSpec, values: StateValues | undefined): { answers: Answer[] } | { missing: number } {
  const answers: Answer[] = [];
  for (const [i, q] of spec.questions.entries()) {
    const v = values?.[`q${i}`]?.pick;
    const picked = q.multiSelect
      ? (v?.selected_options ?? []).map((o) => Number(o.value))
      : v?.selected_option
        ? [Number(v.selected_option.value)]
        : [];
    if (!q.multiSelect && picked.length !== 1) return { missing: i + 1 };
    const selected = q.options.filter((_, j) => picked.includes(j)).map((o) => o.label);
    answers.push({ question: q.question, multiSelect: !!q.multiSelect, selected });
  }
  return { answers };
}

// ── state files ──────────────────────────────────────────────────────────────

export function newAskId(): string {
  return randomBytes(6).toString("hex");
}

function file(askId: string): string {
  return join(paths.asks, `${askId.replace(/[^a-f0-9]/g, "")}.json`);
}

export function loadAsk(askId: string): AskState | undefined {
  return readJson<AskState>(file(askId));
}

export function saveAsk(state: AskState): void {
  writeJson(file(state.askId), state);
}

/** Drop answered or abandoned questions older than a week. */
export function pruneAsks(now = Date.now()): void {
  let names: string[] = [];
  try {
    names = readdirSync(paths.asks);
  } catch {
    return;
  }
  for (const n of names) {
    const s = readJson<AskState>(join(paths.asks, n));
    if (!s || now - s.createdAt > 7 * 24 * 60 * 60_000) {
      try {
        unlinkSync(join(paths.asks, n));
      } catch {
        // gone already
      }
    }
  }
}
