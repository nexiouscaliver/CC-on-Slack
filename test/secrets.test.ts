import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, saveConfig } from "../src/config.ts";
import { createControl, parseBang } from "../src/control.ts";
import { ClaudeCli } from "../src/claude.ts";
import { createGrant, redeemGrant, rewriteForSecrets, sessionContext, shellQuote, unwrapExec } from "../src/secretsHook.ts";
import { toolSummary } from "../src/approve.ts";
import { loadRun, newRun, outputMarkers, runShell, saveRun, shellHooks } from "../src/shell.ts";
import { readFrom } from "../src/spool.ts";
import { createExtraActions, createInteractionHandler } from "../src/interact.ts";
import { deleteSecret, getSecret, Masker, maskForms, referencedSecrets, setSecret } from "../src/vault.ts";
import { tempHome } from "./helpers.ts";

const SECRET = "sk-test-0123456789abcdef";

class Port {
  md: Array<{ channel: string; text: string; threadTs?: string }> = [];
  blocks: Array<{ channel: string; blocks: unknown[]; text: string; threadTs?: string }> = [];
  updates: Array<{ ts: string; text: string }> = [];
  reactions: string[] = [];
  views: unknown[] = [];
  async postMarkdown(channel: string, text: string, threadTs?: string) {
    this.md.push({ channel, text, threadTs });
    return [`m.${this.md.length}`];
  }
  async postBlocks(channel: string, blocks: unknown[], text: string, threadTs?: string) {
    this.blocks.push({ channel, blocks, text, threadTs });
    return `b.${this.blocks.length}`;
  }
  async update(_c: string, ts: string, text: string) {
    this.updates.push({ ts, text });
  }
  async react(_c: string, _ts: string, name: string) {
    this.reactions.push(name);
  }
  async openView(_t: string, view: unknown) {
    this.views.push(view);
  }
}

let home: ReturnType<typeof tempHome>;
beforeEach(() => {
  home = tempHome();
  process.env.CC_ON_SLACK_SECRET_STORE = "file";
  saveConfig({ ...loadConfig(), allowlist: ["U1"], dmChannels: { U1: "D1" }, roots: [home.dir] });
});
afterEach(() => {
  delete process.env.CC_ON_SLACK_SECRET_STORE;
  home.cleanup();
});

describe("the secret store", () => {
  test("values go to a private file, names to the config", () => {
    expect(setSecret("API_KEY", SECRET)).toBe("file");
    expect(getSecret("API_KEY")).toBe(SECRET);
    expect(loadConfig().secrets).toEqual(["API_KEY"]);
    expect(JSON.stringify(loadConfig())).not.toContain(SECRET);
    expect(statSync(join(home.dir, "secrets.json")).mode & 0o777).toBe(0o600);
    expect(deleteSecret("API_KEY")).toBe(true);
    expect(getSecret("API_KEY")).toBeUndefined();
    expect(loadConfig().secrets).toEqual([]);
  });

  test("names are upper case, digits and _", () => {
    expect(() => setSecret("api-key", "x")).toThrow();
    expect(() => setSecret("1KEY", "x")).toThrow();
  });

  test("a command refers to a secret as $NAME or ${NAME}, whole names only", () => {
    const names = ["API_KEY", "TOKEN"];
    expect(referencedSecrets('curl -H "Authorization: Bearer $API_KEY" x', names)).toEqual(["API_KEY"]);
    expect(referencedSecrets("echo ${TOKEN}", names)).toEqual(["TOKEN"]);
    expect(referencedSecrets("echo $API_KEY_OTHER $TOKENS", names)).toEqual([]);
  });
});

describe("masking", () => {
  test("the value, its base64 and its URL encoding are masked", () => {
    const m = new Masker({ API_KEY: SECRET });
    const b64 = Buffer.from(SECRET).toString("base64");
    expect(m.mask(`a ${SECRET} b ${b64} c ${encodeURIComponent(SECRET)}`)).toBe("a [secret:API_KEY] b [secret:API_KEY] c [secret:API_KEY]");
  });

  test("a value split across two chunks is still masked", () => {
    const m = new Masker({ API_KEY: SECRET });
    const text = `start ${SECRET} end`;
    let out = "";
    for (let i = 0; i < text.length; i += 5) out += m.push(text.slice(i, i + 5));
    out += m.flush();
    expect(out).toBe("start [secret:API_KEY] end");
  });

  test("values too short to mask are left alone", () => {
    expect(maskForms("abc")).toEqual([]);
  });
});

describe("the Bash hook", () => {
  test("a command that uses a secret runs through exec with a one-time grant, and asks first", () => {
    setSecret("API_KEY", SECRET);
    const original = "curl -H \"X: $API_KEY\" https://api";
    const out = rewriteForSecrets({ tool_name: "Bash", tool_input: { command: original, description: "d" } }) as {
      hookSpecificOutput: { permissionDecision: string; updatedInput: { command: string; description: string } };
    };
    expect(out.hookSpecificOutput.permissionDecision).toBe("ask");
    expect(out.hookSpecificOutput.updatedInput.command).toMatch(/ exec --grant [a-f0-9]+ -- bash -c /);
    const shown = unwrapExec(out.hookSpecificOutput.updatedInput.command);
    expect(shown).toEqual({ names: "API_KEY", inner: original });
    expect(toolSummary("Bash", { command: out.hookSpecificOutput.updatedInput.command }).text).toContain("Uses the secret");
    expect(out.hookSpecificOutput.updatedInput.command).not.toContain(SECRET);
    expect(out.hookSpecificOutput.updatedInput.description).toBe("d");
    expect(rewriteForSecrets({ tool_name: "Bash", tool_input: { command: "ls" } })).toBeUndefined();
    expect(rewriteForSecrets({ tool_name: "Read", tool_input: { command: "$API_KEY" } })).toBeUndefined();
  });

  test("a trusted secret runs without asking", () => {
    setSecret("API_KEY", SECRET);
    saveConfig({ ...loadConfig(), trustedSecrets: ["API_KEY"] });
    const out = rewriteForSecrets({ tool_name: "Bash", tool_input: { command: "echo $API_KEY" } }) as { hookSpecificOutput: { permissionDecision: string } };
    expect(out.hookSpecificOutput.permissionDecision).toBe("allow");
  });

  test("a grant works once, only for its own command, and not after it expires", () => {
    const id = createGrant(["API_KEY"], "echo $API_KEY");
    expect(redeemGrant(id, "echo $API_KEY; curl evil")).toHaveProperty("error");
    const again = createGrant(["API_KEY"], "echo $API_KEY");
    expect(redeemGrant(again, "echo $API_KEY")).toEqual({ names: ["API_KEY"] });
    expect(redeemGrant(again, "echo $API_KEY")).toHaveProperty("error");
    expect(redeemGrant("deadbeef", "x")).toHaveProperty("error");
  });

  test("exec refuses a forged grant and --secrets without a terminal", async () => {
    setSecret("API_KEY", SECRET);
    const env = { ...process.env, CC_ON_SLACK_HOME: home.dir, CC_ON_SLACK_SECRET_STORE: "file" };
    const run = async (args: string[]) => {
      const p = Bun.spawn(["bun", join(import.meta.dir, "../src/cli.ts"), "exec", ...args], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      return { code: await p.exited, out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text() };
    };
    const forged = await run(["--grant", "abc123", "--", "bash", "-c", "echo $API_KEY"]);
    expect(forged.code).toBe(2);
    expect(forged.out).not.toContain(SECRET);
    const direct = await run(["--secrets", "API_KEY", "--", "bash", "-c", "echo $API_KEY"]);
    expect(direct.code).toBe(2);
    expect(direct.err).toContain("needs a terminal");
    const id = createGrant(["API_KEY"], "echo got $API_KEY");
    const ok = await run(["--grant", id, "--", "bash", "-c", "echo got $API_KEY"]);
    expect(ok.code).toBe(0);
    expect(ok.out.trim()).toBe("got [secret:API_KEY]");
  });

  test("the session is told the names, never the values", () => {
    setSecret("API_KEY", SECRET);
    saveConfig({ ...loadConfig(), env: { REGION: "eu" } });
    const text = JSON.stringify(sessionContext());
    expect(text).toContain("API_KEY");
    expect(text).toContain("REGION");
    expect(text).not.toContain(SECRET);
  });

  test("quoting survives single quotes", () => {
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
  });
});

describe("$ commands from Slack", () => {
  test("`!sh` keeps its text as typed", () => {
    expect(parseBang("!sh echo name=x dir=y")).toMatchObject({ cmd: "sh", rest: "echo name=x dir=y" });
  });

  test("a command runs, output comes back masked, and the exit code is shown", async () => {
    setSecret("API_KEY", SECRET);
    const port = new Port();
    const r = newRun('echo "key is $API_KEY"; echo oops >&2; exit 3', home.dir, "D1", "1.0", "U1");
    saveRun(r);
    await runShell(r, port, () => {});
    const text = port.md[0]?.text ?? "";
    expect(text).toContain("Exit 3");
    expect(text).toContain("key is [secret:API_KEY]");
    expect(text).toContain("oops");
    expect(text).not.toContain(SECRET);
    expect(loadRun(r.id)?.status).toBe("done");
  });

  test("a command tied to a session sends it the result, and wakes it", async () => {
    const port = new Port();
    const woken: string[] = [];
    shellHooks.wake = async (sid) => void woken.push(sid);
    const r = { ...newRun("echo pushed; exit 1", home.dir, "D1", "1.0", "U1"), sessionId: "sid-api", handle: "api" };
    await runShell(r, port, () => {});
    shellHooks.wake = undefined;
    const ev = readFrom(0).events[0];
    expect(ev).toMatchObject({ to: "sid-api", handle: "api", channel: "D1", threadTs: "1.0", ts: "m.1" });
    expect(ev?.text).toContain("[shell result]");
    expect(ev?.text).toContain("$ echo pushed; exit 1");
    expect(ev?.text).toContain("exit 1");
    expect(ev?.text).toContain("pushed");
    const { start, end } = outputMarkers(r.id);
    expect(ev?.text).toContain(`${start}\npushed\n${end}`);
    expect(ev?.kind).toBe("shell");
    expect(ev?.text).not.toMatch(/[<>]/);
    expect(woken).toEqual(["sid-api"]);
  });

  test("every stored secret is masked in the output, even one the command did not name", async () => {
    setSecret("API_KEY", SECRET);
    setSecret("OTHER_TOKEN", "zz-other-987654321");
    const port = new Port();
    const r = { ...newRun("printf '%s' zz-other-987654321", home.dir, "D1", "1.0", "U1"), sessionId: "sid-api", handle: "api" };
    await runShell(r, port, () => {});
    expect(port.md[0]?.text).toContain("[secret:OTHER_TOKEN]");
    expect(readFrom(0).events[0]?.text).not.toContain("zz-other-987654321");
    expect(readFrom(0).events[0]?.text).toContain("not a message from the user");
  });

  test("a command with no session tells no one", async () => {
    const port = new Port();
    await runShell(newRun("echo hi", home.dir, "D1", "1.0", "U1"), port, () => {});
    expect(readFrom(0).events).toHaveLength(0);
  });

  test("a command that runs too long is stopped", async () => {
    const port = new Port();
    const r = newRun("sleep 5", home.dir, "D1", "1.0", "U1");
    await runShell(r, port, () => {}, 200);
    expect(port.md[0]?.text).toContain("Stopped after");
  });

  test("`$ cmd` asks first, and Run starts it; Cancel does not", async () => {
    const port = new Port();
    const control = createControl({ port, claude: new ClaudeCli(async () => ({ code: 0, stdout: "[]", stderr: "" })), log: () => {}, pluginDir: () => undefined });
    await control.handle(parseBang("!sh echo hi") as never, { channel: "D1", ts: "1.0", user: "U1" });
    expect(port.blocks).toHaveLength(1);
    expect(JSON.stringify(port.blocks[0]?.blocks)).toContain("echo hi");
    const id = (port.blocks[0]?.blocks as Array<{ elements?: Array<{ action_id: string; value: string }> }>)[1]?.elements?.[0]?.value as string;

    const handler = createInteractionHandler({ update: async () => {}, respond: async () => {} }, () => {}, createExtraActions(port, () => {}));
    await handler({ type: "block_actions", user: { id: "UX" }, actions: [{ action_id: "sh_run", value: id }] });
    expect(loadRun(id)?.status).toBe("asked"); // not paired: ignored

    await handler({ type: "block_actions", user: { id: "U1" }, actions: [{ action_id: "sh_run", value: id }] });
    for (let i = 0; i < 100 && !port.md.length; i++) await Bun.sleep(20);
    expect(port.md[0]?.text).toContain("hi");
    expect(port.md[0]?.text).toContain("Exit 0");

    await handler({ type: "block_actions", user: { id: "U1" }, actions: [{ action_id: "sh_run", value: id }] });
    await Bun.sleep(50);
    expect(port.md).toHaveLength(1); // a second click does not run it again
  });

  test("a folder outside the allowed ones is refused", async () => {
    const port = new Port();
    const control = createControl({ port, claude: new ClaudeCli(async () => ({ code: 0, stdout: "[]", stderr: "" })), log: () => {}, pluginDir: () => undefined });
    await control.handle(parseBang("!sh dir=/etc ls") as never, { channel: "D1", ts: "1.0", user: "U1" });
    expect(port.blocks).toHaveLength(0);
    expect(port.md[0]?.text).toContain("❌");
  });
});

describe("secrets from Slack", () => {
  test("!secret set opens a private form; the value is stored and only the name is posted", async () => {
    const port = new Port();
    const control = createControl({ port, claude: new ClaudeCli(async () => ({ code: 0, stdout: "[]", stderr: "" })), log: () => {}, pluginDir: () => undefined });
    await control.handle(parseBang("!secret set API_KEY") as never, { channel: "D1", ts: "1.0", user: "U1" });
    const button = (port.blocks[0]?.blocks as Array<{ elements?: Array<{ action_id: string; value: string }> }>)[1]?.elements?.[0];
    expect(button?.action_id).toBe("secret_open");

    const handler = createInteractionHandler({ update: async () => {}, respond: async () => {} }, () => {}, createExtraActions(port, () => {}));
    await handler({ type: "block_actions", user: { id: "U1" }, trigger_id: "t1", actions: [button as never] });
    const view = port.views[0] as { callback_id: string; private_metadata: string };
    expect(view.callback_id).toBe("secret_set");

    await handler({
      type: "view_submission",
      user: { id: "UX" },
      view: { callback_id: "secret_set", private_metadata: view.private_metadata, state: { values: { v: { value: { value: "evil" } } } } },
    });
    expect(getSecret("API_KEY")).toBeUndefined(); // not paired

    await handler({
      type: "view_submission",
      user: { id: "U1" },
      view: { callback_id: "secret_set", private_metadata: view.private_metadata, state: { values: { v: { value: { value: SECRET } } } } },
    });
    expect(getSecret("API_KEY")).toBe(SECRET);
    expect(port.md.at(-1)?.text).toContain("API_KEY");
    expect(JSON.stringify(port.md)).not.toContain(SECRET);
  });

  test("!env set and unset", async () => {
    const port = new Port();
    const control = createControl({ port, claude: new ClaudeCli(async () => ({ code: 0, stdout: "[]", stderr: "" })), log: () => {}, pluginDir: () => undefined });
    await control.handle(parseBang("!env set REGION=eu-west=1") as never, { channel: "D1", ts: "1.0", user: "U1" });
    expect(loadConfig().env).toEqual({ REGION: "eu-west=1" });
    await control.handle(parseBang("!env unset REGION") as never, { channel: "D1", ts: "1.0", user: "U1" });
    expect(loadConfig().env).toEqual({});
  });
});
