import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { attachmentNote, FILE_MAX_BYTES, MAX_FILES, pruneFiles, safeName, saveAttachments } from "../src/files.ts";
import { paths } from "../src/paths.ts";
import { isSlackFileUrl, SlackError } from "../src/slack.ts";
import { tempHome } from "./helpers.ts";

describe("safeName", () => {
  test("keeps one path segment and drops what could escape it", () => {
    expect(safeName("../../etc/passwd", "f")).toBe("passwd");
    expect(safeName("..hidden", "f")).toBe("hidden");
    expect(safeName("report (final).pdf", "f")).toBe("report (final).pdf");
    expect(safeName("a$b;c|d.txt", "f")).toBe("a_b_c_d.txt");
    expect(safeName("", "file-1")).toBe("file-1");
    expect(safeName(undefined, "file-2")).toBe("file-2");
  });
});

describe("isSlackFileUrl", () => {
  test("only https addresses on slack.com get the token", () => {
    expect(isSlackFileUrl("https://files.slack.com/files-pri/T1-F1/download/a.png")).toBe(true);
    expect(isSlackFileUrl("http://files.slack.com/x")).toBe(false);
    expect(isSlackFileUrl("https://evil.com/files.slack.com")).toBe(false);
    expect(isSlackFileUrl("https://slack.com.evil.com/x")).toBe(false);
    expect(isSlackFileUrl("not a url")).toBe(false);
  });
});

describe("saveAttachments", () => {
  let home: ReturnType<typeof tempHome>;
  beforeEach(() => {
    home = tempHome();
  });
  afterEach(() => home.cleanup());

  test("saves each file owner-only, under the message's folder", async () => {
    const saved = await saveAttachments([{ id: "F1", name: "notes.txt", url_private_download: "https://files.slack.com/a" }], "1700.5", async () => Buffer.from("hello"));
    expect(saved).toEqual([{ id: "F1", name: "notes.txt", path: join(paths.files, "1700.5", "notes.txt"), bytes: 5 }]);
    const path = saved[0]?.path as string;
    expect(readFileSync(path, "utf8")).toBe("hello");
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("a file it cannot fetch carries the reason, and the others still arrive", async () => {
    const saved = await saveAttachments(
      [
        { id: "F1", name: "big.zip", url_private_download: "https://files.slack.com/a", size: FILE_MAX_BYTES + 1 },
        { id: "F2", name: "ext.doc" },
        { id: "F3", name: "scoped.png", url_private_download: "https://files.slack.com/b" },
        { id: "F4", name: "ok.txt", url_private_download: "https://files.slack.com/c" },
      ],
      "1.0",
      async (url) => {
        if (url.endsWith("/b")) throw new SlackError("download", "missing_scope_files_read");
        return Buffer.from("x");
      },
    );
    expect(saved.map((f) => f.error ?? "ok")).toEqual([
      expect.stringContaining("larger than 25 MB"),
      expect.stringContaining("no download address"),
      expect.stringContaining("files:read"),
      "ok",
    ]);
  });

  test("an odd message ts never becomes a folder outside files/", async () => {
    const saved = await saveAttachments([{ id: "F1", name: "a.txt", url_private_download: "https://files.slack.com/a" }], "..", async () => Buffer.from("x"));
    expect(saved[0]?.path).toBe(join(paths.files, "unknown", "a.txt"));
  });

  test("two files with the same name do not overwrite each other", async () => {
    const saved = await saveAttachments(
      [
        { id: "F1", name: "a.txt", url_private_download: "https://files.slack.com/1" },
        { id: "F2", name: "a.txt", url_private_download: "https://files.slack.com/2" },
      ],
      "2.0",
      async (url) => Buffer.from(url),
    );
    expect(new Set(saved.map((f) => f.path)).size).toBe(2);
  });

  test(`only the first ${MAX_FILES} are downloaded`, async () => {
    const files = Array.from({ length: MAX_FILES + 2 }, (_, i) => ({ id: `F${i}`, name: `f${i}.txt`, url_private_download: "https://files.slack.com/x" }));
    const saved = await saveAttachments(files, "3.0", async () => Buffer.from("x"));
    expect(saved.filter((f) => f.path)).toHaveLength(MAX_FILES);
    expect(saved.at(-1)?.error).toContain(`first ${MAX_FILES}`);
  });

  test("the note tells the session where each file is", () => {
    const note = attachmentNote([
      { id: "F1", name: "a.txt", path: "/s/a.txt", bytes: 3 },
      { id: "F2", name: "b.zip", error: "larger than 25 MB" },
    ]);
    expect(note).toContain("- a.txt: /s/a.txt (3 bytes)");
    expect(note).toContain("- b.zip: not downloaded, larger than 25 MB");
    expect(attachmentNote([])).toBe("");
  });

  test("folders older than a week are removed", async () => {
    await saveAttachments([{ id: "F1", name: "old.txt", url_private_download: "https://files.slack.com/a" }], "4.0", async () => Buffer.from("x"));
    await saveAttachments([{ id: "F1", name: "new.txt", url_private_download: "https://files.slack.com/a" }], "5.0", async () => Buffer.from("x"));
    const old = join(paths.files, "4.0");
    const weekAgo = (Date.now() - 8 * 24 * 60 * 60_000) / 1000;
    utimesSync(old, weekAgo, weekAgo);
    pruneFiles();
    expect(existsSync(old)).toBe(false);
    expect(existsSync(join(paths.files, "5.0"))).toBe(true);
  });
});
