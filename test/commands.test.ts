import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { loadConfig, saveConfig } from "../src/config.ts";
import { handleSlash } from "../src/commands.ts";
import { saveListener } from "../src/registry.ts";
import { listener, tempHome } from "./helpers.ts";

describe("/cc slash command", () => {
  let home: ReturnType<typeof tempHome>;
  beforeEach(() => {
    home = tempHome();
    saveConfig({ ...loadConfig(), policy: "allowlist", allowlist: ["U1"], team: { id: "T1", name: "Acme", url: "" } });
  });
  afterEach(() => home.cleanup());

  const run = (text: string, user = "U1") => handleSlash({ command: "/cc", text, user_id: user });

  test("every answer is ephemeral", () => {
    for (const t of ["", "sessions", "status", "help", "nope"]) expect(run(t).response_type).toBe("ephemeral");
  });

  test("people who are not paired get no information", () => {
    saveListener(listener("secret-project"));
    const r = run("sessions", "U2");
    expect(r.text).toContain("not paired");
    expect(r.text).not.toContain("secret-project");
  });

  test("sessions lists live listeners with how to address them", () => {
    saveListener(listener("api-tests", { cwd: "/work/api", handled: 3 }));
    const r = run("sessions");
    expect(r.text).toContain("Listening now (1)");
    expect(r.text).toContain("`api-tests:`");
    expect(r.text).toContain("3 done");
  });

  test("a bare /cc means sessions", () => {
    saveListener(listener("api-tests"));
    expect(run("").text).toContain("api-tests");
  });

  test("stale listeners are not listed as live", () => {
    saveListener(listener("old", { lastSeen: Date.now() - 60 * 60_000 }));
    expect(run("sessions").text).toContain("No session is listening");
    expect(run("status").text).toContain("0 live, 1 stale");
  });

  test("status reports access and workspace", () => {
    const r = run("status");
    expect(r.text).toContain("Acme");
    expect(r.text).toContain("locked to paired users");
  });

  test("unknown sub-commands show help", () => {
    expect(run("frobnicate").text).toContain("Unknown command `frobnicate`");
  });
});
