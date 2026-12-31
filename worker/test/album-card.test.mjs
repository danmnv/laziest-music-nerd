import { test } from "node:test";
import assert from "node:assert/strict";
import { albumLinks, renderCard, tgLen } from "../src/album-card.mjs";

const links = albumLinks({ q: "artist%20record", apple: 'https://music.apple.com/?a=1&b="2"' });

test("oversized tracklists keep whole lines, the continuation and the service rows", () => {
  const lines = Array.from({ length: 2500 }, (_, i) => (i + 1) + ". Long title &amp; track 🎶");
  const html = renderCard({ body: "<b>Test</b>", lines, links, more: "https://t.me/bot?start=t_id" });
  assert.ok(tgLen(html) <= 32768);
  const match = html.match(/(\d+)\. Long title &amp; track 🎶<br><a href="https:\/\/t\.me\/bot\?start=t_id">… ещё (\d+)<\/a><\/blockquote><tg-button-row/);
  assert.equal(Number(match[1]) + Number(match[2]), lines.length);
  assert.ok(html.includes('style="success" url="https://music.apple.com/?a=1&amp;b=&quot;2&quot;">Apple Music'));
  assert.doesNotMatch(html, /style="primary"|undefined/);
});

test("an oversized description never splits emoji, HTML entities or tags", () => {
  const body = "<b>Test &lt;1&gt;</b>\n" + "🎶 &amp; ".repeat(12000);
  for (const rich of [true, false]) {
    const html = renderCard({ body, lines: [], links }, rich);
    assert.ok(tgLen(html) <= (rich ? 32768 : 4096));
    assert.ok(html.includes("Test &lt;1&gt;") && html.includes("…") && html.includes("Apple Music"));
    assert.doesNotMatch(html, /[\ud800-\udfff]|&(?!amp;|lt;|gt;|quot;)/u);
  }
});
