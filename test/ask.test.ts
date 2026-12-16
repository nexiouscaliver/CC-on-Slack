import { describe, expect, test } from "bun:test";
import { answeredBlocks, questionBlocks, readAnswers, validateSpec, type AskSpec, type AskState } from "../src/ask.ts";

const spec: AskSpec = {
  title: "Two decisions",
  questions: [
    { header: "Release", question: "When?", options: [{ label: "Now", description: "tested", recommended: true }, { label: "Later" }, { label: "Never" }, { label: "Private" }] },
    {
      question: "What next?",
      multiSelect: true,
      options: [{ label: "Approvals", recommended: true }, { label: "Pings", recommended: true }, { label: "Buttons" }, { label: "Spawn" }, { label: "Files" }],
    },
  ],
};

describe("question specs", () => {
  test("a good spec passes", () => {
    expect("spec" in validateSpec(spec)).toBe(true);
  });

  test("bad specs are refused with a reason", () => {
    expect(validateSpec({})).toEqual({ error: 'expected {"questions": [...]}' });
    expect(validateSpec({ questions: [] })).toEqual({ error: "ask 1 to 5 questions" });
    expect(validateSpec({ questions: [{ question: "q", options: [{ label: "only" }] }] })).toEqual({ error: "question 1 needs 2 to 10 options" });
    expect(validateSpec({ questions: [{ question: "q", options: [{ label: "a" }, { label: "A" }] }] })).toEqual({ error: "question 1 repeats an option label" });
    expect(
      validateSpec({ questions: [{ question: "q", options: [{ label: "a", recommended: true }, { label: "b", recommended: true }] }] }),
    ).toEqual({ error: "question 1 is single-choice but recommends 2 options" });
  });
});

describe("question blocks", () => {
  const blocks = questionBlocks("abc123", spec, "api") as Array<Record<string, any>>;
  const actions = blocks.filter((b) => b.type === "actions");

  test("single choice is radio buttons with the recommended option pre-selected", () => {
    const radio = actions.find((b) => b.block_id === "q0")!.elements[0];
    expect(radio.type).toBe("radio_buttons");
    expect(radio.options).toHaveLength(4);
    expect(radio.options[0].text.text).toBe("A. Now ⭐");
    expect(radio.options[0].description.text).toBe("_Recommended._ tested");
    expect(radio.initial_option).toEqual(radio.options[0]);
  });

  test("multi choice is checkboxes with every recommended option pre-checked", () => {
    const boxes = actions.find((b) => b.block_id === "q1")!.elements[0];
    expect(boxes.type).toBe("checkboxes");
    expect(boxes.options).toHaveLength(5);
    expect(boxes.initial_options.map((o: any) => o.value)).toEqual(["0", "1"]);
  });

  test("one Submit button carries the ask id", () => {
    const submit = actions.find((b) => b.block_id === "submit")!.elements[0];
    expect(submit).toMatchObject({ type: "button", action_id: "submit", value: "abc123", style: "primary" });
  });

  test("labels longer than Slack allows are clipped", () => {
    const long = questionBlocks("x", { questions: [{ question: "q", options: [{ label: "x".repeat(200) }, { label: "b" }] }] }, "h") as any[];
    const text: string = long.find((b) => b.block_id === "q0").elements[0].options[0].text.text;
    expect(text.length).toBeLessThanOrEqual(75);
  });
});

describe("reading a submission", () => {
  test("selections become labelled answers", () => {
    const r = readAnswers(spec, {
      q0: { pick: { selected_option: { value: "1" } } },
      q1: { pick: { selected_options: [{ value: "0" }, { value: "4" }] } },
    });
    expect(r).toEqual({
      answers: [
        { question: "When?", multiSelect: false, selected: ["Later"] },
        { question: "What next?", multiSelect: true, selected: ["Approvals", "Files"] },
      ],
    });
  });

  test("an unanswered single-choice question is reported; an empty multi choice is allowed", () => {
    expect(readAnswers(spec, { q1: { pick: { selected_options: [] } } })).toEqual({ missing: 1 });
    const r = readAnswers(spec, { q0: { pick: { selected_option: { value: "0" } } }, q1: { pick: { selected_options: [] } } });
    expect("answers" in r && r.answers[1]!.selected).toEqual([]);
  });

  test("the answered message shows letters and labels", () => {
    const state = { spec, handle: "api" } as AskState;
    const blocks = answeredBlocks(state, [
      { question: "When?", multiSelect: false, selected: ["Now"] },
      { question: "What next?", multiSelect: true, selected: ["Approvals", "Pings"] },
    ], "U1") as any[];
    expect(blocks[1].text.text).toContain("→ A. Now");
    expect(blocks[1].text.text).toContain("→ A. Approvals, B. Pings");
    expect(blocks[2].elements[0].text).toContain("<@U1>");
  });
});
