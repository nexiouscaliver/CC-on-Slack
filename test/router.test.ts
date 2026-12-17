import { describe, expect, test } from "bun:test";
import { route, STICKY_MS } from "../src/router.ts";
import { THREAD_TTL_MS } from "../src/registry.ts";
import { listener } from "./helpers.ts";

const load = listener("kleem-load-test");
const review = listener("kleem-mr-review");
const cleo = listener("cleo");

function to(r: ReturnType<typeof route>): string {
  return r.kind === "deliver" ? `${r.to.handle}|${r.body}` : r.kind;
}

describe("route", () => {
  test("a unique prefix delivers to that session and strips the address", () => {
    expect(to(route("kleem-load: rerun the soak", undefined, [load, review]))).toBe("kleem-load-test|rerun the soak");
    expect(to(route("kleem-m: review !42", undefined, [load, review]))).toBe("kleem-mr-review|review !42");
  });

  test("a prefix shared by several sessions is ambiguous", () => {
    const r = route("kleem: which one?", undefined, [load, review, cleo]);
    expect(r.kind).toBe("ambiguous");
    if (r.kind === "ambiguous") expect(r.candidates.map((c) => c.handle).sort()).toEqual(["kleem-load-test", "kleem-mr-review"]);
  });

  test("an exact handle beats a longer handle with the same prefix", () => {
    const short = listener("api");
    const long = listener("api-gateway");
    expect(to(route("api: ping", undefined, [short, long]))).toBe("api|ping");
  });

  test("@name works like name", () => {
    expect(to(route("@cleo: status", undefined, [cleo, load]))).toBe("cleo|status");
  });

  test("address matching ignores case and spaces", () => {
    expect(to(route("Kleem Load: go", undefined, [load, review]))).toBe("kleem-load-test|go");
  });

  test("an unaddressed message goes to the only live session, unchanged", () => {
    expect(to(route("what branch are you on?", undefined, [cleo]))).toBe("cleo|what branch are you on?");
  });

  test("an unaddressed message with several sessions asks which", () => {
    expect(route("hello", undefined, [cleo, load]).kind).toBe("unaddressed-many");
  });

  test("a word that matches no handle is ordinary text", () => {
    expect(to(route("Note: keep this", undefined, [cleo]))).toBe("cleo|Note: keep this");
    expect(route("Note: keep this", undefined, [cleo, load]).kind).toBe("unaddressed-many");
  });

  test("nobody listening", () => {
    expect(route("hi", undefined, []).kind).toBe("nobody");
  });

  test("a thread reply goes back to the session that answered there", () => {
    const now = Date.now();
    const owner = listener("kleem-mr-review", { threads: { "100.1": now } });
    expect(to(route("and the tests?", "100.1", [load, owner], now))).toBe("kleem-mr-review|and the tests?");
  });

  test("a thread reply strips the owner's own prefix", () => {
    const now = Date.now();
    const owner = listener("kleem-mr-review", { threads: { "100.1": now } });
    expect(to(route("kleem-mr: stop", "100.1", [load, owner], now))).toBe("kleem-mr-review|stop");
  });

  test("no name, several sessions: the one you talked to last, for a while", () => {
    const now = Date.now();
    const last = { sessionId: load.sessionId, at: now - 60_000 };
    const r = route("and now the docs", undefined, [cleo, load], now, last);
    expect(to(r)).toBe("kleem-load-test|and now the docs");
    expect(r.kind === "deliver" && r.sticky).toBe(true);
    expect(route("and now the docs", undefined, [cleo, load], now, { ...last, at: now - STICKY_MS - 1 }).kind).toBe("unaddressed-many");
  });

  test("sticky never overrides a name, an ambiguous name, or a session that stopped", () => {
    const now = Date.now();
    const last = { sessionId: load.sessionId, at: now };
    expect(to(route("cleo: deploy", undefined, [cleo, load], now, last))).toBe("cleo|deploy");
    expect(route("kleem: hi", undefined, [load, review, cleo], now, last).kind).toBe("ambiguous");
    expect(route("hello", undefined, [cleo, review], now, last).kind).toBe("unaddressed-many");
  });

  test("an expired thread falls back to normal routing", () => {
    const now = Date.now();
    const owner = listener("kleem-mr-review", { threads: { "100.1": now - THREAD_TTL_MS - 1 } });
    expect(route("more?", "100.1", [load, owner], now).kind).toBe("unaddressed-many");
  });
});
