import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { paths } from "../src/paths.ts";
import { splitMarkdown, messageLink } from "../src/slack.ts";
import { appendEvent, readFrom, type SpoolEvent } from "../src/spool.ts";
import { tempHome } from "./helpers.ts";

const ev = (ts: string, to = "s1"): SpoolEvent => ({ to, handle: "h", channel: "D1", ts, threadTs: ts, text: `msg ${ts}` });

describe("spool", () => {
  let home: ReturnType<typeof tempHome>;
  beforeEach(() => (home = tempHome()));
  afterEach(() => home.cleanup());

  test("reads only what was appended after the offset", () => {
    appendEvent(ev("1.0"));
    const first = readFrom(0);
    expect(first.events.map((e) => e.ts)).toEqual(["1.0"]);
    appendEvent(ev("2.0"));
    const second = readFrom(first.offset);
    expect(second.events.map((e) => e.ts)).toEqual(["2.0"]);
  });

  test("leaves a half-written line for the next read", () => {
    appendEvent(ev("1.0"));
    appendFileSync(paths.spool, '{"to":"s1","ts":"2.0"');
    const r = readFrom(0);
    expect(r.events.map((e) => e.ts)).toEqual(["1.0"]);
    appendFileSync(paths.spool, ',"handle":"h","channel":"D1","threadTs":"2.0","text":"x"}\n');
    expect(readFrom(r.offset).events.map((e) => e.ts)).toEqual(["2.0"]);
  });

  test("restarts from the top when the file shrank", () => {
    writeFileSync(paths.spool, `${JSON.stringify(ev("9.0"))}\n`);
    expect(readFrom(10_000).events.map((e) => e.ts)).toEqual(["9.0"]);
  });
});

describe("slack helpers", () => {
  test("short markdown is one part", () => expect(splitMarkdown("hello")).toEqual(["hello"]));
  test("long markdown splits on paragraph breaks under the limit", () => {
    const para = "x".repeat(600);
    const parts = splitMarkdown(Array(30).fill(para).join("\n\n"), 2000);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(2000);
    expect(parts.join("\n\n").replace(/\s/g, "")).toBe("x".repeat(600 * 30));
  });
  test("message links", () => {
    expect(messageLink("https://acme.slack.com/", "D1", "1700000000.123456")).toBe(
      "https://acme.slack.com/archives/D1/p1700000000123456",
    );
    expect(messageLink(undefined, "D1", "1.2")).toBeUndefined();
  });
});
