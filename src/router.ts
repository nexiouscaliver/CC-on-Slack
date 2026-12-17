import { slugify } from "./titles.ts";
import { THREAD_TTL_MS, type Listener } from "./registry.ts";

export type Route =
  | { kind: "deliver"; to: Listener; body: string; sticky?: boolean }
  | { kind: "ambiguous"; candidates: Listener[] }
  | { kind: "unaddressed-many"; candidates: Listener[] }
  | { kind: "nobody" };

// "name: text". The name may hold spaces ("Kleem Load:"), since phones capitalise and space words;
// a name that matches no session is left as ordinary text, so "Note to self: ..." is safe.
const ADDRESS = /^\s*@?([A-Za-z0-9][A-Za-z0-9 _-]{0,40}?)\s*:\s*([\s\S]*)$/;

/**
 * Decide which listening session gets a message. Pure: callers pass the
 * live listeners and the clock.
 *
 * 1. A reply in a thread a live session answered in goes back to that session.
 * 2. `name: text` goes to the one live session whose handle starts with `name`
 *    (an exact handle beats prefixes). Several matches: ambiguous.
 * 3. A `word:` that matches no handle is ordinary text ("Note: ...").
 * 4. No address: the only live session gets it.
 * 5. No address and several sessions: the one you talked to last, if that was
 *    within STICKY_MS and it is still listening; otherwise ask which.
 */
export const STICKY_MS = 30 * 60_000;

export interface LastTalked {
  sessionId: string;
  at: number; // epoch ms
}

export function route(text: string, threadTs: string | undefined, live: Listener[], now = Date.now(), last?: LastTalked): Route {
  const m = ADDRESS.exec(text);
  const token = m?.[1] ? slugify(m[1]) : "";

  if (threadTs) {
    const owner = live.find((l) => {
      const t = l.threads[threadTs];
      return t !== undefined && now - t < THREAD_TTL_MS;
    });
    if (owner) {
      const body = m && token && owner.handle.startsWith(token) ? (m[2] ?? "").trim() : text;
      return { kind: "deliver", to: owner, body };
    }
  }

  if (m && token) {
    const exact = live.filter((l) => l.handle === token);
    const matches = exact.length ? exact : live.filter((l) => l.handle.startsWith(token));
    if (matches.length === 1 && matches[0]) {
      return { kind: "deliver", to: matches[0], body: (m[2] ?? "").trim() };
    }
    if (matches.length > 1) return { kind: "ambiguous", candidates: matches };
  }

  if (live.length === 1 && live[0]) return { kind: "deliver", to: live[0], body: text };
  if (live.length > 1) {
    const recent = last && now - last.at < STICKY_MS ? live.find((l) => l.sessionId === last.sessionId) : undefined;
    if (recent) return { kind: "deliver", to: recent, body: text, sticky: true };
    return { kind: "unaddressed-many", candidates: live };
  }
  return { kind: "nobody" };
}
