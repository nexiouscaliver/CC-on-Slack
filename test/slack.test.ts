import { describe, expect, test } from "bun:test";
import { fromSlack, noPing } from "../src/slack.ts";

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

  test("an auto-linked word stays the word the user typed", () => {
    expect(fromSlack("$ bash <http://deploy.sh|deploy.sh>")).toBe("$ bash deploy.sh");
    expect(fromSlack("$ curl <http://example.com|example.com>")).toBe("$ curl example.com");
    expect(fromSlack("<https://x.io/a|https://x.io/a>")).toBe("https://x.io/a");
  });

  test("noPing keeps text readable but stops mentions", () => {
    expect(noPing("hi <!here> and <@U1>")).toBe("hi <\u200b!here> and <\u200b@U1>");
    expect(noPing("a < b")).toBe("a < b");
  });

  test("keeps user mentions and plain text", () => {
    expect(fromSlack("ask <@U0BF9MJLS0K> about it")).toBe("ask <@U0BF9MJLS0K> about it");
    expect(fromSlack("plain text, nothing to do")).toBe("plain text, nothing to do");
  });
});
