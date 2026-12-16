import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { ACTIONS_CRON, dueActions } from "../src/actions-cron.mjs";
import worker from "../src/index.js";

const day = (d, h, m) => Date.UTC(2026, 11, d, h, m);

function harness(t, tick, config = {}) {
  let now = tick;
  t.mock.method(Date, "now", () => now);
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  t.after(() => db.close());
  const env = {
    CODE_REPO: "owner/scheduling-test", REVIEW_DISPATCH_TOKEN: "token-for-mock-only",
    DB: {
      prepare(sql) {
        return { bind(...args) {
          return {
            async first() { return db.prepare(sql).get(...args); },
            async run() { return { meta: { changes: db.prepare(sql).run(...args).changes } }; },
          };
        } };
      },
    },
  };
  const posts = [], calls = [];
  t.mock.method(globalThis, "fetch", async (url, opts) => {
    assert.match(url, /^https:\/\/api\.github\.com\/repos\/owner\/scheduling-test\/actions\/workflows\//);
    assert.equal(opts.redirect, "manual");
    calls.push(url);
    if (opts.method === "POST") {
      posts.push([url.split("/").at(-2), JSON.parse(opts.body)]);
      if (config.throwPost) throw new TypeError("socket closed after request");
      return new Response(null, { status: 204 });
    }
    if (url.includes("/runs?")) return Response.json({ workflow_runs: config.runs || [] });
    return Response.json({ state: config.state || "active" });
  });
  async function run(at, current = at) {
    now = current;
    const pending = [];
    await worker.scheduled({ cron: ACTIONS_CRON, scheduledTime: at }, env, { waitUntil: (p) => pending.push(p) });
    await Promise.all(pending);
  }
  return { run, posts, calls };
}

test("the five-minute ticks pick :13/:43 and 05:41 UTC, including the previous hour during catch-up", () => {
  assert.deepEqual(dueActions(day(16, 0, 10)), []);
  assert.deepEqual(dueActions(day(16, 5, 45)).map((x) => [x.workflow, x.slot]), [
    ["review-check.yml", day(16, 5, 43)], ["apple.yml", day(16, 5, 41)],
  ]);
  assert.equal(dueActions(day(16, 6, 5))[0].slot, day(16, 5, 43));
  assert.ok(dueActions(day(16, 7, 45)).every((x) => x.workflow !== "apple.yml"));
});

test("concurrent and later ticks dispatch each workflow slot only once, on main", async (t) => {
  const tick = day(16, 5, 45);
  const h = harness(t, tick);
  await Promise.all([h.run(tick), h.run(tick)]);
  await h.run(day(16, 5, 50));
  assert.deepEqual(h.posts, [
    ["review-check.yml", { ref: "main", inputs: { mode: "run" } }],
    ["apple.yml", { ref: "main", inputs: {} }],
  ]);
  await h.run(day(16, 6, 15));
  assert.equal(h.posts.length, 3);
  await h.run(tick, day(16, 6, 15));
  assert.equal(h.posts.length, 3, "never replay an old tick after a newer one");
});

test("a queued manual run or disabled workflow postpones dispatch", async (t) => {
  const tick = day(16, 18, 15);
  const config = { runs: [{ status: "queued" }] };
  const h = harness(t, tick, config);
  await h.run(tick);
  config.runs = [];
  config.state = "disabled_manually";
  await h.run(day(16, 18, 20));
  assert.equal(h.posts.length, 0);
  config.state = "active";
  await h.run(day(16, 18, 25));
  assert.equal(h.posts.length, 1);
});

test("a successful manual or queued-before-cutover run already in the slot prevents another launch", async (t) => {
  const tick = day(16, 18, 15);
  const h = harness(t, tick, { runs: [{ status: "completed", conclusion: "success", created_at: new Date(day(16, 18, 14)).toISOString() }] });
  await h.run(tick);
  await h.run(day(16, 18, 20));
  assert.equal(h.posts.length, 0);
  assert.equal(h.calls.length, 2);
});

test("a lost POST response never causes another POST for that slot", async (t) => {
  const tick = day(16, 18, 15);
  const h = harness(t, tick, { throwPost: true });
  await h.run(tick);
  await h.run(day(16, 18, 20));
  assert.equal(h.posts.length, 1);
  await h.run(day(16, 18, 45));
  assert.equal(h.posts.length, 2);
});
