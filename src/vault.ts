import { spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, updateConfig } from "./config.ts";
import { readJson, writeJson } from "./fsutil.ts";
import { stateDir } from "./paths.ts";

/**
 * Secrets for commands: API keys and the like, set from Slack or the
 * computer. Only their names live in the config; the values are in the OS
 * secret store (macOS Keychain, Linux libsecret), or a mode-600 file where
 * there is none. Values are put into the environment of one command at a
 * time (`cc-on-slack exec`) and masked in its output; they are never in a
 * session's environment, its context, or Slack.
 */

export const NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

export function validName(name: string): boolean {
  return NAME.test(name);
}

const service = (name: string) => `cc-on-slack-secret:${name}`;
/** `CC_ON_SLACK_SECRET_STORE=file` keeps secrets in a mode-600 file only (tests, headless machines). */
const osStore = () => (process.env.CC_ON_SLACK_SECRET_STORE === "file" ? "none" : process.platform);
const account = () => process.env.USER || process.env.USERNAME || "cc-on-slack";
const fallbackFile = () => join(stateDir(), "secrets.json");

function readFallback(): Record<string, string> {
  const f = fallbackFile();
  if (!existsSync(f) || (statSync(f).mode & 0o077) !== 0) return {};
  return readJson<Record<string, string>>(f) ?? {};
}

export function getSecret(name: string): string | undefined {
  if (!validName(name)) return undefined;
  if (osStore() === "darwin") {
    const r = spawnSync("security", ["find-generic-password", "-a", account(), "-s", service(name), "-w"], { encoding: "utf8" });
    if (r.status === 0) return r.stdout.replace(/\n$/, "");
  } else if (osStore() === "linux") {
    const r = spawnSync("secret-tool", ["lookup", "service", service(name)], { encoding: "utf8" });
    if (r.status === 0 && r.stdout) return r.stdout;
  }
  return readFallback()[name];
}

/** Store a value and record the name. Returns where it went. */
export function setSecret(name: string, value: string): "keychain" | "file" {
  if (!validName(name)) throw new Error("a secret name is upper case letters, digits and _, starting with a letter");
  let where: "keychain" | "file" | undefined;
  if (osStore() === "darwin") {
    // `security -i` reads the command from stdin, so the value never shows in `ps`.
    const q = (s: string) => `"${s.replace(/(["\\])/g, "\\$1")}"`;
    const r = spawnSync("security", ["-i"], {
      input: `add-generic-password -U -a ${q(account())} -s ${q(service(name))} -w ${q(value)}\n`,
      encoding: "utf8",
    });
    if (r.status === 0 && getSecret(name) === value) where = "keychain";
  } else if (osStore() === "linux") {
    const r = spawnSync("secret-tool", ["store", "--label", `CC on Slack secret ${name}`, "service", service(name)], {
      input: value,
      encoding: "utf8",
    });
    if (r.status === 0) where = "keychain";
  }
  if (!where) {
    writeJson(fallbackFile(), { ...readFallback(), [name]: value }, 0o600);
    where = "file";
  }
  updateConfig((c) => ({ ...c, secrets: [...new Set([...c.secrets, name])].sort() }));
  return where;
}

export function deleteSecret(name: string): boolean {
  if (!validName(name)) return false;
  if (osStore() === "darwin") {
    spawnSync("security", ["delete-generic-password", "-a", account(), "-s", service(name)], { encoding: "utf8" });
  } else if (osStore() === "linux") {
    spawnSync("secret-tool", ["clear", "service", service(name)], { encoding: "utf8" });
  }
  const rest = readFallback();
  if (name in rest) {
    delete rest[name];
    writeJson(fallbackFile(), rest, 0o600);
  }
  let had = false;
  updateConfig((c) => {
    had = c.secrets.includes(name);
    return { ...c, secrets: c.secrets.filter((s) => s !== name) };
  });
  return had;
}

export function secretNames(): string[] {
  return loadConfig().secrets;
}

/** Secret names a shell command refers to: `$NAME` or `${NAME}`. */
export function referencedSecrets(command: string, names: string[] = secretNames()): string[] {
  return names.filter((n) => new RegExp(`\\$(\\{${n}\\}|${n}(?![A-Za-z0-9_]))`).test(command));
}

// ── masking ───────────────────────────────────────────────────────────────────

/** The forms of a value that are masked in output: as is, base64, URL-encoded. */
export function maskForms(value: string): string[] {
  if (value.length < 4) return []; // too short to mask without wrecking the output
  const forms = new Set([value, Buffer.from(value).toString("base64").replace(/=+$/, ""), encodeURIComponent(value)]);
  return [...forms].filter((f) => f.length >= 4).sort((a, b) => b.length - a.length);
}

/**
 * Masks secret values in a stream of text. Text is held back by the length of
 * the longest form, so a value split across two chunks is still caught.
 */
export class Masker {
  private readonly forms: Array<{ form: string; label: string }>;
  private readonly hold: number;
  private pending = "";

  constructor(secrets: Record<string, string>) {
    this.forms = Object.entries(secrets)
      .flatMap(([name, value]) => maskForms(value).map((form) => ({ form, label: `[secret:${name}]` })))
      .sort((a, b) => b.form.length - a.form.length);
    this.hold = Math.max(0, ...this.forms.map((f) => f.form.length - 1));
  }

  mask(text: string): string {
    let out = text;
    for (const { form, label } of this.forms) out = out.split(form).join(label);
    return out;
  }

  /** Feed a chunk; returns what is safe to print now. */
  push(chunk: string): string {
    const all = this.mask(this.pending + chunk);
    if (this.hold === 0) return all;
    const cut = Math.max(0, all.length - this.hold);
    this.pending = all.slice(cut);
    return all.slice(0, cut);
  }

  flush(): string {
    const rest = this.mask(this.pending);
    this.pending = "";
    return rest;
  }
}

/** Values of the named secrets that exist; missing names are reported. */
export function loadSecrets(names: string[]): { values: Record<string, string>; missing: string[] } {
  const values: Record<string, string> = {};
  const missing: string[] = [];
  for (const n of names) {
    const v = getSecret(n);
    if (v === undefined || !loadConfig().secrets.includes(n)) missing.push(n);
    else values[n] = v;
  }
  return { values, missing };
}
