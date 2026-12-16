import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { escapeMrkdwn } from "./approve.ts";
import { loadConfig } from "./config.ts";
import { readJson, writeJson } from "./fsutil.ts";
import { paths } from "./paths.ts";
import { loadSecrets, Masker, referencedSecrets } from "./vault.ts";

/**
 * Shell commands from Slack: `$ git push` or `!sh git push`. They run as you,
 * on the computer, without any model involved: the same as typing them in a
 * terminal. A confirmation card shows the exact command and folder first
 * (unless turned off on the computer). Secrets referred to as $NAME are put in
 * the command's environment and masked in its output.
 */

export interface ShellRun {
  id: string;
  command: string;
  cwd: string;
  channel: string;
  threadTs: string;
  user: string;
  messageTs?: string;
  status: "asked" | "running" | "done" | "cancelled";
  createdAt: number;
}

export interface ShellPort {
  postMarkdown(channel: string, markdown: string, threadTs?: string): Promise<string[]>;
  postBlocks(channel: string, blocks: unknown[], text: string, threadTs?: string): Promise<string>;
  update(channel: string, ts: string, text: string, blocks?: unknown[]): Promise<void>;
  uploadText?(channel: string, name: string, text: string, threadTs?: string, comment?: string): Promise<void>;
}

export const TIMEOUT_MS = 10 * 60_000;
const SHOW = 3000;
const KEEP = 2_000_000;

function file(id: string): string {
  return join(paths.asks, `sh-${id.replace(/[^a-f0-9]/g, "")}.json`);
}
export function loadRun(id: string): ShellRun | undefined {
  return readJson<ShellRun>(file(id));
}
export function saveRun(r: ShellRun): void {
  writeJson(file(r.id), r);
}

export function newRun(command: string, cwd: string, channel: string, threadTs: string, user: string): ShellRun {
  return { id: randomBytes(6).toString("hex"), command, cwd, channel, threadTs, user, status: "asked", createdAt: Date.now() };
}

function shortPath(path: string): string {
  const home = process.env.HOME ?? "";
  return home && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path;
}

function codeBlock(text: string): string {
  return `\`\`\`${escapeMrkdwn(text.replace(/```/g, "ˋˋˋ"))}\`\`\``;
}

export function confirmBlocks(r: ShellRun): unknown[] {
  const secrets = referencedSecrets(r.command, loadConfig().secrets);
  return [
    {
      type: "section",
      text: { type: "mrkdwn", text: `🖥️ *Run on the computer, in \`${escapeMrkdwn(shortPath(r.cwd))}\`?*\n${codeBlock(r.command)}` },
    },
    {
      type: "actions",
      block_id: "shell",
      elements: [
        { type: "button", action_id: "sh_run", value: r.id, style: "primary", text: { type: "plain_text", text: "Run" } },
        { type: "button", action_id: "sh_cancel", value: r.id, text: { type: "plain_text", text: "Cancel" } },
      ],
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `Runs as you, with no model involved.${secrets.length ? ` Secrets injected: ${secrets.join(", ")}.` : ""} Stops after ${TIMEOUT_MS / 60_000} minutes; \`!kill\` stops it sooner.`,
        },
      ],
    },
  ];
}

export function decidedShellBlocks(r: ShellRun, note: string): unknown[] {
  return [
    { type: "section", text: { type: "mrkdwn", text: `🖥️ \`${escapeMrkdwn(shortPath(r.cwd))}\`\n${codeBlock(r.command)}` } },
    { type: "context", elements: [{ type: "mrkdwn", text: note }] },
  ];
}

/** Commands running now, by run id, so `!kill` can stop the one in its thread. */
const running = new Map<string, { proc: ReturnType<typeof Bun.spawn>; threadTs: string }>();

export function killInThread(threadTs: string): boolean {
  for (const [, r] of running) {
    if (r.threadTs === threadTs) {
      r.proc.kill();
      return true;
    }
  }
  return false;
}

function childEnv(extra: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("CLAUDE_CODE_") && !k.startsWith("CC_ON_SLACK_")) env[k] = v;
  }
  return { ...env, ...loadConfig().env, ...extra };
}

/** Run a confirmed command and post the result in its thread. */
export async function runShell(r: ShellRun, port: ShellPort, log: (line: string) => void, timeoutMs = TIMEOUT_MS): Promise<void> {
  const { values, missing } = loadSecrets(referencedSecrets(r.command, loadConfig().secrets));
  if (missing.length) {
    await port.postMarkdown(r.channel, `❌ Missing secret${missing.length > 1 ? "s" : ""}: ${missing.join(", ")}`, r.threadTs);
    return;
  }
  saveRun({ ...r, status: "running" });
  const started = Date.now();
  const proc = Bun.spawn(["bash", "-lc", r.command], {
    cwd: r.cwd,
    env: childEnv(values),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  running.set(r.id, { proc, threadTs: r.threadTs });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    proc.kill();
  }, timeoutMs);

  // stdout and stderr interleaved as they arrive, masked, capped.
  const masker = new Masker(values);
  let output = "";
  const dec = new TextDecoder();
  const pump = async (stream: ReadableStream<Uint8Array>) => {
    for await (const chunk of stream) {
      if (output.length < KEEP) output += masker.push(dec.decode(chunk, { stream: true }));
    }
  };
  await Promise.all([pump(proc.stdout as ReadableStream<Uint8Array>), pump(proc.stderr as ReadableStream<Uint8Array>)]);
  output += masker.flush();
  const code = await proc.exited;
  clearTimeout(timer);
  running.delete(r.id);
  saveRun({ ...r, status: "done" });

  const secs = ((Date.now() - started) / 1000).toFixed(1);
  const head = timedOut
    ? `⏱️ **Stopped after ${timeoutMs / 60_000} minutes**`
    : code === 0
      ? `✅ **Exit 0** in ${secs} s`
      : `❌ **Exit ${code}** in ${secs} s`;
  const trimmed = output.trimEnd();
  const tail = trimmed.length > SHOW ? `…\n${trimmed.slice(-SHOW)}` : trimmed;
  const body = trimmed ? `\n\`\`\`\n${tail.replace(/```/g, "ˋˋˋ")}\n\`\`\`` : "\n_(no output)_";
  await port.postMarkdown(r.channel, `${head} · \`${r.command.length > 60 ? `${r.command.slice(0, 59)}…` : r.command}\`${body}`, r.threadTs);
  if (trimmed.length > SHOW && port.uploadText) {
    await port.uploadText(r.channel, "output.txt", trimmed, r.threadTs, "Full output").catch((err) => log(`upload output: ${(err as Error).message}`));
  }
  log(`shell ${r.id} exit ${code} in ${secs}s`);
}
