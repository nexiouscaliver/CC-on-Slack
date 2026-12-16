import { describe, expect, test } from "bun:test";
import { confirmPairing, decideAccess, isPersonDm, issuePairing, newCode, type SlackMessageEvent } from "../src/access.ts";
import { DEFAULT_CONFIG, type Config } from "../src/config.ts";

const base: SlackMessageEvent = { type: "message", channel: "D1", channel_type: "im", user: "U1", text: "hi", ts: "1.1" };

describe("isPersonDm", () => {
  test("accepts a person's DM", () => expect(isPersonDm(base, "UBOT")).toBe(true));
  test("accepts a message with an attachment", () => expect(isPersonDm({ ...base, subtype: "file_share" }, "UBOT")).toBe(true));
  test("drops bot posts, including our own replies", () => {
    expect(isPersonDm({ ...base, bot_id: "B1" }, "UBOT")).toBe(false);
    expect(isPersonDm({ ...base, user: "UBOT" }, "UBOT")).toBe(false);
  });
  test("drops edits, deletions and joins", () => {
    for (const subtype of ["message_changed", "message_deleted", "channel_join"]) {
      expect(isPersonDm({ ...base, subtype }, "UBOT")).toBe(false);
    }
  });
  test("drops channel messages", () => expect(isPersonDm({ ...base, channel_type: "channel" }, "UBOT")).toBe(false));
});

describe("access", () => {
  const cfg = (over: Partial<Config> = {}): Config => ({ ...DEFAULT_CONFIG, ...over });

  test("allowlisted users are allowed whatever the policy", () => {
    expect(decideAccess("U1", cfg({ policy: "allowlist", allowlist: ["U1"] }))).toBe("allowed");
  });
  test("strangers get a pairing offer only while pairing is open", () => {
    expect(decideAccess("U9", cfg({ policy: "pairing" }))).toBe("offer-pairing");
    expect(decideAccess("U9", cfg({ policy: "allowlist" }))).toBe("ignore");
  });

  test("codes avoid look-alike characters", () => {
    for (let i = 0; i < 200; i++) expect(newCode()).toMatch(/^[A-HJKMNP-Z2-9]{6}$/);
  });

  test("a live code is reused for the same person", () => {
    const now = 1_000_000;
    const a = issuePairing(cfg(), "U9", "D9", now, "AAAAAA");
    const b = issuePairing(a.cfg, "U9", "D9", now + 1000, "BBBBBB");
    expect(b.code).toBe("AAAAAA");
    expect(b.reused).toBe(true);
    expect(b.cfg.pending).toHaveLength(1);
  });

  test("at most three codes are pending", () => {
    let c = cfg();
    for (const u of ["U1", "U2", "U3", "U4"]) c = issuePairing(c, u, "D", 0, `CODE${u.slice(1)}X`).cfg;
    expect(c.pending.map((p) => p.userId)).toEqual(["U2", "U3", "U4"]);
  });

  test("confirming a code allowlists the sender and closes pairing", () => {
    const issued = issuePairing(cfg(), "U9", "D9", 0, "K7QX2M");
    const r = confirmPairing(issued.cfg, "k7qx2m", 1000);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.cfg.allowlist).toEqual(["U9"]);
      expect(r.cfg.policy).toBe("allowlist");
      expect(r.cfg.pending).toHaveLength(0);
    }
  });

  test("pairing remembers the user's DM channel with the bot", () => {
    const issued = issuePairing(cfg(), "U1", "D-one", 0, "AAAAAA").cfg;
    const r = confirmPairing(issued, "AAAAAA", 1000);
    expect(r.ok && r.cfg.dmChannels).toEqual({ U1: "D-one" });
  });

  test("a successful pairing voids every other pending code", () => {
    let c = issuePairing(cfg(), "U1", "D1", 0, "AAAAAA").cfg;
    c = issuePairing(c, "U2", "D2", 0, "BBBBBB").cfg;
    const r = confirmPairing(c, "AAAAAA", 1000);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.cfg.pending).toHaveLength(0);
      expect(confirmPairing(r.cfg, "BBBBBB", 1000).ok).toBe(false);
    }
  });

  test("codes are refused while pairing is closed", () => {
    const issued = issuePairing(cfg(), "U9", "D9", 0, "K7QX2M");
    const closed = { ...issued.cfg, policy: "allowlist" as const };
    const r = confirmPairing(closed, "K7QX2M", 1000);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("pairing is closed");
  });

  test("expired and unknown codes are refused", () => {
    const issued = issuePairing(cfg(), "U9", "D9", 0, "K7QX2M");
    expect(confirmPairing(issued.cfg, "K7QX2M", 11 * 60_000).ok).toBe(false);
    expect(confirmPairing(issued.cfg, "NOPE22", 0).ok).toBe(false);
  });
});
