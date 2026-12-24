import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { connectionReport, readConnection, recordConnection } from "../src/connection.ts";
import { Slack } from "../src/slack.ts";
import { SocketModeClient } from "../src/socket.ts";
import { tempHome } from "./helpers.ts";

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

/** A server that completes the WebSocket handshake, says hello, then never answers again: a dead link. */
function deadServer(): { url: string; connections: () => number } {
  let n = 0;
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      data(socket, data) {
        const key = /sec-websocket-key: (.+)\r\n/i.exec(data.toString("latin1"))?.[1];
        if (!key) return; // a ping or close frame: stay silent
        n++;
        const accept = createHash("sha1").update(`${key.trim()}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
        socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
        const hello = Buffer.from('{"type":"hello"}');
        socket.write(Buffer.concat([Buffer.from([0x81, hello.length]), hello]));
      },
    },
  });
  stops.push(() => server.stop(true));
  return { url: `ws://127.0.0.1:${server.port}`, connections: () => n };
}

/** A server that has nothing to say but is alive: it answers pings. */
function quietServer(): { url: string; connections: () => number } {
  let n = 0;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (req, s) => (s.upgrade(req) ? undefined : new Response("no", { status: 400 })),
    websocket: {
      open(ws) {
        n++;
        ws.send('{"type":"hello"}');
      },
      message() {},
    },
  });
  stops.push(() => server.stop(true));
  return { url: `ws://127.0.0.1:${server.port}`, connections: () => n };
}

function client(url: string, timing: { pingMs: number; deadMs: number }) {
  const lines: string[] = [];
  let alive = 0;
  const slack = { call: async () => ({ url }) } as unknown as Slack;
  const c = new SocketModeClient(slack, { onEvent() {}, log: (l) => lines.push(l), onAlive: () => alive++ }, timing);
  stops.push(() => c.stop());
  void c.start();
  return { lines, alive: () => alive };
}

async function until(ok: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!ok() && Date.now() < end) await Bun.sleep(20);
}

describe("a connection that goes silent", () => {
  test("is dropped and opened again", async () => {
    const server = deadServer();
    const c = client(server.url, { pingMs: 50, deadMs: 200 });
    await until(() => server.connections() >= 2, 4000);
    expect(server.connections()).toBeGreaterThanOrEqual(2);
    expect(c.lines.some((l) => l.includes("no sign of life"))).toBe(true);
  });

  test("a quiet connection that answers pings is kept", async () => {
    const server = quietServer();
    const c = client(server.url, { pingMs: 50, deadMs: 300 });
    await Bun.sleep(1200);
    expect(server.connections()).toBe(1);
    expect(c.alive()).toBeGreaterThan(3);
    expect(c.lines).toEqual(["socket: connected"]);
  });
});

test("a Slack call that never answers gives up", async () => {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Promise<Response>(() => {}) });
  stops.push(() => server.stop(true));
  const slack = new Slack("x", `http://127.0.0.1:${server.port}`, 100);
  await expect(slack.call("apps.connections.open")).rejects.toThrow();
});

describe("what doctor says about the live connection", () => {
  test("live, silent and unknown", () => {
    const home = tempHome();
    try {
      expect(connectionReport(42)).toEqual({ ok: false, text: "unknown (the daemon has not reported a connection)" });
      recordConnection(42, 1_000_000);
      expect(readConnection()).toEqual({ pid: 42, lastHeard: 1_000_000 });
      expect(connectionReport(42, 1_020_000)).toEqual({ ok: true, text: "live (last heard from Slack 20s ago)" });
      expect(connectionReport(42, 1_300_000).ok).toBe(false);
      // Written by an earlier daemon: says nothing about this one.
      expect(connectionReport(43, 1_020_000).ok).toBe(false);
    } finally {
      home.cleanup();
    }
  });
});
