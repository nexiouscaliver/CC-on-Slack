import { describe, expect, test } from "bun:test";
import { fromSlack } from "../src/slack.ts";

describe("fromSlack", () => {
  test("decodes the three entities, `&amp;` last", () => {
    expect(fromSlack("a &amp;&amp; b &gt; c &lt; d")).toBe("a && b > c < d");
    expect(fromSlack("&amp;lt;")).toBe("&lt;");
  });

  test("unwraps links, mail, channels and @here", () => {
    expect(fromSlack("see <https://example.com/a?b=1&amp;c=2|example.com/a>")).toBe("see https://example.com/a?b=1&c=2");
    expect(fromSlack("<http://x.io>")).toBe("http://x.io");
    expect(fromSlack("mail <mailto:a@b.co|a@b.co>")).toBe("mail a@b.co");
    expect(fromSlack("in <#C123ABC|general>")).toBe("in #general");
    expect(fromSlack("<!here> look")).toBe("@here look");
  });

  test("keeps user mentions and plain text", () => {
    expect(fromSlack("ask <@U0BF9MJLS0K> about it")).toBe("ask <@U0BF9MJLS0K> about it");
    expect(fromSlack("plain text, nothing to do")).toBe("plain text, nothing to do");
  });
});
