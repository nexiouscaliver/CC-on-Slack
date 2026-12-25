import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";

export class SlackError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
  ) {
    super(`${method}: ${code}`);
  }
}

const FATAL = new Set(["invalid_auth", "not_authed", "token_revoked", "account_inactive", "missing_scope"]);

/**
 * Slack's message text back to what the person typed. Slack escapes `&`, `<` and `>`
 * as entities and wraps links, channels and @here in angle brackets, so without this
 * `$ a && b` reaches the shell as `a &amp;&amp; b`. User mentions (`<@U…>`) are kept:
 * they are how a session can tell people apart. `&amp;` is decoded last, so a typed
 * `&amp;lt;` stays `&lt;`.
 */
export function fromSlack(text: string): string {
  return text
    // An auto-linked word (`deploy.sh` arrives as <http://deploy.sh|deploy.sh>) stays the word;
    // a link with other text keeps its address.
    .replace(/<((?:https?|ftp):[^|>]+)(?:\|([^>]*))?>/g, (_m, url: string, label?: string) =>
      label !== undefined && (url === label || url.replace(/^(?:https?|ftp):\/\//, "") === label) ? label : url,
    )
    .replace(/<mailto:[^|>]+\|([^>]*)>/g, "$1")
    .replace(/<mailto:([^|>]+)>/g, "$1")
    .replace(/<#[A-Z0-9]+\|([^>]*)>/g, "#$1")
    .replace(/<!(here|channel|everyone)(?:\|[^>]*)?>/g, "@$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/** An https address on slack.com, the only kind of address the bot token is sent to. */
export function isSlackFileUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && (u.hostname === "slack.com" || u.hostname.endsWith(".slack.com"));
  } catch {
    return false;
  }
}

/**
 * Text the bot echoes back (a quoted task, a checklist item) must not ping anyone:
 * a zero-width space after `<` stops `<!channel>`, `<!here>` and `<@U…>` from being
 * read as mentions, and leaves the text looking the same.
 */
export function noPing(text: string): string {
  return text.replace(/<(?=[!@#])/g, "<\u200b");
}

export function isFatal(err: unknown): boolean {
  return err instanceof SlackError && FATAL.has(err.code);
}

/** Minimal Slack Web API client on fetch. No SDK, no dependencies. */
export class Slack {
  constructor(
    private readonly token: string,
    private readonly base = "https://slack.com/api",
    /** A call with no answer fails after this long, so a dead network cannot hang the daemon. */
    private readonly timeoutMs = 30_000,
  ) {}

  async call<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const res = await fetch(`${this.base}/${method}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (res.status === 429) {
        const wait = Number(res.headers.get("retry-after") ?? "5");
        await Bun.sleep(Math.min(wait, 60) * 1000);
        continue;
      }
      const body = (await res.json()) as { ok: boolean; error?: string } & T;
      if (!body.ok) throw new SlackError(method, body.error ?? `http_${res.status}`);
      return body;
    }
    throw new SlackError(method, "rate_limited");
  }

  /**
   * Download a file the bot can see (needs `files:read`). The token is only ever sent
   * to an https address on slack.com, and redirects are followed by hand under the
   * same rule, so a redirect cannot carry it to another host.
   */
  async download(url: string, maxBytes: number): Promise<Buffer> {
    let next = url;
    for (let hop = 0; hop < 4; hop++) {
      if (!isSlackFileUrl(next)) throw new SlackError("download", "not_a_slack_url");
      const res = await fetch(next, { headers: { Authorization: `Bearer ${this.token}` }, redirect: "manual" });
      if (res.status >= 300 && res.status < 400) {
        const loc = res.headers.get("location");
        if (!loc) throw new SlackError("download", `http_${res.status}`);
        next = new URL(loc, next).toString();
        continue;
      }
      if (!res.ok) throw new SlackError("download", `http_${res.status}`);
      // Without files:read Slack answers with its sign-in page, not the file.
      if ((res.headers.get("content-type") ?? "").startsWith("text/html")) throw new SlackError("download", "missing_scope_files_read");
      const declared = Number(res.headers.get("content-length") ?? "0");
      if (declared > maxBytes) throw new SlackError("download", "too_big");
      // Read as a stream and stop past the limit, so a body without a length cannot fill memory.
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = res.body?.getReader();
      while (reader) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.length;
        if (size > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new SlackError("download", "too_big");
        }
        chunks.push(value);
      }
      return Buffer.concat(chunks);
    }
    throw new SlackError("download", "too_many_redirects");
  }

  authTest() {
    return this.call<{ user_id: string; team_id: string; team: string; url: string; bot_id?: string }>("auth.test");
  }

  /** Post standard markdown (Slack converts it). Long text is split on paragraph breaks. */
  async postMarkdown(channel: string, markdown: string, threadTs?: string): Promise<string[]> {
    const ts: string[] = [];
    for (const part of splitMarkdown(markdown)) {
      const r = await this.call<{ ts: string }>("chat.postMessage", {
        channel,
        markdown_text: part,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        unfurl_links: false,
      });
      ts.push(r.ts);
    }
    return ts;
  }

  /** Post Block Kit blocks; `text` is the notification fallback. Returns the message ts. */
  async postBlocks(channel: string, blocks: unknown[], text: string, threadTs?: string): Promise<string> {
    const r = await this.call<{ ts: string }>("chat.postMessage", {
      channel,
      blocks,
      text,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      unfurl_links: false,
    });
    return r.ts;
  }

  /** Post classic mrkdwn text (used for messages that are later edited in place). */
  async postText(channel: string, text: string, threadTs?: string): Promise<string> {
    const r = await this.call<{ ts: string }>("chat.postMessage", {
      channel,
      text,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      unfurl_links: false,
    });
    return r.ts;
  }

  /** Edit a message the bot posted: new text, and blocks when given. */
  async update(channel: string, ts: string, text: string, blocks?: unknown[]): Promise<void> {
    await this.call("chat.update", { channel, ts, text, ...(blocks ? { blocks } : {}) });
  }

  /** The bot's DM channel with a user (needs `im:write`). */
  async openDm(user: string): Promise<string> {
    const r = await this.call<{ channel: { id: string } }>("conversations.open", { users: user });
    return r.channel.id;
  }

  async react(channel: string, ts: string, name: string): Promise<void> {
    try {
      await this.call("reactions.add", { channel, timestamp: ts, name });
    } catch (err) {
      if (!(err instanceof SlackError && err.code === "already_reacted")) throw err;
    }
  }

  /** Show a view on the user's App Home tab. */
  async publishHome(user: string, view: unknown): Promise<void> {
    await this.call("views.publish", { user_id: user, view });
  }

  /** Open a modal; needs the trigger_id of a click from the last 3 seconds. */
  async openView(triggerId: string, view: unknown): Promise<void> {
    await this.call("views.open", { trigger_id: triggerId, view });
  }

  /** Upload a local file into a channel/thread (files.getUploadURLExternal flow). */
  async upload(channel: string, path: string, threadTs?: string, comment?: string): Promise<void> {
    await this.uploadBytes(channel, basename(path), readFileSync(path), threadTs, comment);
  }

  /** Upload text as a file, without writing it to disk. */
  async uploadText(channel: string, name: string, text: string, threadTs?: string, comment?: string): Promise<void> {
    await this.uploadBytes(channel, name, Buffer.from(text, "utf8"), threadTs, comment);
  }

  private async uploadBytes(channel: string, name: string, body: Buffer, threadTs?: string, comment?: string): Promise<void> {
    const size = body.length;
    const { upload_url, file_id } = await this.call<{ upload_url: string; file_id: string }>(
      "files.getUploadURLExternal",
      { filename: name, length: size },
    );
    const put = await fetch(upload_url, { method: "POST", body });
    if (!put.ok) throw new SlackError("upload", `http_${put.status}`);
    await this.call("files.completeUploadExternal", {
      files: [{ id: file_id, title: name }],
      channel_id: channel,
      ...(threadTs ? { thread_ts: threadTs } : {}),
      ...(comment ? { initial_comment: comment } : {}),
    });
  }
}

const MAX_PART = 11_000; // markdown_text allows 12,000 characters

export function splitMarkdown(text: string, max = MAX_PART): string[] {
  if (text.length <= max) return [text];
  const parts: string[] = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n\n", max);
    if (cut < max / 2) cut = rest.lastIndexOf("\n", max);
    if (cut < max / 2) cut = max;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts;
}

export function messageLink(teamUrl: string | undefined, channel: string, ts: string): string | undefined {
  if (!teamUrl) return undefined;
  return `${teamUrl.replace(/\/$/, "")}/archives/${channel}/p${ts.replace(".", "")}`;
}
