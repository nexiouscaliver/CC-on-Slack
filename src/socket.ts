import type { Slack } from "./slack.ts";

/** A Socket Mode envelope as Slack sends it over the WebSocket. */
export interface Envelope {
  type: "hello" | "disconnect" | "events_api" | "interactive" | "slash_commands" | string;
  envelope_id?: string;
  reason?: string;
  payload?: { event?: Record<string, unknown>; [k: string]: unknown };
  retry_attempt?: number;
}

export interface SocketHandlers {
  onEvent(event: Record<string, unknown>, envelope: Envelope): void | Promise<void>;
  /** Answer a slash command; the result goes back inside the acknowledgement. */
  onSlashCommand?(payload: Record<string, unknown>): unknown | Promise<unknown>;
  /** Button clicks and other interactions; acknowledged first, handled after. */
  onInteractive?(payload: Record<string, unknown>): void | Promise<void>;
  log(line: string): void;
}

const SLASH_DEADLINE_MS = 2500; // Slack wants the ack within 3 seconds

/**
 * Socket Mode client on Bun's built-in WebSocket.
 *  - opens a URL with apps.connections.open (app-level token),
 *  - acknowledges every envelope at once (Slack retries unacked ones),
 *  - reconnects on `disconnect` messages and dropped sockets, with backoff.
 */
export class SocketModeClient {
  private ws: WebSocket | undefined;
  private stopped = false;
  private backoffMs = 1000;

  constructor(
    private readonly appClient: Slack,
    private readonly handlers: SocketHandlers,
  ) {}

  async start(): Promise<void> {
    while (!this.stopped) {
      try {
        await this.runOnce();
        this.backoffMs = 1000;
      } catch (err) {
        this.handlers.log(`socket: ${(err as Error).message}`);
        if ((err as { code?: string }).code && isFatalCode((err as { code: string }).code)) throw err;
      }
      if (this.stopped) break;
      await Bun.sleep(this.backoffMs);
      this.backoffMs = Math.min(this.backoffMs * 2, 60_000);
    }
  }

  stop(): void {
    this.stopped = true;
    this.ws?.close();
  }

  private async runOnce(): Promise<void> {
    const { url } = await this.appClient.call<{ url: string }>("apps.connections.open");
    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url);
      this.ws = ws;
      ws.onmessage = (msg) => {
        let env: Envelope;
        try {
          env = JSON.parse(String(msg.data)) as Envelope;
        } catch {
          return;
        }
        if (env.type === "slash_commands" && env.envelope_id && this.handlers.onSlashCommand) {
          // A slash command is answered in the ack itself, so the ack waits for the handler.
          const id = env.envelope_id;
          const answer = Promise.resolve(this.handlers.onSlashCommand(env.payload ?? {}));
          const deadline = Bun.sleep(SLASH_DEADLINE_MS).then(() => undefined);
          Promise.race([answer, deadline])
            .catch((err) => {
              this.handlers.log(`slash handler: ${(err as Error).message}`);
              return undefined;
            })
            .then((payload) => ws.send(JSON.stringify(payload ? { envelope_id: id, payload } : { envelope_id: id })));
          return;
        }
        if (env.envelope_id) ws.send(JSON.stringify({ envelope_id: env.envelope_id }));
        if (env.type === "hello") {
          this.handlers.log("socket: connected");
        } else if (env.type === "disconnect") {
          this.handlers.log(`socket: disconnect requested (${env.reason ?? "unknown"}), reconnecting`);
          ws.close();
        } else if (env.type === "interactive" && env.payload && this.handlers.onInteractive) {
          Promise.resolve(this.handlers.onInteractive(env.payload)).catch((err) =>
            this.handlers.log(`interaction handler: ${(err as Error).message}`),
          );
        } else if (env.type === "events_api" && env.payload?.event) {
          Promise.resolve(this.handlers.onEvent(env.payload.event, env)).catch((err) =>
            this.handlers.log(`event handler: ${(err as Error).message}`),
          );
        }
      };
      ws.onclose = () => resolve();
      ws.onerror = () => reject(new Error("websocket error"));
    });
  }
}

function isFatalCode(code: string): boolean {
  return ["invalid_auth", "not_authed", "token_revoked", "account_inactive", "missing_scope"].includes(code);
}
