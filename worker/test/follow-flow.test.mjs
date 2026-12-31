// The follow feature end to end against an in-memory SQLite standing in for D1 and a fake Telegram.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.js";
import { finishYearEnd, renderYearEnd, yearEndReviewMatches } from "../src/year-end.mjs";
import { pack } from "../src/archive.mjs";
import { ce, EMOJI } from "../src/emoji.mjs";

const PACKED = process.env.PACKED === "1";

const OWNER = 1, OTHER = 2;
const ARCHIVE = [
  { id: "k", url: "https://tnd/kid-a", published: "2020-01-01", artist_name: "Radiohead", album: "Kid A", score: 10, genres: ["art rock"] },
  { id: "p", url: "https://tnd/pool", published: "2016-05-10", artist_name: "Radiohead", album: "A Moon Shaped Pool", score: 8, video_id: "vidvidvid01", genres: ["art rock"] },
  { id: "x", url: "https://tnd/x", published: "2011-01-01", artist_name: "Obscure", album: "Nothing", score: null },
];
const HOUNDS_EPISODE = "https://youtu.be/g4gMMIzwLO0?t=210";
let db, calls, env;

function d1(sqlite) {
  return {
    async batch(statements) {
      sqlite.exec("BEGIN");
      try {
        const out = statements.map((st) => st.runSync());
        sqlite.exec("COMMIT");
        return out;
      } catch (e) {
        sqlite.exec("ROLLBACK");
        throw e;
      }
    },
    prepare(sql) {
      let args = [];
      const st = {
        bind(...a) { args = a; return st; },
        async first() { return sqlite.prepare(sql).get(...args) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        runSync() { return { meta: { changes: sqlite.prepare(sql).run(...args).changes } }; },
        async run() { return st.runSync(); },
      };
      return st;
    },
  };
}

const [KIDA, BENDS, OKNOTOK, PABLO, TKOL, LUNG, UNDATED, AMNESIAC] = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `0000000${n}-0000-4000-8000-000000000000`);
const FLOYD = "83d91898-7763-47d7-b03b-b92132375c47";
const FLOYD_REVIEW = { id: "endless", artist_name: "Pink Floyd", album: "The Endless River", published: "2014-11-14", score: 5 };
const FLOYD_GROUPS = [
  { id: "38b4c840-16ce-40fa-b7c0-a354b7c87178", title: "The Endless River", "first-release-date": "2014-11-07", "secondary-types": [] },
  { id: "90878b63-f639-3c8b-aefb-190bdf3d1790", title: "The Division Bell", "first-release-date": "1994-03-28", "secondary-types": [] },
  { id: "6a8f38c0-aad9-3615-bb6b-aa311f7c1cd3", title: "Live at Knebworth 1990", "first-release-date": "2003-05-29", "secondary-types": ["Live"] },
  { id: "df62e59f-048f-43dc-8844-5ee6b1c57645", title: "A Foot in the Door", "first-release-date": "2011-11-07", "secondary-types": ["Compilation"] },
].map((group) => ({ ...group, "primary-type": "Album" }));
const LINKIN = "f59c5520-5f46-4d2c-b2c4-822eabf53419";
const HYBRID_ALBUM = "b5b4bb4b-8ba5-3acf-88cb-4cae2699d8da";
const HYBRID_EP = "ea2c867d-ee9f-4d84-bea1-53cfab453aed";
const UNDERGROUND = "49abaf1e-b66c-3118-9cb6-cee53691b7df";
const LINKIN_LIVE = "4db1d241-d2db-3033-9f73-88331f2faee1";
let archiveRows;
let mbDown = false;
let mbPageDown = false;
let mbRetrySeconds = null;
let mbTimes;
let longBrief = null; // a brief too long for a photo's caption
let rtMoods = null; // the archive brief's mood guess for Kid A, when a test needs another
let rtAl = null; // the album as checked from Actions (data/albums.json), in Kid A's rt file
let rtYear;
let av = {};
let topU = null; // the site's u/ra.json (the owner's music-database table, lmn/aoty_top.py)
let pinnedNow = null; // what getChat says is pinned in a private chat
let freshAlbums = []; // albums Deezer lists for Radiohead on top of the old ones
let fetched = []; // every URL the Worker asked outside Telegram
let sendToTelegram; // optional fake response for sends

beforeEach(() => {
  sendToTelegram = null;
  mbDown = false;
  mbPageDown = false;
  mbRetrySeconds = null;
  mbTimes = [];
  archiveRows = ARCHIVE;
  longBrief = null;
  rtMoods = null;
  rtAl = null;
  rtYear = "2000";
  topU = null;
  av = {};
  pinnedNow = null;
  freshAlbums = [];
  db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../schema.sql", import.meta.url), "utf8"));
  db.prepare("INSERT INTO users (user_id, started_at) VALUES (?, ?)").run(OWNER, "2026-10-31");
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?)").run(`menu:${OWNER}`, "4"); // has the current keyboard
  calls = [];
  env = { DB: d1(db), WEBHOOK_SECRET: "w", ACTIONS_SECRET: "a", BOT_USERNAME: "bot", CHANNEL: "@chan", TELEGRAM_BOT_TOKEN: "t",
          DATA_URL: "https://data/reviews.json", SITE_URL: "https://site", OWNER_ID: String(OWNER) };
  fetched = [];
  globalThis.fetch = async (url, opts) => {
    if (!String(url).startsWith("https://api.telegram.org/")) fetched.push(String(url));
    if (String(url).startsWith("https://api.telegram.org/")) {
      const call = { method: String(url).split("/").pop(), ...JSON.parse(opts.body) };
      calls.push(call);
      if (sendToTelegram && ["sendPhoto", "sendRichMessage", "sendMessage", "editMessageText"].includes(call.method)) return sendToTelegram(call, opts.signal);
      if (String(url).endsWith("/getChat")) return new Response(JSON.stringify({ ok: true, result: pinnedNow ? { pinned_message: { message_id: pinnedNow } } : {} }));
      return new Response(JSON.stringify({ ok: true, result: { message_id: 500 + calls.length } }));
    }
    if (String(url).endsWith("state.json")) return new Response(JSON.stringify({ channel_pinned_id: 2 }));
    if (String(url).endsWith("list.json")) return new Response(JSON.stringify({ items: [] }));
    if (String(url).endsWith("reviews.json")) return new Response(JSON.stringify([{ id: "old1", artist_name: "Shame", artist: { mbid: "S" } }, { id: "rk", artist_name: "Radiohead", artist: { mbid: "R" } }]));
    // PACKED=1 runs every test here on the Worker's compact copy of the archive (archive.mjs), as in production;
    // without it the copy is missing and the Worker reads archive.json itself
    if (String(url).endsWith("archive.min.json")) return PACKED ? new Response(JSON.stringify(pack(archiveRows))) : new Response("not found", { status: 404 });
    if (String(url).endsWith("archive.json")) return new Response(JSON.stringify(archiveRows));
    if (String(url) === "https://site/rt/k.json") {
      return new Response(JSON.stringify({ crit: ["Metacritic 91", "Pitchfork 10/10"], sales: ["US #1", "UK #1"], wp_url: "https://en.wikipedia.org/wiki/Kid_A", video_id: "kidavideo01", bc: "https://radiohead.bandcamp.com/album/kid-a",
        brief: longBrief || "Radiohead уходят в электронику.", blurb: "Not shown when there is a brief.", moods: rtMoods || ["для работы за столом", "не то"],
        who: "британская рок-группа, четвёртый альбом", release_year: rtYear, ...(rtAl ? { al: rtAl } : {}) }));
    }
    if (String(url) === "https://site/av.json") return new Response(JSON.stringify(av));
    if (String(url) === "https://site/u/ra.json" && topU) return new Response(JSON.stringify(topU));
    if (String(url).startsWith("https://site/u/")) return new Response("not found", { status: 404 });
    if (String(url) === "https://site/wtb.json") return new Response(JSON.stringify([{ artist: "Radiohead", video_id: "uu8sC7YDOZg", date: "2017-04-17" }]));
    if (String(url) === "https://site/rt/p.json") {
      return new Response(JSON.stringify({ crit: [], sales: [], blurb: "Radiohead return & shine.", fav: ["DAYDREAMING", "TRUE LOVE WAITS"], fav_play: true,
        apple: "https://music.apple.com/us/album/a-moon-shaped-pool/5" }));
    }
    if (String(url) === "https://site/rt/hounds.json") return Response.json({
      brief: "Пересказ отдельного обзора.", series: { url: HOUNDS_EPISODE, text: "10/10 в выпуске про 1980-е" },
      release_year: "1985", al: { cv: "https://cdn/hounds.jpg", y: "2011" },
    });
    if (String(url).startsWith("https://site/rt/")) return new Response("not found", { status: 404 });
    if (String(url).startsWith("https://musicbrainz.org/")) {
      mbTimes.push(Date.now());
      if (mbDown || (mbPageDown && String(url).includes("offset=100"))) return new Response("busy", { status: 503 });
    }
    if (String(url).startsWith("https://musicbrainz.org/ws/2/artist?") && decodeURIComponent(String(url)).includes('artist:"Bilge Rat"')) {
      return new Response("busy", { status: 503 });
    }
    if (String(url).startsWith("https://musicbrainz.org/ws/2/release-group?query=") && decodeURIComponent(String(url)).includes('artistname:"Bilge Rat"')) {
      if (mbRetrySeconds != null) {
        const headers = { "Retry-After": String(mbRetrySeconds) };
        mbRetrySeconds = null;
        return new Response("busy", { status: 503, headers });
      }
      const rg = (title, name, id) => ({ id: "2b1384fe-d43e-42e1-9464-818beb9002cc", title, "first-release-date": "2018",
        "primary-type": "Album", "secondary-types": [], "artist-credit": [{ artist: { id, name } }] });
      return Response.json({ count: 2, "release-groups": [
        rg("Pal", "Bilge Rat", "2b1384fe-d43e-42e1-9464-818beb9002cc"), rg("Other artist", "Bilge Rat Tribute", "other"),
      ] });
    }
    if (String(url).startsWith("https://musicbrainz.org/ws/2/artist?") && decodeURIComponent(String(url)).includes('artist:"Pink Floyd"')) {
      return Response.json({ artists: [{ name: "Pink Floyd", id: FLOYD }] });
    }
    if (String(url).startsWith("https://musicbrainz.org/ws/2/artist?") && decodeURIComponent(String(url)).includes('artist:"Linkin Park"')) {
      return Response.json({ artists: [{ name: "Linkin Park", id: LINKIN }] });
    }
    if (String(url).startsWith(`https://musicbrainz.org/ws/2/release-group?artist=${LINKIN}&`)) {
      const rg = (id, title, date, type, secondary = []) =>
        ({ id, title, "first-release-date": date, "primary-type": type, "secondary-types": secondary });
      const groups = [
        rg(HYBRID_EP, "Hybrid Theory", "1999", "EP"),
        rg(HYBRID_ALBUM, "Hybrid Theory", "2000", "Album"),
        rg(UNDERGROUND, "Underground V2.0", "2002", "EP"),
        rg(LINKIN_LIVE, "Live in Texas", "2003", "Album", ["Live"]),
      ];
      return Response.json({ "release-group-count": groups.length, "release-groups": groups });
    }
    if (String(url).startsWith(`https://musicbrainz.org/ws/2/release-group/${HYBRID_EP}?`)) {
      return Response.json({ title: "Hybrid Theory", "primary-type": "EP", "first-release-date": "1999",
        "artist-credit": [{ name: "Linkin Park" }] });
    }
    if (String(url).startsWith(`https://musicbrainz.org/ws/2/release-group?artist=${FLOYD}&`)) {
      return Response.json({ "release-group-count": FLOYD_GROUPS.length, "release-groups": FLOYD_GROUPS });
    }
    if (String(url).startsWith("https://musicbrainz.org/ws/2/release-group?artist=R&") && String(url).includes("offset=100")) {
      return new Response(JSON.stringify({ "release-group-count": 101, "release-groups": [
        { id: AMNESIAC, title: "Amnesiac", "first-release-date": "2001-06-04", "primary-type": "Album", "secondary-types": [] }] }));
    }
    if (String(url).startsWith("https://musicbrainz.org/ws/2/release-group?artist=R&")) {
      const rg = (id, title, date, primary, second = []) => ({ id, title, "first-release-date": date, "primary-type": primary, "secondary-types": second });
      return new Response(JSON.stringify({ "release-group-count": 101, "release-groups": [
        rg(KIDA, "Kid A", "2000-10-02", "Album"),
        rg(BENDS, "The Bends", "1995-03-13", "Album"),
        rg(OKNOTOK, "OK Computer OKNOTOK 1997 2017", "2017-06-23", "Album", ["Compilation"]),
        rg(PABLO, "Pablo Honey", "1993-02-22", "Album"),
        rg(TKOL, "TKOL RMX 1234567", "2011-09-16", "Album", ["Remix"]),
        rg(LUNG, "My Iron Lung", "1994-09-26", "EP"),
        rg(UNDATED, "Bootleg", "", "Album"),
        ...Array.from({ length: 93 }, (_, i) => rg(`undated-${i}`, "Undated", "", "Album"))] }));
    }
    if (String(url).startsWith(`https://musicbrainz.org/ws/2/release-group/${BENDS}?inc=artist-credits`)) {
      return new Response(JSON.stringify({ id: BENDS, title: "The Bends", "first-release-date": "1995-03-13", "primary-type": "Album", "secondary-types": [],
        "artist-credit": [{ name: "Radiohead" }] }));
    }
    if (String(url).startsWith("https://api.deezer.com/search/album?") && decodeURIComponent(String(url)).includes("Hybrid Theory")) {
      return Response.json({ data: [{ id: 79, title: "Hybrid Theory", artist: { name: "Linkin Park" },
        record_type: "album", cover_xl: "https://cdn/studio-hybrid.jpg" }] });
    }
    if (String(url).startsWith("https://api.deezer.com/search/album?q=bilge%20rat&")) {
      return Response.json({ data: [{ id: 71, title: "Pal", artist: { name: "Bilge Rat" }, record_type: "album" }] });
    }
    if (String(url).startsWith("https://api.deezer.com/search/album?q=pink%20floyd&")) {
      return Response.json({ data: [
        { id: 50, title: "Wish You Were Here 50", artist: { name: "Pink Floyd" }, record_type: "album" },
        { id: 51, title: "Live at Knebworth 1990", artist: { name: "Pink Floyd" }, record_type: "album" },
      ] });
    }
    if (String(url).startsWith("https://api.deezer.com/search/album") && String(url).includes("nothing")) return new Response(JSON.stringify({ data: [] }));
    if (String(url).startsWith("https://api.deezer.com/search/album") && String(url).toLowerCase().includes("bends")) {
      return new Response(JSON.stringify({ data: [{ id: 20, title: "The Bends", artist: { name: "Radiohead" }, record_type: "album", cover_xl: "https://cdn/bends.jpg", nb_tracks: 12, link: "https://www.deezer.com/album/20" }] }));
    }
    if (String(url).startsWith("https://api.deezer.com/search/artist")) return new Response(JSON.stringify({ data: [{ id: 399, name: "Radiohead" }] }));
    if (String(url).startsWith("https://api.deezer.com/artist/399/albums")) {
      return new Response(JSON.stringify({ data: [...freshAlbums,
        { id: 9, title: "Kid A (Remastered)", release_date: "2000-10-02", record_type: "album" },
        { id: 20, title: "The Bends", release_date: "1995-03-13", record_type: "album" },
        { id: 21, title: "The Bends (Collector's Edition)", release_date: "2009-03-24", record_type: "album" },
        { id: 22, title: "OK Computer OKNOTOK 1997 2017", release_date: "2017-06-23", record_type: "album" },
        { id: 23, title: "Creep", release_date: "1992-09-21", record_type: "single" }] }));
    }
    if (String(url).startsWith("https://api.deezer.com/album/9/tracks")) {
      return new Response(JSON.stringify({ data: [
        { title: "Everything in Its Right Place", rank: 700, preview: "https://cdn/p1.mp3", artist: { name: "Radiohead" } },
        { title: "Kid A", rank: 500, preview: "https://cdn/p2.mp3", artist: { name: "Radiohead" } },
        { title: "Idioteque", rank: 900, preview: "https://cdn/p3.mp3", artist: { name: "Radiohead" } },
        { title: "Motion Picture Soundtrack", rank: 100, preview: "https://cdn/p4.mp3", artist: { name: "Radiohead" } },
        { title: "No Preview", rank: 999, preview: "", artist: { name: "Radiohead" } }] }));
    }
    if (String(url).startsWith("https://api.deezer.com/album/20/tracks")) {
      return new Response(JSON.stringify({ data: [{ title: "Fake Plastic Trees", rank: 800, preview: "https://cdn/b1.mp3", artist: { name: "Radiohead" } }] }));
    }
    if (String(url) === "https://api.deezer.com/album/30") {
      return new Response(JSON.stringify({ id: 30, title: "Wall of Eyes", artist: { name: "Radiohead" }, release_date: "2026-11-02", nb_tracks: 8,
        tracks: { data: [{ title: "First & Last", duration: 98 }] },
        duration: 2700, record_type: "album", genres: { data: [{ name: "Alternative" }] }, cover_xl: "https://cdn/woe.jpg" }));
    }
    if (String(url).startsWith("https://api.deezer.com/album/20")) {
      return new Response(JSON.stringify({ id: 20, title: "The Bends", artist: { name: "Radiohead" }, release_date: "1995-03-13", nb_tracks: 12,
        duration: 2928, record_type: "album", genres: { data: [{ name: "Alternative" }] }, cover_xl: "https://cdn/bends.jpg", link: "https://www.deezer.com/album/20" }));
    }
    if (String(url).startsWith("https://en.wikipedia.org/w/api.php") && String(url).includes("action=parse")) {
      const q = new URL(url).searchParams;
      if (q.get("page") === "Madonna") return Response.json({ parse: {
        title: "Madonna", revid: 81, sections: [{ line: "Discography", index: "20" }],
      } });
      if (q.get("oldid") === "81" && q.get("section") === "20") return Response.json({ parse: { wikitext: `
== Discography ==
{{Main|Madonna albums discography|Madonna singles discography}}
* ''[[Ray of Light]]'' (1998)
* ''[[Like a Virgin (album)|Like a Virgin]]'' (1984)
` } });
      if (q.get("page") === "Madonna albums discography") return Response.json({ parse: {
        title: "Madonna albums discography", revid: 82, sections: [{ line: "Studio albums", index: "2" }, { line: "Live albums", index: "3" }],
      } });
      if (q.get("oldid") === "82" && q.get("section") === "2") return Response.json({ parse: { wikitext: `
===Studio albums===
{| class="wikitable"
|-
! scope="row"| ''[[Ray of Light]]''
|
* Released: February 22, 1998<ref>Published in 2024</ref>
|-
! scope="row"| ''[[Like a Virgin (album)|Like a Virgin]]''
|
* Released: November 12, {{start date|1984|11|12}}
|}
====Live albums====
{| class="wikitable"
|-
! scope="row"| ''[[Live in Detroit]]''
|
* Released: 2024
|}
` } });
      if (q.get("page") === "Pink Floyd") return Response.json({ parse: {
        title: "Pink Floyd", revid: 42, sections: [{ line: "Discography", index: "10" }],
      } });
      if (q.get("oldid") === "42" && q.get("section") === "10") return Response.json({ parse: { wikitext: `
== Discography ==
'''Studio albums'''
* ''[[The Dark Side of the Moon]]'' (1973)
* ''[[Wish You Were Here (Pink Floyd album)|Wish You Were Here]]'' (1975)
* ''[[The Division Bell]]'' (1994)
* ''[[The Endless River]]'' (2014)
'''Live albums'''
* ''[[Live at Knebworth 1990]]'' (2021)
'''Compilations'''
* ''[[Wish You Were Here 50]]'' (2025)
'''EPs'''
* ''[[1965: Their First Recordings]]'' (2015)
` } });
      return Response.json({ error: { code: "missingtitle" } });
    }
    if (String(url).startsWith("https://en.wikipedia.org/w/api.php") && String(url).includes("list=search")) {
      return new Response(JSON.stringify({ query: { search: [{ title: "Radiohead discography" }, { title: "The Bends" }] } }));
    }
    if (String(url).startsWith("https://en.wikipedia.org/w/api.php") && !String(url).includes("titles=The+Bends")) {
      return new Response(JSON.stringify({ query: { pages: [{ title: "Radiohead discography", revisions: [{ slots: { main: { content: "no infobox" } } }] }] } }));
    }
    if (String(url).startsWith("https://en.wikipedia.org/w/api.php")) {
      const text = "{{Infobox album\n| name = The Bends\n| type = studio\n| artist = [[Radiohead]]\n}}\n" +
        "{{Music ratings\n| rev1 = [[AllMusic]]\n| rev1score = {{Rating|5|5}}\n| rev2 = [[Pitchfork (website)|Pitchfork]]\n| rev2score = 10/10\n| rev3 = Some Blog\n| rev3score = 9/10\n}}\n" +
        "{{Album chart|Billboard200|88}}\n{{Album chart|UK2|4}}\n" +
        "{{Certification Table Entry|region=United Kingdom|award=Platinum|number=4}}\n{{Certification Table Entry|region=United Kingdom|award=Platinum|number=4}}\n";
      return new Response(JSON.stringify({ query: { pages: [{ index: 1, title: "The Bends", revisions: [{ slots: { main: { content: text } } }] }] } }));
    }
    if (String(url).startsWith("https://api.deezer.com/search/album")) {
      return new Response(JSON.stringify({ data: [
        { id: 9, title: "Kid A (Remastered)", artist: { id: 399, name: "Radiohead" }, cover_xl: "https://cdn/kida.jpg", nb_tracks: 10, link: "https://www.deezer.com/album/9" }] }));
    }
    if (String(url).startsWith("https://api.deezer.com/album/9")) return new Response(JSON.stringify({ id: 9, title: "Kid A (Remastered)", artist: { name: "Radiohead" }, duration: 2994, release_date: "2000-10-02",
      tracks: { data: [{ title: "Everything in Its Right Place", duration: 251 }, { title: "Kid A", duration: 284 }] } }));
    if (String(url).startsWith("https://itunes.apple.com/search")) {
      return new Response(JSON.stringify({ results: String(url).includes("Kid%20A") ? [
        { artistName: "Radiohead", collectionName: "Kid A - Single", collectionViewUrl: "https://music.apple.com/us/album/kid-a-single/2?uo=4" },
        { artistName: "Radiohead", collectionName: "Kid A", collectionViewUrl: "https://music.apple.com/us/album/kid-a/1?uo=4" }] : [] }));
    }
    throw new Error("unexpected fetch " + url);
  };
});

async function tgUpdate(update, app = worker) {
  const waits = [];
  const res = await app.fetch(new Request("https://w/tg", { method: "POST", headers: { "X-Telegram-Bot-Api-Secret-Token": "w" }, body: JSON.stringify(update) }),
    env, { waitUntil: (p) => waits.push(p) });
  await Promise.all(waits);
  return res;
}
const press = (uid, data, message_id = 77) => tgUpdate({ callback_query: { id: "q", from: { id: uid }, data, message: { message_id } } });
const say = (uid, text, app) => tgUpdate({ message: { chat: { type: "private" }, from: { id: uid }, text } }, app);
async function newReviews(reviews) {
  const r = await worker.fetch(new Request("https://w/api/new-reviews", { method: "POST", headers: { Authorization: "Bearer a" }, body: JSON.stringify({ reviews }) }),
    env, { waitUntil() {} });
  return r.json();
}
const card = (id, mbid = "H", msg = 123) => ({ id, artist_name: "HMLTD", mbid, album: "FANGS " + id, score: "🟡 5/10", msg });
const answers = () => calls.filter((c) => c.method === "answerCallbackQuery");

// Inspect the actual sendRichMessage payload. Read line breaks as newlines in prose assertions.
function cardBody(c) {
  assert.equal(c.method, "sendRichMessage");
  return c.rich_message.html.replace(/^<img src="tg:\/\/photo\?id=cover"\/>/, "")
    .replace(/^<p>/, "").replace("</p>", "").replaceAll("<br>", "\n");
}

function cardLinks(c) {
  return [...c.rich_message.html.matchAll(/<tg-button type="url"(?: style="\w+")? url="([^"]+)">([^<]+)<\/tg-button>/g)]
    .map((m) => [m[2], m[1].replace(/&amp;/g, "&")]);
}

test("follow from a card, hear about the next review once, with a link to the channel post", async () => {
  await newReviews([card("r1")]);                     // the card goes out; nobody follows yet
  await press(OWNER, "f:r1");
  assert.match(answers().at(-1).text, /Ты следишь за HMLTD/);
  assert.ok(calls.some((c) => c.method === "sendMessage" && c.chat_id === OWNER && /Мои артисты/.test(c.text)), "first follow explains the list");
  calls = [];
  assert.deepEqual(await newReviews([card("r2", "H", 124)]), { ok: true, sent: 1, pending: [] });
  const dm = calls.find((c) => c.method === "sendMessage");
  assert.equal(dm.chat_id, OWNER);
  assert.match(dm.text, /Новый обзор: <b>HMLTD — FANGS r2<\/b>, 🟡 5\/10/);
  assert.equal(dm.reply_markup.inline_keyboard[0][0].url, "https://t.me/chan/124");
  assert.equal(dm.disable_notification, undefined);
  assert.deepEqual(await newReviews([card("r2", "H", 124)]), { ok: true, sent: 0, pending: [] }, "a retry doesn't message twice");
});

test("another artist with the same name (different MusicBrainz ID) is not announced", async () => {
  await newReviews([card("r1", "H")]);
  await press(OWNER, "f:r1");
  assert.equal((await newReviews([card("r2", "OTHER")])).sent, 0);
  assert.equal((await newReviews([card("r3", null)])).sent, 1, "without an ID on one side the name decides");
});

test("a second press stops following; older cards are found in reviews.json", async () => {
  await press(OWNER, "f:old1");
  assert.match(answers().at(-1).text, /Ты следишь за Shame/);
  await press(OWNER, "f:old1");
  assert.match(answers().at(-1).text, /Больше не следишь за Shame/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM follows").get().n, 0);
});

test("someone who never started the bot is sent to it, and the follow is made there", async () => {
  await newReviews([card("r1")]);
  await press(OTHER, "f:r1");
  assert.equal(answers().at(-1).url, "https://t.me/bot?start=follow_r1");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM follows").get().n, 0);
  await say(OTHER, "/start follow_r1");
  await say(OTHER, "/start follow_r1"); // starting again keeps the follow
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM follows WHERE user_id=?").get(OTHER).n, 1);
  assert.equal((await newReviews([card("r2")])).sent, 1);
});

test("the list in the private chat, and unfollowing from it", async () => {
  await newReviews([card("r1")]);
  await press(OWNER, "f:r1");
  await press(OWNER, "f:old1");
  calls = [];
  await say(OWNER, "🔔 Мои артисты");
  const list = calls.find((c) => c.method === "sendMessage");
  assert.match(list.text, /HMLTD[\s\S]*Shame/);
  const btn = list.reply_markup.inline_keyboard[0][0];
  assert.equal(btn.text, "✗ HMLTD");
  await press(OWNER, btn.callback_data, 900);
  const edit = calls.find((c) => c.method === "editMessageText" && c.message_id === 900);
  assert.doesNotMatch(edit.text, /HMLTD/);
  assert.match(edit.text, /Shame/);
  await press(OTHER, btn.callback_data); // someone else's follow id does nothing
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM follows").get().n, 1);
});

test("/api/new-reviews needs the Actions secret", async () => {
  const r = await worker.fetch(new Request("https://w/api/new-reviews", { method: "POST", body: "{}" }), env, { waitUntil() {} });
  assert.equal(r.status, 403);
});

test("typing a name in the private chat searches Fantano's archive", async () => {
  await say(OWNER, "radiohead");
  const list = calls.find((c) => c.method === "sendMessage");
  assert.equal(list.text, "Radiohead — 2 обзора Фантано:");
  assert.deepEqual(list.reply_markup.inline_keyboard.map((r) => r[0].callback_data || r[0].url), ["a:k", "a:p", "da:k", "https://youtu.be/uu8sC7YDOZg"]);
  assert.equal(list.reply_markup.inline_keyboard[0][0].text, "🟢 10/10 · Kid A · обзор 2020");
  calls = [];
  await press(OWNER, "ar:p"); // "Все обзоры артиста" on any of their cards
  assert.equal(calls.find((c) => c.method === "sendMessage").text, "Radiohead — 2 обзора Фантано:");
  calls = [];
  await say(OWNER, "nothing like this");
  assert.match(calls[0].text, /Не нашёл обзора Фантано/);
});

test("the channel and bot use the same primary, direct and search rows", async () => {
  env.SITE_LIVE = "1";
  await say(OWNER, "kid a");
  const c = calls.find((x) => x.method === "sendRichMessage");
  assert.match(cardBody(c), /^<b>Radiohead — Kid A<\/b>/); // the title itself is text: a link's text can't be copied
  const { html, media } = c.rich_message;
  assert.deepEqual(media, [{ id: "cover", media: { type: "photo", media: "https://cdn/kida.jpg" } }]);
  assert.ok(html.startsWith('<img src="tg://photo?id=cover"/><p><b>Radiohead — Kid A</b>'));
  assert.ok(html.includes("<br><br><b>Кто:</b>"));
  assert.ok(html.includes("</p><blockquote expandable>"));
  assert.ok(html.includes('</blockquote><tg-button-row align="center">'));
  const rows = [...html.matchAll(/<tg-button-row align="center">(.*?)<\/tg-button-row>/g)].map(m => m[1]);
  assert.deepEqual(rows.map(row => row.split("<tg-button ").length - 1), [2, 3, 3]);
  assert.equal(rows[0], '<tg-button type="url" style="primary" url="https://youtu.be/kidavideo01">▶️ Обзор Фантано</tg-button>' +
    '<tg-button type="url" style="primary" url="https://site/r/k.html">🌐 На нашем сайте</tg-button>');
  assert.equal(rows[1].match(/style="success"/g).length, 3);
  assert.equal(rows[2].match(/🔎 /g).length, 3);
  assert.doesNotMatch(rows[2], /style=/);
  assert.ok(c.reply_markup.inline_keyboard.flat().every(b => b.callback_data && !b.url));
});

test("10/10 search lists separate reviews, then each decade, with a CLASSIC list at the end", async () => {
  const { default: isolatedWorker } = await import("../src/index.js?ten-reviews");
  archiveRows = [
    ...ARCHIVE,
    { id: "zappa", artist_name: "Frank Zappa", album: "Hot Rats", published: "2011-12-28", score: 10 },
    { id: "ten-hot-rats", artist_name: "Frank Zappa", album: "Hot Rats", published: "2022-12-06", score: 10 },
    { id: "hounds", artist_name: "Kate Bush", album: "Hounds of Love", published: "2014-01-01", classic: true },
    { id: "ram", artist_name: "Paul & Linda McCartney", album: "Ram", published: "2026-01-09", classic: true, guest: true },
    { id: "notgood", artist_name: "Various Artists", album: "Minions", published: "2022-07-05", classic: true, not_good: true },
    { id: "single", artist_name: "Solo", album: "Only a Song", published: "2026-11-25", score: 10, track: true },
  ];
  await say(OWNER, "10/10", isolatedWorker);
  const messages = calls.filter((c) => c.method === "sendMessage");
  assert.equal(messages.length, 1);
  const [list] = messages;
  const sections = [...list.text.matchAll(/<b>(.*?)<\/b>/g)].map((m) => m[1]);
  assert.ok(list.text.startsWith(`${ce(env, "banger")} <b>10/10 у Фантано</b>\n<i>26 альбомов</i>`));
  assert.deepEqual(sections, ["10/10 у Фантано", "Отдельные обзоры", "These Albums Are 10s"]);
  assert.deepEqual([...list.text.matchAll(/<i>(\d{4}-е)<\/i>/g)].map((m) => m[1]),
    ["1960-е", "1970-е", "1980-е", "1990-е", "2000-е"]);
  const links = [...list.text.matchAll(/start=a_([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(links.slice(0, 4), ["k", "zappa", "ten-highway-61", "ten-black-saint"]);
  assert.equal(links.length, 26);
  assert.ok(links.includes("hounds"));
  assert.ok(!links.includes("ten-hot-rats") && !links.includes("single"));
  assert.deepEqual(list.reply_markup.inline_keyboard, [[{
    text: "CLASSIC", callback_data: "classics", icon_custom_emoji_id: EMOJI.adore[0],
  }]]);
  assert.ok(!fetched.some((url) => /api\.deezer\.com|\/av\.json/.test(url)));

  calls = [];
  await tgUpdate({ callback_query: { id: "q", from: { id: OWNER }, data: "classics", message: list } }, isolatedWorker);
  const classics = calls.find((c) => c.method === "sendMessage");
  assert.ok(classics.text.startsWith(`${ce(env, "adore")} <b>Альбомы CLASSIC</b>\n<i>2 альбома · по году обзора</i>`));
  assert.deepEqual([...classics.text.matchAll(/<b>(\d{4})<\/b>/g)].map((m) => m[1]), ["2026", "2014"]);
  assert.deepEqual([...classics.text.matchAll(/start=a_([^"]+)"/g)].map((m) => m[1]), ["ram", "hounds"]);
  assert.match(classics.text, /Paul &amp; Linda McCartney — Ram<\/a> <i>· гостевой обзор<\/i>/);

  calls = [];
  await say(OWNER, "/start a_ten-abbey-road", isolatedWorker);
  assert.match(cardBody(calls.find((c) => c.method === "sendRichMessage")), /The Beatles — Abbey Road/);
});

test("the score list keeps working when the API refuses the pack or custom emoji are off", async () => {
  sendToTelegram = (call) => {
    const hasPack = call.text.includes("<tg-emoji") || call.reply_markup.inline_keyboard.flat().some((b) => b.icon_custom_emoji_id);
    return Response.json(hasPack ? { ok: false, error_code: 400, description: "custom emoji refused" } :
      { ok: true, result: { message_id: 42 } });
  };
  await say(OWNER, "10/10");
  const messages = calls.filter((c) => c.method === "sendMessage");
  assert.equal(messages.length, 2);
  assert.ok(messages[0].text.startsWith(ce(env, "banger")));
  assert.ok(messages[1].text.startsWith("🤘 <b>10/10 у Фантано</b>"));
  assert.deepEqual(messages[1].reply_markup.inline_keyboard, [[{ text: "CLASSIC", callback_data: "classics" }]]);
  env.CUSTOM_EMOJI = "0";
  calls = [];
  await say(OWNER, "10/10");
  const plain = calls.filter((c) => c.method === "sendMessage");
  assert.equal(plain.length, 1);
  assert.equal(plain[0].text, messages[1].text);
  assert.deepEqual(plain[0].reply_markup, messages[1].reply_markup);
});

test("a classic album links its episode from the score, followed by CLASSIC", async () => {
  const { default: isolatedWorker } = await import("../src/index.js?classic-score");
  const archive = [...ARCHIVE, { id: "hounds", url: "https://tnd/hounds", published: "2015-05-01",
    artist_name: "Kate Bush", album: "Hounds of Love", classic: true, video_id: "wuE3plpz5Ho" }];
  const fetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (String(url).endsWith("/archive.min.json") && PACKED) return Response.json(pack(archive));
    if (String(url).endsWith("/archive.json")) return Response.json(archive);
    return fetch(url, opts);
  };
  await say(OWNER, "hounds of love", isolatedWorker);
  const card = calls.find((c) => c.method === "sendRichMessage");
  assert.ok(card);
  assert.match(cardBody(card), /^<b>Kate Bush — Hounds of Love<\/b> \(1985\)/);
  assert.equal(cardBody(card).split("\n")[1], `🟢 <a href="${HOUNDS_EPISODE}">10/10</a> · CLASSIC`);
  assert.equal(cardBody(card).split(HOUNDS_EPISODE).length, 2);
  assert.deepEqual(cardLinks(card)[0], ["▶️ Обзор Фантано", "https://youtu.be/wuE3plpz5Ho"]);
  assert.match(cardBody(card), /<b>Обзор:<\/b> Пересказ отдельного обзора\./);
});

test("one hit is sent as a full card: cover, length, links, marks and follow", async () => {
  await say(OWNER, "kid a");
  const c = calls.find((x) => x.method === "sendRichMessage");
  assert.equal(c.rich_message.media[0].media.media, "https://cdn/kida.jpg");
  assert.match(cardBody(c), /<b>Radiohead — Kid A<\/b> \(2000\)\n🟢 10\/10 · art rock · 10 треков · 50 мин · 2-й из 2 обзоров артиста\n\n<b>Кто:<\/b> британская рок-группа, четвёртый альбом\n<b>Обзор:<\/b> Radiohead уходят в электронику\.\n/);
  assert.doesNotMatch(cardBody(c), /Not shown/); // the archive's brief (lmn/briefs.py) replaces Fantano's line
  // paragraphs: title and score, Fantano's words, the critics, when to listen (owner, 2026-11-01: one block read as glued)
  assert.match(cardBody(c), /электронику\.\n\n<b>Критики:<\/b> Metacritic 91 · Pitchfork 10\/10\nЧарты и продажи: US #1 · UK #1\n\n<b>Вайб для:<\/b>/);
  assert.match(cardBody(c), /<blockquote expandable><b>Треклист<\/b>\n1\. Everything in Its Right Place 4:11\n2\. Kid A 4:44<\/blockquote><tg-button-row/);
  const btns = c.reply_markup.inline_keyboard.flat();
  // Personal actions remain on the keyboard below the message.
  assert.ok(btns.every((b) => !b.url));
  const links = cardLinks(c);
  // the archive has no video id for it, the site's per-review file has (from the video's page)
  assert.deepEqual(links[0], ["▶️ Обзор Фантано", "https://youtu.be/kidavideo01"]);
  assert.ok(!links.some(([t]) => t === "Все платформы" || /Google/.test(t))); // not in the bot (owner, 2026-11-02); the site keeps it
  assert.ok(links.some(([t, u]) => t === "Bandcamp" && u === "https://radiohead.bandcamp.com/album/kid-a")); // Fantano's "Listen:" link
  assert.ok(links.some(([t, u]) => t === "🔎 YouTube Music" && u === "https://music.youtube.com/search?q=Radiohead%20Kid%20A"));
  // the exact album on Apple Music, not the single of the same name; SoundCloud only as a search
  assert.ok(links.some(([t, u]) => t === "Apple Music" && u === "https://music.apple.com/us/album/kid-a/1"));
  assert.ok(links.some(([t, u]) => t === "🔎 SoundCloud" && u === "https://soundcloud.com/search?q=Radiohead%20Kid%20A"));
  // the archive brief's mood guess: the channel card's vote, «другое» opens all four
  // «Вайб для» instead of «Когда слушать» (owner, 2026-11-02); the stored words stay
  // «для работы за столом» and «фоном» are one: «фоном для работы»
  assert.match(cardBody(c), /\n<b>Вайб для:<\/b> фона за работой <i>\(догадка ИИ, поправь кнопками\)<\/i>/);
  assert.ok(btns.some((b) => b.text === "для фона за работой: да" && b.callback_data === "w:k:14:y")); // MOODS index
  assert.ok(btns.some((b) => b.text === "Вайб: другое" && b.callback_data === "mq:k"));
  assert.ok(!btns.some((b) => b.text === "✨ Вайб для чего?"));
  await press(OWNER, "w:k:14:y");
  assert.deepEqual({ ...db.prepare("SELECT review_id, mood, vote FROM mood_votes").get() }, { review_id: "k", mood: "фоном для работы", vote: "y" });
  assert.ok(links.some(([t, u]) => t === "🔎 AOTY" && u === "https://www.albumoftheyear.org/search/?q=Radiohead%20Kid%20A"));
  assert.ok(btns.some((b) => b.callback_data === "m:k:done"));
  assert.ok(btns.some((b) => b.callback_data === "f:k"));
  assert.ok(btns.some((b) => b.text === "💿 Альбомы артиста" && b.callback_data === "da:k"));
  await press(OWNER, "f:k"); // an old review the bot never posted a card for
  assert.match(answers().at(-1).text, /Ты следишь за Radiohead/);
});

test("an edition year does not appear as the album year", async () => {
  rtYear = undefined;
  rtAl = { cv: "https://cdn/kida.jpg", y: "2017", t: [["Kid A", 284]] };
  await say(OWNER, "kid a");
  const card = calls.find((x) => x.method === "sendRichMessage");
  assert.match(cardBody(card), /^<b>Radiohead — Kid A<\/b>\n/);
  assert.notEqual(card.rich_message.media[0].media.media, null);
  assert.doesNotMatch(cardBody(card), /2017/);
  calls = [];
  await say(OWNER, "/start t_k");
  const tracklist = calls.find((x) => x.method === "sendMessage");
  assert.match(tracklist.text, /Kid A 4:44/);
  assert.doesNotMatch(tracklist.text, /вышел/);
});

test("an album Actions found no album for (or only a single) is not searched live: no single's cover (2026-11-10)", async () => {
  rtAl = { miss: 1 };
  await say(OWNER, "kid a");
  assert.ok(!fetched.some((u) => u.startsWith("https://api.deezer.com/")));
  const c = calls.find((x) => x.method === "sendRichMessage");
  assert.ok(c && !/Треклист|<img/.test(cardBody(c)) && !c.rich_message.media);
});

test("the checked album includes all 60 tracks and old tracklist links keep working", async () => {
  rtAl = { cv: "https://caa/kida.jpg", y: "2000", min: 50, t: Array.from({ length: 60 }, (_, i) => [`Track number ${i + 1} with a long title`, 200]) };
  await say(OWNER, "kid a");
  assert.ok(!fetched.some((u) => u.startsWith("https://api.deezer.com/search/album"))); // no live search
  const c = calls.find((x) => x.method === "sendRichMessage");
  assert.equal(c.rich_message.media[0].media.media, "https://caa/kida.jpg");
  // «Кто» and «Обзор» in one paragraph (owner, 2026-11-08)
  assert.match(cardBody(c), /\n\n<b>Кто:<\/b> британская рок-группа, четвёртый альбом\n<b>Обзор:<\/b> Radiohead уходят/);
  assert.match(cardBody(c), /\n60\. Track number 60 with a long title 3:20<\/blockquote>/);
  assert.doesNotMatch(cardBody(c), /… ещё/);
  calls = [];
  await say(OWNER, "/start t_k"); // the link: the whole tracklist, nothing else
  const t = calls.find((x) => x.method === "sendMessage");
  assert.match(t.text, /^<b>Radiohead — Kid A<\/b>\n🟢 10\/10 · art rock · вышел 2000 · 50 мин · 60 треков\n\n1\. Track number 1 with a long title 3:20\n/);
  assert.match(t.text, /\n60\. Track number 60 with a long title 3:20$/);
  assert.ok(!t.reply_markup);
});

test("«💿 Альбомы артиста» from the channel opens the bot for someone who never started it", async () => {
  await tgUpdate({ callback_query: { id: "q", from: { id: 777 }, data: "da:k" } });
  assert.equal(answers().at(-1).url, "https://t.me/bot?start=da_k");
  calls = [];
  await say(777, "/start da_k");
  assert.ok(calls.some((x) => x.method === "sendMessage" && /^Radiohead — альбомы/.test(x.text || "")));
});

test("a long description and tracklist fit under the actual cover", async () => {
  longBrief = "Очень длинное описание. ".repeat(45); // ~1100 characters
  await say(OWNER, "kid a");
  const c = calls.find((x) => x.method === "sendRichMessage");
  assert.equal(c.rich_message.media[0].media.media, "https://cdn/kida.jpg");
  assert.ok(cardBody(c).includes(longBrief));
  assert.match(cardBody(c), /1\. Everything in Its Right Place 4:11\n2\. Kid A 4:44<\/blockquote><tg-button-row/);
});

test("without a cover the rich card keeps the review and searches", async () => {
  await press(OWNER, "a:x");
  const c = calls.find((x) => x.method === "sendRichMessage");
  assert.match(cardBody(c), /⚪ без оценки · обзор 2011/);
  assert.ok(!c.rich_message.media && !c.rich_message.html.includes("<img"));
  assert.deepEqual(cardLinks(c).map(([t]) => t), ["Обзор Фантано", "🔎 YouTube Music", "🔎 SoundCloud", "🔎 AOTY"]);
});

test("an artist's albums without Fantano's review, and a card for one of them", async () => {
  await say(OWNER, "radiohead");
  const list = calls.find((c) => c.method === "sendMessage");
  assert.deepEqual(list.reply_markup.inline_keyboard.at(-2)[0], { text: "💿 Все альбомы артиста", callback_data: "da:k" });
  assert.deepEqual(list.reply_markup.inline_keyboard.at(-1)[0], { text: "🎬 Radiohead: от худшего к лучшему (2017)", url: "https://youtu.be/uu8sC7YDOZg" });
  calls = [];
  await press(OWNER, "da:k");
  const other = calls.find((c) => c.method === "sendMessage");
  assert.equal(other.text, "Radiohead — альбомы:");
  // the whole list, newest first by the first release's year (owner, 2026-11-03: the artist first, not Fantano): the
  // reviewed ones with their score open the review, the others their card; the undated one left out; the compilation
  // and the remixes wait behind their own button
  assert.deepEqual(other.reply_markup.inline_keyboard.map((r) => [r[0].text, r[0].callback_data || r[0].url]), [
    ["🟢 8/10 · A Moon Shaped Pool · обзор 2016", "a:p"],
    ["💿 Amnesiac · 2001", `mb:${AMNESIAC}`], // from the second page
    ["🟢 10/10 · Kid A · 2000", "a:k"], // MusicBrainz's year of the album, not the review's
    ["💿 The Bends · 1995", `mb:${BENDS}`],
    ["💿 Pablo Honey · 1993", `mb:${PABLO}`],
    ["EP (1)", "de:k"],
    ["Ещё: концертные, сборники, ремиксы (2)", "dx:k"],
    ["🎬 Radiohead: от худшего к лучшему (2017)", "https://youtu.be/uu8sC7YDOZg"]]);
  calls = [];
  await press(OWNER, "dx:k");
  const extra = calls.find((c) => c.method === "sendMessage");
  assert.equal(extra.text, "Radiohead — концертные, сборники, ремиксы и прочее:");
  assert.deepEqual(extra.reply_markup.inline_keyboard.map((r) => [r[0].text, r[0].callback_data]), [
    ["💿 OK Computer OKNOTOK 1997 2017 · 2017 · сборник", `mb:${OKNOTOK}`],
    ["💿 TKOL RMX 1234567 · 2011 · ремиксы", `mb:${TKOL}`]]);
  calls = [];
  await press(OWNER, "de:k");
  const ep = calls.find((c) => c.method === "sendMessage");
  assert.equal(ep.text, "Radiohead — EP:");
  assert.deepEqual(ep.reply_markup.inline_keyboard.flat(), [{ text: "💿 My Iron Lung · 1994 · EP", callback_data: `mb:${LUNG}` }]);
  calls = [];
  await press(OWNER, `mb:${BENDS}`);
  const c = calls.find((x) => x.method === "sendRichMessage");
  assert.equal(c.rich_message.media[0].media.media, "https://cdn/bends.jpg");
  assert.match(cardBody(c), new RegExp('^<b>Radiohead — The Bends</b> \\(1995\\)\n⚪ Фантано не обозревал · Alternative · 12 треков · 49 мин' +
    '\n\n<b>Критики:</b> Pitchfork 10/10 · AllMusic 5/5\nЧарты и продажи: US #88 · UK #4 · UK 4× Platinum<tg-button-row'));
  const btns = c.reply_markup.inline_keyboard.flat();
  assert.deepEqual(cardLinks(c).map(([t]) => t), ["Deezer", "🔎 YouTube Music", "🔎 SoundCloud", "🔎 AOTY"]);
  assert.ok(btns.some((b) => b.callback_data === "f:k"));
  calls = [];
  mbDown = true; // MusicBrainz busy: the card is made from the list button's title and year
  await tgUpdate({ callback_query: { id: "q", from: { id: OWNER }, data: `mb:${BENDS}`, message: { message_id: 78, text: other.text, reply_markup: other.reply_markup } } });
  assert.match(cardBody(calls.find((x) => x.method === "sendRichMessage")), /^<b>Radiohead — The Bends<\/b> \(1995\)\n⚪ Фантано не обозревал · Alternative · 12 треков/);
  mbDown = false;
  calls = [];
  await press(OWNER, "dz:9"); // a reviewed album opened from Deezer gets the usual card
  assert.match(cardBody(calls.find((x) => x.method === "sendRichMessage")), /^<b>Radiohead — Kid A<\/b>/);
  calls = [];
  // «💿 Альбомы артиста» on a card of an album without a review: the artist's name comes from the saved card
  db.prepare("INSERT INTO unreviewed (id, artist_name, album) VALUES ('dz77', 'Radiohead', 'The Bends')").run();
  await press(OWNER, "ua:dz77");
  assert.match(calls.find((x) => x.method === "sendMessage").text, /^Radiohead — альбомы:/);
});

test("artist discography keeps reviews and omits Deezer's unclassified albums during a MusicBrainz outage", async () => {
  mbDown = true;
  await press(OWNER, "da:k");
  const other = calls.find((c) => c.method === "sendMessage");
  assert.match(other.text, /Radiohead.+Показаны обзоры Фантано\. Дискография временно недоступна/);
  assert.deepEqual(other.reply_markup.inline_keyboard.map((r) => r[0].callback_data || r[0].url),
    ["a:k", "a:p", "https://www.deezer.com/artist/399", "https://youtu.be/uu8sC7YDOZg"]);
  assert.ok(!fetched.some((url) => /api\.deezer\.com\/artist\/\d+\/albums/.test(url)));
  calls = [];
  await press(OWNER, "dx:k"); // a button from an earlier, complete list
  assert.match(calls.find((c) => c.method === "sendMessage").text, /Дискография временно недоступна/);
});

test("the indexed MusicBrainz search gives a new artist's albums during an artist lookup outage", async () => {
  await say(OWNER, "bilge rat");
  const message = calls.find((c) => c.method === "sendMessage");
  assert.match(message.text, /Bilge Rat.+Показана доступная часть дискографии MusicBrainz/);
  assert.deepEqual(message.reply_markup.inline_keyboard.flat().map((b) => b.text), ["💿 Pal · 2018"]);
  assert.ok(!fetched.some((u) => u.startsWith("https://en.wikipedia.org/")));
  assert.equal(db.prepare("SELECT complete FROM mb_discographies").get().complete, 0);
  calls = [];
  const requests = mbTimes.length;
  await say(OWNER, "bilge rat");
  assert.equal(mbTimes.length, requests);
  assert.deepEqual(calls.find((c) => c.method === "sendMessage").reply_markup, message.reply_markup);
});

test("a cold indexed lookup retries once after the upstream Retry-After", async () => {
  mbRetrySeconds = 1;
  await say(OWNER, "bilge rat");
  const list = calls.find((c) => c.method === "sendMessage");
  assert.equal(list.reply_markup.inline_keyboard[0][0].text, "💿 Pal · 2018");
  assert.equal(mbTimes.length, 3);
  assert.ok(mbTimes[2] - mbTimes[1] >= 1000);
});

test("a long Retry-After moves the shared slot without another MusicBrainz call", async () => {
  mbRetrySeconds = 60;
  await say(OWNER, "bilge rat");
  assert.equal(mbTimes.length, 2);
  const next = db.prepare("SELECT value FROM settings WHERE key='mb:discography-next'").get().value;
  assert.ok(Number(next) - Date.now() > 50000);
});

test("MusicBrainz pages are paced, and incomplete refreshes keep the previous complete list", async () => {
  await press(OWNER, "da:k");
  const first = calls.find((c) => c.method === "sendMessage");
  const rows = first.reply_markup.inline_keyboard;
  assert.ok(rows.flat().some((b) => b.text === "💿 Amnesiac · 2001"));
  assert.equal(mbTimes.length, 2);
  assert.ok(mbTimes[1] - mbTimes[0] >= 1000);
  assert.equal(db.prepare("SELECT count(*) n FROM mb_discographies").get().n, 1);

  calls = [];
  await press(OWNER, "da:k");
  assert.equal(mbTimes.length, 2, "a fresh cache entry skips the upstream API");
  assert.deepEqual(calls.find((c) => c.method === "sendMessage").reply_markup.inline_keyboard, rows);

  db.prepare("UPDATE mb_discographies SET fetched_at=?").run(Date.now() - 2 * 864e5);
  mbPageDown = true;
  calls = [];
  await press(OWNER, "da:k");
  const stale = calls.find((c) => c.method === "sendMessage");
  assert.match(stale.text, /Последний полученный список MusicBrainz/);
  assert.deepEqual(stale.reply_markup.inline_keyboard, rows, "the second-page failure does not lose Amnesiac");
  assert.equal(mbTimes.length, 4);
  await press(OWNER, "dx:k");
  assert.equal(mbTimes.length, 4, "an immediate retry uses the same snapshot during refresh backoff");

  db.prepare("UPDATE mb_discographies SET fetched_at=?").run(Date.now() - 15 * 864e5);
  mbDown = true;
  calls = [];
  await press(OWNER, "da:k");
  assert.match(calls.find((c) => c.method === "sendMessage").text, /Дискография временно недоступна/);
});

test("an exact artist search with one review offers the official discography", async () => {
  const { default: isolatedWorker } = await import("../src/index.js?pink-floyd");
  archiveRows = [...ARCHIVE, FLOYD_REVIEW];
  av = {
    "1": { a: "Pink Floyd", t: "The Division Bell", d: "1994-03-28" },
    "2": { a: "Pink Floyd", t: "Wish You Were Here 50", d: "2025-12-12" },
  };
  await say(OWNER, "pink floyd", isolatedWorker);
  const reviews = calls.find((c) => c.method === "sendMessage");
  assert.match(reviews.text, /^Pink Floyd — 1 обзор Фантано/);
  assert.deepEqual(reviews.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ["a:endless", "da:endless"]);
  calls = [];
  await tgUpdate({ callback_query: { id: "q", from: { id: OWNER }, data: "da:endless" } }, isolatedWorker);
  const list = calls.find((c) => c.method === "sendMessage");
  assert.equal(list.text, "Pink Floyd — альбомы:");
  assert.deepEqual(list.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ["a:endless", "av:1", "dx:endless"]);
  assert.ok(fetched.some((url) => url.includes("release-group-status=website-default")));
  calls = [];
  await tgUpdate({ callback_query: { id: "q", from: { id: OWNER }, data: "dx:endless" } }, isolatedWorker);
  const extra = calls.find((c) => c.method === "sendMessage");
  assert.deepEqual(extra.reply_markup.inline_keyboard.flat().map((b) => b.text),
    ["💿 A Foot in the Door · 2011 · сборник", "💿 Live at Knebworth 1990 · 2003 · концерт"]);
});

test("Pink Floyd still gets studio albums with first-release years when MusicBrainz returns 503", async () => {
  const { default: isolatedWorker } = await import("../src/index.js?pink-floyd-outage");
  archiveRows = [...ARCHIVE, FLOYD_REVIEW];
  mbDown = true;
  await say(OWNER, "/start da_endless", isolatedWorker);
  const list = calls.find((c) => c.method === "sendMessage");
  assert.match(list.text, /^Pink Floyd — альбомы: Резервный список/);
  const albums = list.reply_markup.inline_keyboard.flat();
  assert.deepEqual(albums.map((b) => b.text), [
    "🟡 5/10 · The Endless River · 2014", "💿 The Division Bell · 1994", "💿 Wish You Were Here · 1975",
    "💿 The Dark Side of the Moon · 1973", "EP (1)",
  ]);
  assert.ok(!fetched.some((u) => u.startsWith("https://api.deezer.com/")));
  const tap = (data) => tgUpdate({ callback_query: { id: "q", from: { id: OWNER }, data, message: list } }, isolatedWorker);
  calls = [];
  await tap(albums.at(-1).callback_data);
  const eps = calls.find((c) => c.method === "sendMessage");
  assert.match(eps.text, /^Pink Floyd — EP:/);
  assert.equal(eps.reply_markup.inline_keyboard[0][0].text, "💿 1965: Their First Recordings · 2015 · EP");
  calls = [];
  await tap(albums[1].callback_data);
  const card = calls.find((c) => c.method === "sendRichMessage");
  assert.match(cardBody(card), /^<b>Pink Floyd — The Division Bell<\/b> \(1994\)/);
  const later = card.reply_markup.inline_keyboard.flat().find((b) => /^m:wk[0-9a-f]+:later$/.test(b.callback_data || ""));
  assert.ok(later);
  await tap(later.callback_data);
  calls = [];
  await say(OWNER, "/later", isolatedWorker);
  const saved = calls.find((c) => c.method === "sendMessage").reply_markup.inline_keyboard[0][0];
  assert.equal(saved.text, "⏳ Pink Floyd — The Division Bell");
  assert.match(saved.callback_data, /^wk:wk[0-9a-f]+$/);
  calls = [];
  await tap(saved.callback_data);
  assert.match(cardBody(calls.find((c) => c.method === "sendRichMessage")), /The Division Bell<\/b> \(1994\)/);
  calls = [];
  await say(OWNER, "/start " + saved.callback_data.replace(":", "_"), isolatedWorker);
  assert.match(cardBody(calls.find((c) => c.method === "sendRichMessage")), /The Division Bell<\/b> \(1994\)/);
});

test("Linkin Park keeps the same-title studio album, EP and concert releases in their own sections", async () => {
  const { default: isolatedWorker } = await import("../src/index.js?linkin-park-sections");
  archiveRows = [...ARCHIVE, { id: "hybrid", artist_name: "Linkin Park", album: "Hybrid Theory", published: "2020-10-24", score: 8 }];
  await say(OWNER, "/start da_hybrid", isolatedWorker);
  const main = calls.find((c) => c.method === "sendMessage");
  assert.deepEqual(main.reply_markup.inline_keyboard.flat().map((b) => [b.text, b.callback_data]), [
    ["🟢 8/10 · Hybrid Theory · 2000", "a:hybrid"], ["EP (2)", "de:hybrid"],
    ["Ещё: концертные, сборники, ремиксы (1)", "dx:hybrid"],
  ]);
  const tap = (data) => tgUpdate({ callback_query: { id: "q", from: { id: OWNER }, data, message: main } }, isolatedWorker);
  calls = [];
  await tap("de:hybrid");
  const ep = calls.find((c) => c.method === "sendMessage");
  assert.deepEqual(ep.reply_markup.inline_keyboard.flat().map((b) => [b.text, b.callback_data]), [
    ["💿 Underground V2.0 · 2002 · EP", `mb:${UNDERGROUND}`], ["💿 Hybrid Theory · 1999 · EP", `mb:${HYBRID_EP}`],
  ]);
  calls = [];
  await tap("dx:hybrid");
  const extra = calls.find((c) => c.method === "sendMessage");
  assert.deepEqual(extra.reply_markup.inline_keyboard.flat(), [
    { text: "💿 Live in Texas · 2003 · концерт", callback_data: `mb:${LINKIN_LIVE}` },
  ]);
  calls = [];
  await tgUpdate({ callback_query: { id: "q", from: { id: OWNER }, data: `mb:${HYBRID_EP}`, message: ep } }, isolatedWorker);
  assert.match(cardBody(calls.find((c) => c.method === "sendRichMessage")),
    /^<b>Linkin Park — Hybrid Theory<\/b> \(1999\)\n⚪ Фантано не обозревал · EP/);
  assert.ok(!fetched.some((u) => u.endsWith("/album/79")), "an EP does not get the studio album's artwork or tracks");
});

test("Madonna gets studio albums from the linked discography on a cold MusicBrainz failure", async () => {
  const { default: isolatedWorker } = await import("../src/index.js?madonna-outage");
  archiveRows = [...ARCHIVE, { id: "light", artist_name: "Madonna", album: "Ray of Light", published: "2026-01-16", classic: true }];
  mbDown = true;
  await say(OWNER, "/start da_light", isolatedWorker);
  const list = calls.find((c) => c.method === "sendMessage");
  assert.match(list.text, /^Madonna — альбомы: Резервный список/);
  assert.deepEqual(list.reply_markup.inline_keyboard.flat().map((b) => b.text), [
    "🟢 CLASSIC · Ray of Light · 1998", "💿 Like a Virgin · 1984",
  ]);
  assert.ok(fetched.some((u) => u.includes("oldid=82&section=2")));
  assert.ok(!fetched.some((u) => u.includes("oldid=82&section=3")));
});

test("an artist found outside the archive opens the discography or shows that it is unavailable", async () => {
  await say(OWNER, "pink floyd");
  const list = calls.find((c) => c.method === "sendMessage");
  assert.equal(list.text, "Pink Floyd — альбомы:");
  const buttons = list.reply_markup.inline_keyboard.flat();
  assert.deepEqual(buttons.map((b) => b.callback_data), [
    `mb:${FLOYD_GROUPS[0].id}`, `mb:${FLOYD_GROUPS[1].id}`, `mx:${FLOYD}`,
  ]);
  calls = [];
  await tgUpdate({ callback_query: { id: "q", from: { id: OWNER }, data: buttons.at(-1).callback_data, message: list } });
  assert.match(calls.find((c) => c.method === "sendMessage").text, /^Pink Floyd — концертные/);
  db.prepare("DELETE FROM mb_discographies").run(); // Wikipedia still works on the first unavailable lookup
  mbDown = true;
  calls = [];
  await say(OWNER, "pink floyd");
  const backup = calls.find((c) => c.method === "sendMessage");
  assert.match(backup.text, /Резервный список/);
  assert.ok(backup.reply_markup.inline_keyboard.flat().some((b) => b.text === "💿 The Division Bell · 1994"));
});

test("an album without a review gets AOTY's genres, critics, tracklist and album links from the owner's table (2026-11-08)", async () => {
  topU = { "radiohead--wallofeyes": { d: "2024-01-26", s: 83, g: ["art rock", "psychedelic rock"],
    c: [["Pitchfork", "8.2/10"], ["The Guardian", "4/5"], ["NME", "4/5"], ["Mojo", "4/5"]], tr: [["Wall of Eyes", 315], ["Teleharmonic", 344]],
    am: "https://music.apple.com/us/album/wall-of-eyes/1", bc: "https://thesmile.bandcamp.com/album/wall-of-eyes", sc: "https://soundcloud.com/thesmile/sets/wall-of-eyes" } };
  await press(OWNER, "dz:30");
  const c = calls.find((x) => x.method === "sendRichMessage");
  assert.ok(fetched.includes("https://site/u/ra.json"));
  // AOTY's genres instead of Deezer's «Alternative»; Deezer's count and length stay; the table's year when Deezer gave none
  assert.match(cardBody(c), /^<b>Radiohead — Wall of Eyes<\/b> \(2026\)\n⚪ Фантано не обозревал · art rock, psychedelic rock · 8 треков · 45 мин/);
  assert.match(cardBody(c), /<b>Критики:<\/b> Pitchfork 8\.2\/10 · The Guardian 4\/5 · NME 4\/5 · AOTY 83\/100/);
  assert.match(cardBody(c), /<blockquote expandable><b>Треклист<\/b>\n1\. Wall of Eyes 5:15\n2\. Teleharmonic 5:44<\/blockquote>/);
  assert.deepEqual(cardLinks(c), [
    ["Apple Music", "https://music.apple.com/us/album/wall-of-eyes/1"], ["SoundCloud", "https://soundcloud.com/thesmile/sets/wall-of-eyes"],
    ["Bandcamp", "https://thesmile.bandcamp.com/album/wall-of-eyes"],
    ["🔎 YouTube Music", "https://music.youtube.com/search?q=Radiohead%20Wall%20of%20Eyes"], ["🔎 AOTY", "https://www.albumoftheyear.org/search/?q=Radiohead%20Wall%20of%20Eyes"]]);
  assert.ok(!fetched.some((u) => u.startsWith("https://itunes.apple.com/"))); // the table's Apple link: no live search
});

test("an album without a review can be put off: it shows in «⏳ Послушать потом»", async () => {
  await press(OWNER, `mb:${BENDS}`);
  const card = calls.find((x) => x.method === "sendRichMessage");
  const btns = card.reply_markup.inline_keyboard;
  // two a row; «♡ Понравилось» is its own mark (owner, 2026-11-02)
  assert.deepEqual(btns.slice(0, 2).map((r) => r.map((b) => b.text)), [["✓ Слушал", "♡ Понравилось"], ["⏳ Послушать потом", "✗ Не моё"]]);
  assert.ok(!cardLinks(card).some(([t]) => /Google/.test(t))); // no Google search on cards (owner, 2026-11-08)
  assert.ok(btns.flat().every((b) => !b.url)); // only actions are buttons
  await press(OWNER, `m:${BENDS}:later`);
  calls = [];
  await say(OWNER, "📌 Отложенные"); // an old keyboard's button still works
  const list = calls.find((c) => c.method === "sendMessage");
  assert.match(list.text, /^Послушать потом: 1\./);
  assert.deepEqual(list.reply_markup.inline_keyboard, [[{ text: "⏳ Radiohead — The Bends", callback_data: `mb:${BENDS}` }]]);
});

test("a reviewed album: Fantano's line, favourites with a player on the site, n-th review, «Вайб для чего?», put off", async () => {
  await press(OWNER, "a:p");
  const c = calls.find((x) => x.method === "sendRichMessage");
  const text = cardBody(c);
  assert.match(text, /1-й из 2 обзоров артиста\n\n💬 <i>Radiohead return &amp; shine\.<\/i>\n★ Любимые у Фантано: DAYDREAMING, TRUE LOVE WAITS/);
  const btns = c.reply_markup.inline_keyboard.flat();
  assert.ok(btns.some((b) => b.text === "🔔 Следить") && btns.some((b) => b.text === "💿 Альбомы артиста" && b.callback_data === "da:p"));
  assert.ok(!cardLinks(c).some(([t]) => /любимые треки/.test(t))); // the player is on the site, not linked from the bot (owner, 2026-11-02)
  // the Apple link found from Actions (lmn/apple.py, in rt): Apple's search isn't asked (it often refuses the Worker)
  assert.ok(cardLinks(c).some(([t, u]) => t === "Apple Music" && u === "https://music.apple.com/us/album/a-moon-shaped-pool/5"));
  assert.ok(!fetched.some((u) => u.startsWith("https://itunes.apple.com/")));
  assert.ok(!btns.some((b) => /Отрывки/.test(b.text)));
  calls = [];
  await press(OWNER, "mq:p");  // art rock, no AI guess: the genre's four, then «Другие варианты»
  const m = calls.find((x) => x.method === "sendMessage");
  assert.equal(m.text, "Для чего вайб у <b>Radiohead — A Moon Shaped Pool</b>?");
  assert.deepEqual(m.reply_markup.inline_keyboard.map((row) => row.map((b) => b.text)),
    [["для вдумчивого слушания", "для злости"], ["для дороги", "для прогулки"], ["Другие варианты"]]); // «ночью» retired
  assert.equal(m.reply_markup.inline_keyboard[0][0].callback_data, "vo:p:10");
  calls = [];
  await press(OWNER, "ma:p");
  const all = calls.find((x) => x.method === "editMessageText");
  assert.equal(all.reply_markup.inline_keyboard.flat().length, 10); // the ten vibes left (owner, 2026-11-02)
  assert.ok(!all.reply_markup.inline_keyboard.flat().some((b) => /настроения|ночи|бодрости|за столом|^для фона$/.test(b.text)));
  assert.ok(all.reply_markup.inline_keyboard.flat().some((b) => b.text === "для фона за работой" && b.callback_data === "vo:p:14"));
  await press(OWNER, "vo:p:4");
  calls = [];
  await press(OWNER, "vo:p:6"); // an old message's «ночью»: retired, not stored
  assert.equal(calls.find((c) => c.method === "answerCallbackQuery").text, "Этого варианта больше нет");
  assert.ok(!db.prepare("SELECT 1 FROM mood_votes WHERE review_id='p' AND mood='ночью'").get());
  await press(OWNER, "vo:p:11"); // an old «фоном»: counts as «фоном для работы»
  assert.ok(db.prepare("SELECT 1 FROM mood_votes WHERE review_id='p' AND mood='фоном для работы'").get());
  calls = [];
  await press(OWNER, "mq:k");  // the archive brief's guess comes first, the genre's fill the rest
  assert.deepEqual(calls.find((x) => x.method === "sendMessage").reply_markup.inline_keyboard[0].map((b) => b.text),
    ["для фона за работой", "для вдумчивого слушания"]);
  assert.ok(db.prepare("SELECT 1 FROM mood_votes WHERE review_id='p' AND mood='в дорогу'").get());
  await press(OWNER, "m:k:later");
  calls = [];
  await say(OWNER, "⏳ Послушать потом");
  assert.deepEqual(calls.find((x) => x.method === "sendMessage").reply_markup.inline_keyboard, [[{ text: "⏳ Radiohead — Kid A", callback_data: "a:k" }]]);
});

test("the 21-day reminder covers albums put off from the archive and without a review", async () => {
  await press(OWNER, `mb:${BENDS}`);
  await press(OWNER, `m:${BENDS}:later`);
  db.prepare("UPDATE marks SET later_at='2026-01-01T00:00:00Z'").run();
  calls = [];
  await worker.scheduled({ cron: "0 9 * * *", scheduledTime: Date.UTC(2026, 10, 3, 9) }, env, { waitUntil: (p) => p });
  await new Promise((r) => setTimeout(r, 50));
  const m = calls.find((c) => c.method === "sendMessage" && /Три недели назад/.test(c.text));
  assert.ok(m, "a reminder was sent");
  assert.match(m.text, /<b>Radiohead — The Bends<\/b>/);
  assert.deepEqual(m.reply_markup.inline_keyboard[0], [{ text: "✓ Слушал", callback_data: `m:${BENDS}:done` }, { text: "Открыть", callback_data: `mb:${BENDS}` }]);
});

function deliveredPress(update_id, data) {
  return tgUpdate({ update_id, callback_query: { id: String(update_id), from: { id: OWNER }, data } });
}

test("one Telegram update toggles a like or mark once, even when both deliveries overlap", async () => {
  const liked = () => db.prepare("SELECT COUNT(*) n FROM likes").get().n;
  const mark = () => db.prepare("SELECT status FROM marks WHERE review_id='r2'").get()?.status;
  const responses = await Promise.all([deliveredPress(40, "lk:r2"), deliveredPress(40, "lk:r2")]);
  assert.deepEqual(responses.map((r) => r.status), [200, 200]);
  assert.equal(liked(), 1);
  await deliveredPress(41, "lk:r2");
  assert.equal(liked(), 0, "a genuine second press still removes the like");

  await deliveredPress(42, "m:r2:later");
  await deliveredPress(42, "m:r2:later");
  assert.equal(mark(), "later");
  await deliveredPress(43, "m:r2:later");
  assert.equal(mark(), undefined, "a genuine second press still clears the mark");
});

test("a failed toggle rolls back its Telegram receipt and the retry succeeds", async () => {
  db.exec("CREATE TRIGGER unavailable BEFORE INSERT ON likes BEGIN SELECT RAISE(ABORT, 'simulated write failure'); END");
  assert.equal((await deliveredPress(45, "lk:r2")).status, 500);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM telegram_presses").get().n, 0);
  db.exec("DROP TRIGGER unavailable");
  assert.equal((await deliveredPress(45, "lk:r2")).status, 200);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM likes").get().n, 1);
});

const telegramOk = () => Response.json({ ok: true, result: { message_id: 123 } });
const telegramError = (code, parameters = {}) => Response.json({ ok: false, error_code: code, parameters }, { status: code });

async function followHmltd() {
  await newReviews([card("r1")]);
  await press(OWNER, "f:r1");
  calls = [];
}

test("a 429 keeps the review pending until Telegram's retry_after elapses", async (t) => {
  await followHmltd();
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  sendToTelegram = () => telegramError(429, { retry_after: 90 });
  assert.deepEqual(await newReviews([card("r2"), card("r3")]), { ok: true, sent: 0, pending: ["r2", "r3"] });
  assert.equal(calls.length, 1, "stop the batch on rate limiting");

  sendToTelegram = telegramOk;
  time += 89_999;
  assert.deepEqual(await newReviews([card("r2")]), { ok: true, sent: 0, pending: ["r2"] });
  assert.equal(calls.length, 1);
  time++;
  assert.deepEqual(await newReviews([card("r2")]), { ok: true, sent: 1, pending: [] });
  assert.deepEqual(await newReviews([card("r2")]), { ok: true, sent: 0, pending: [] });
  assert.equal(calls.length, 2);
});

test("a Telegram 500 is retried, while a 403 skips the unreachable recipient", async (t) => {
  await followHmltd();
  let time = Date.now();
  t.mock.method(Date, "now", () => time);
  sendToTelegram = () => telegramError(500);
  assert.deepEqual(await newReviews([card("r2")]), { ok: true, sent: 0, pending: ["r2"] });
  time += 60_000;
  sendToTelegram = () => telegramError(403);
  assert.deepEqual(await newReviews([card("r2")]), { ok: true, sent: 0, pending: [] });
  sendToTelegram = telegramOk;
  assert.equal((await newReviews([card("r2")])).sent, 0);
  assert.equal(calls.length, 2);
});

test("overlapping calls send just once and report the in-flight review as pending", async () => {
  await followHmltd();
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  sendToTelegram = () => { started.resolve(); return finish.promise; };

  const first = newReviews([card("r2")]);
  await Promise.race([started.promise, first.then(() => assert.fail("the first call never attempted delivery"))]);
  try {
    assert.deepEqual(await newReviews([card("r2")]), { ok: true, sent: 0, pending: ["r2"] });
    assert.equal(calls.length, 1);
  } finally {
    finish.resolve(telegramOk());
  }
  assert.deepEqual(await first, { ok: true, sent: 1, pending: [] });
  assert.deepEqual(await newReviews([card("r2")]), { ok: true, sent: 0, pending: [] });
});

test("a timeout or unreadable response may have delivered the review, so neither is retried", async () => {
  await followHmltd();
  sendToTelegram = (call, signal) => {
    if (call.text.includes("r2")) {
      assert.ok(signal instanceof AbortSignal);
      throw new DOMException("send timed out", "TimeoutError");
    }
    return new Response("bad gateway", { status: 502 });
  };
  assert.deepEqual(await newReviews([card("r2"), card("r3")]), { ok: true, sent: 0, pending: [] });
  sendToTelegram = telegramOk;
  assert.deepEqual(await newReviews([card("r2"), card("r3")]), { ok: true, sent: 0, pending: [] });
  assert.equal(calls.length, 2);
  assert.deepEqual(db.prepare("SELECT state FROM follow_delivery ORDER BY review_id").all().map((r) => r.state),
    ["unknown", "unknown"]);
});

test("legacy deduplication records prevent redelivery after the upgrade", async () => {
  await followHmltd();
  db.prepare("INSERT INTO follow_sent VALUES (?, ?, ?)").run(OWNER, "r2", "2026-11-01");
  assert.deepEqual(await newReviews([card("r2")]), { ok: true, sent: 0, pending: [] });
  assert.equal(calls.length, 0);
});

test("many followers are told in portions, each once, and the review stays pending until all have it", async () => {
  await newReviews([card("r1")]);
  for (let uid = 100; uid < 160; uid++) {
    db.prepare("INSERT INTO users (user_id, started_at) VALUES (?, ?)").run(uid, "2026-10-31");
    db.prepare("INSERT INTO follows (user_id, name_key, artist_name, mbid, created_at) VALUES (?, 'hmltd', 'HMLTD', 'H', '2026-11-01')").run(uid);
  }
  calls = [];
  let sent = 0;
  for (let i = 0; i < 6 && sent < 60; i++) {
    const portion = await newReviews([card("r2", "H", 124)]);
    assert.ok(portion.sent > 0 && portion.sent < 60, `a portion: ${portion.sent}`);
    sent += portion.sent;
    assert.deepEqual(portion.pending, sent === 60 ? [] : ["r2"]);
  }
  assert.equal(sent, 60);
  const told = calls.filter((c) => c.method === "sendMessage").map((c) => c.chat_id);
  assert.equal(new Set(told).size, told.length, "nobody is told twice");
});

test("reminders for many people go out over several days, one per person", async () => {
  for (let uid = 100; uid < 160; uid++) {
    db.prepare("INSERT INTO users (user_id, started_at) VALUES (?, ?)").run(uid, "2026-10-31");
    db.prepare("INSERT INTO marks (user_id, review_id, status, later_at, updated_at) VALUES (?, 'k', 'later', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')").run(uid);
    db.prepare("INSERT INTO marks (user_id, review_id, status, later_at, updated_at) VALUES (?, 'p', 'later', '2026-01-02T00:00:00Z', '2026-01-02T00:00:00Z')").run(uid);
  }
  const day = async () => {
    calls = [];
    const ps = [];
    await worker.scheduled({ cron: "0 9 * * *", scheduledTime: Date.UTC(2026, 10, 3, 9) }, env, { waitUntil: (p) => ps.push(p) });
    await Promise.all(ps);
    return calls.filter((c) => c.method === "sendMessage" && /Три недели назад/.test(c.text));
  };
  const d1 = await day();
  assert.ok(d1.length > 20 && d1.length < 60, `a portion: ${d1.length}`);
  assert.ok(d1.every((m) => /Kid A/.test(m.text)), "the first put off");
  const d2 = await day();
  const d3 = await day();
  const all = [...d1, ...d2, ...d3].map((m) => m.chat_id);
  assert.equal(all.length, 60);
  assert.equal(new Set(all).size, 60, "one reminder per person");
});

test("a search without a review offers what Deezer has", async () => {
  await say(OWNER, "the bends");
  const m = calls.find((c) => c.method === "sendMessage");
  assert.equal(m.text, "Обзора Фантано по запросу «the bends» нет. Нашёл в Deezer:");
  assert.deepEqual(m.reply_markup.inline_keyboard[0][0], { text: "💿 Radiohead — The Bends", callback_data: "dz:20" });
});

test("random pick is a full card too", async () => {
  await say(OWNER, "🎲 Случайный из архива");
  const c = calls.find((x) => x.method === "sendRichMessage");
  const body = cardBody(c);
  assert.match(body, /^🎲 Случайный из архива:\n\n<b>Radiohead — /);
  assert.ok(c.reply_markup.inline_keyboard.flat().some((b) => b.callback_data && b.callback_data.startsWith("f:")));
});

test("a button press is answered before the slow follow-ups (similar albums, a full card)", async () => {
  await say(OWNER, "/start");
  calls = [];
  await press(OWNER, "m:k:done"); // Kid A as listened: a list of similar albums follows
  const first = calls.findIndex((c) => c.method === "answerCallbackQuery");
  const firstCard = calls.findIndex((c) => c.method === "sendMessage" && /^Похожие|^Пока не можем/.test(c.text || ""));
  assert.ok(first >= 0 && firstCard > first, `answer at ${first}, first similar message at ${firstCard}`);
  assert.equal(answers().length, 1, "answered exactly once");
  calls = [];
  await press(OWNER, "a:k");
  assert.equal(calls[0].method, "answerCallbackQuery");
  assert.equal(answers().length, 1);
});

test("no pinned list in a private chat: an old one goes at the next mark, «⏳ Послушать потом» shows the list (owner, 2026-11-02)", async () => {
  db.prepare("INSERT INTO users (user_id, started_at, dm_pinned_id) VALUES (?, ?, ?)").run(OTHER, "2026-11-01", 900);
  await press(OTHER, "m:k:later");
  assert.ok(calls.some((c) => c.method === "unpinChatMessage" && c.chat_id === OTHER && c.message_id === 900));
  assert.ok(calls.some((c) => c.method === "deleteMessage" && c.chat_id === OTHER && c.message_id === 900));
  assert.equal(db.prepare("SELECT dm_pinned_id FROM users WHERE user_id=?").get(OTHER).dm_pinned_id, null);
  calls = [];
  await press(OTHER, `mb:${BENDS}`);
  await press(OTHER, `m:${BENDS}:later`);
  assert.ok(!calls.some((c) => ["pinChatMessage", "editMessageText", "unpinChatMessage"].includes(c.method) && c.chat_id === OTHER));
  calls = [];
  await say(OTHER, "⏳ Послушать потом");
  const list = calls.find((c) => c.method === "sendMessage" && c.chat_id === OTHER && /^Послушать потом:/.test(c.text));
  assert.match(list.text, /^Послушать потом: 2\./);
  assert.equal(list.reply_markup.inline_keyboard[0][0].text, "⏳ Radiohead — Kid A"); // the first put off first, as in «Наверстать»
});

test("/start links to the Fantano introduction and pins nothing", async () => {
  await say(OTHER, "/start");
  assert.ok(calls[0].text.includes('<a href="https://t.me/bot?start=about_fantano">Anthony Fantano (кто? что?)</a>'));
  assert.ok(!calls.some((c) => c.method === "pinChatMessage"));
});

test("the Fantano link sends a separate private message with three links to ordinary artist searches", async () => {
  await say(OTHER, "/start about_fantano");
  const messages = calls.filter((call) => call.method === "sendMessage");
  assert.equal(messages.length, 2, "a new user gets the welcome followed by the introduction");
  const [welcome, about] = messages;
  assert.match(welcome.text, /^<b>Привет!<\/b>/);
  assert.equal(about.chat_id, OTHER);
  assert.equal(about.parse_mode, "HTML");
  assert.deepEqual(about.link_preview_options, { is_disabled: true });
  assert.ok(about.text.startsWith("<b>При чём здесь Энтони Фантано?</b>"));
  assert.ok(about.text.includes("«Единственный музыкальный критик, который имеет значение (если вам меньше 25)»"));
  assert.equal(about.text.match(/<a\b/g)?.length, 3, "only the three artist names are linked");
  const links = [...about.text.matchAll(/<a href="https:\/\/t\.me\/bot\?start=([a-z_]+)">([^<]+)<\/a>/g)];
  assert.deepEqual(links.map((match) => match[2]), ["Drake", "Taylor Swift", "Death Grips"]);

  calls = [];
  const click = (payload) => tgUpdate({
    message: { chat: { type: "private" }, from: { id: OWNER }, message_id: 42, text: `/start ${payload}` },
  });
  await click("about_fantano");
  assert.deepEqual(calls.map((call) => call.method), ["deleteMessage", "sendMessage"]);
  assert.deepEqual(calls[1], { ...about, chat_id: OWNER });

  for (const [, payload, name] of links) {
    calls = [];
    await say(OWNER, name);
    const typed = calls;
    assert.match(typed[0].text, new RegExp(name));
    calls = [];
    await click(payload);
    assert.deepEqual(calls[0], { method: "deleteMessage", chat_id: OWNER, message_id: 42 });
    assert.deepEqual(calls.slice(1), typed, name);
  }
});

test("a link from a pinned list: the card in the private chat, the «/start» it sent removed", async () => {
  calls = [];
  await tgUpdate({ message: { chat: { type: "private" }, from: { id: OWNER }, message_id: 41, text: "/start a_k" } });
  assert.deepEqual(calls.filter((c) => c.method === "deleteMessage").map((c) => [c.chat_id, c.message_id]), [[OWNER, 41]]);
  const shown = calls.find((c) => c.method === "sendRichMessage");
  assert.ok((cardBody(shown)).includes("Radiohead — Kid A"));
  assert.equal(shown.chat_id, OWNER);
  // someone new (tapped in the channel): greeted, then the card; nothing to delete
  calls = [];
  await tgUpdate({ message: { chat: { type: "private" }, from: { id: 3 }, message_id: 7, text: `/start mb_${BENDS}` } });
  assert.equal(calls.filter((c) => c.method === "deleteMessage").length, 0);
  assert.match(calls[0].text, /^<b>Привет!<\/b>/);
  assert.ok(calls.some((c) => c.method === "sendRichMessage" && c.chat_id === 3 && cardBody(c).includes("The Bends")));
});

test("start parameters: only a card's own kinds and safe characters", async () => {
  const { openFromStart, startLink } = await import("../src/links.mjs");
  assert.equal(openFromStart("/start a_6ae16e7060a520b7b082e3e1"), "a:6ae16e7060a520b7b082e3e1");
  assert.equal(openFromStart("/start dz_302127"), "dz:302127");
  assert.equal(openFromStart("/start follow_k"), null);
  assert.equal(openFromStart("/start a_x y"), null);
  assert.equal(openFromStart("/start"), null);
  assert.equal(startLink({ BOT_USERNAME: "b" }, "a:YGFqOLufncA"), "https://t.me/b?start=a_YGFqOLufncA");
});

const YEAR_END = "mTkik_PXGnY";
async function yearEnd(body, authorised = true) {
  env.BOT_USERNAME = "lmn_music_bot";
  return worker.fetch(new Request("https://w/api/year-end", {
    method: "POST", headers: authorised ? { Authorization: "Bearer a" } : {},
    body: JSON.stringify({ video_id: YEAR_END, ...body }),
  }), env, { waitUntil() {} });
}
const yearEndList = {
  title: "Honorable Mentions of 2026", kind: "mentions",
  items: [{ artist: "Radiohead", album: "Kid A", rank: null },
    { artist: "Radiohead", album: "Kid A (Other Edition)", rank: null }],
};
const yearEndPosts = () => calls.filter((x) => x.chat_id === env.CHANNEL && x.method === "sendMessage");

test("year-end endpoint requires an Actions secret and analysis is claimed only once per window", async () => {
  assert.equal((await yearEnd({ list: yearEndList }, false)).status, 403);
  assert.equal((await yearEnd({ list: { ...yearEndList, items: [{ artist: "x", album: "y", rank: 2 }] } })).status, 400);
  assert.equal((await (await yearEnd({ analyse: true })).json()).status, "analyse");
  assert.equal((await (await yearEnd({ analyse: true })).json()).status, "waiting");
  assert.equal(yearEndPosts().length, 0);
});

test("song rankings link to songs, never album cards, and post once", async () => {
  const list = { title: "Top 2 Worst Songs of 2026", kind: "worst_songs",
    items: yearEndList.items.map((item, i) => ({ ...item, rank: 2 - i, song_id: i ? "bbbbbbbbbbb" : "aaaaaaaaaaa" })) };
  assert.equal((await yearEnd({ list: { ...list, items: [{ ...list.items[1], song_id: YEAR_END }] } })).status, 400);
  assert.equal((await (await yearEnd({ list })).json()).status, "posted");
  assert.equal((await (await yearEnd({ list })).json()).status, "already_posted");
  assert.equal(yearEndPosts().length, 1);
  const [{ text }] = yearEndPosts();
  assert.match(text, /Худшие треки по версии Фантано · 2026/);
  assert.ok(text.includes(`2. <a href="https://www.youtube.com/watch?v=aaaaaaaaaaa">`));
  assert.ok(text.includes(`1. <a href="https://www.youtube.com/watch?v=bbbbbbbbbbb">`));
  assert.doesNotMatch(text, /start=ye_|Альбомы/);
});

test("upgrade the saved song post once without reordering or resending", async () => {
  const saved = { layout: 2, title: "Top 2 Worst Songs of 2026", kind: "worst_songs",
    items: yearEndList.items.map((item, i) => ({ ...item, rank: 2 - i, at: 40 + i * 60 })) };
  const insert = db.prepare("INSERT INTO settings (key,value) VALUES (?,?)");
  insert.run(`year-end:${YEAR_END}:list`, JSON.stringify(saved));
  const songs = saved.items.map((x, i) => ({ ...x, song_id: i ? "bbbbbbbbbbb" : "aaaaaaaaaaa" })).reverse();
  assert.equal((await (await yearEnd({ songs })).json()).status, "edit_failed");
  insert.run(`year-end:${YEAR_END}:post:1`, "712");
  assert.equal((await (await yearEnd({ songs: [songs[0], songs[0]] })).json()).status, "edit_failed");
  assert.equal((await (await yearEnd({ songs })).json()).status, "updated");
  assert.equal((await (await yearEnd({ songs })).json()).status, "already_posted");
  const edits = calls.filter(x => x.method === "editMessageText");
  assert.equal(edits.length, 1);
  assert.equal(edits[0].message_id, 712);
  assert.equal(edits[0].chat_id, env.CHANNEL);
  assert.match(edits[0].text, /2[.] .*watch[?]v=aaaaaaaaaaa.*\n1[.] .*watch[?]v=bbbbbbbbbbb/);
  assert.doesNotMatch(edits[0].text, /[?]t=/);
  assert.equal(yearEndPosts().length, 0);
});

test("a year-end post is collapsible, deduplicated and opens both existing and unreviewed cards in the bot", async () => {
  const outcomes = await Promise.all([yearEnd({ list: yearEndList }), yearEnd({ list: yearEndList })]);
  assert.ok((await Promise.all(outcomes.map((r) => r.json()))).some((x) => x.status === "posted"));
  assert.equal((await (await yearEnd({ analyse: true })).json()).status, "already_posted");
  assert.equal(yearEndPosts().length, 1);
  const [post] = yearEndPosts();
  assert.equal(post.parse_mode, "HTML");
  assert.deepEqual(post.link_preview_options, { is_disabled: true });
  assert.match(post.text, /^<b>Honorable Mentions 2026<\/b>\n/);
  assert.match(post.text, /Фантано открывает List Week подборкой музыки, которая ему понравилась, но не попала в итоговый топ\./);
  assert.match(post.text, /#ListWeek/);
  assert.match(post.text, /<blockquote expandable><b>Альбомы<\/b>/);
  assert.match(post.text, /href="https:\/\/youtu\.be\/mTkik_PXGnY"/);
  const params = [...post.text.matchAll(/t\.me\/lmn_music_bot\?start=(ye_[A-Za-z0-9_-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(params, [`ye_${YEAR_END}_1`, `ye_${YEAR_END}_2`]);
  assert.ok(calls.every((c) => c.method !== "pinChatMessage" && c.method !== "editMessageText"));
  await say(OWNER, "/start " + params[0]);
  let dm = calls.filter((c) => c.method === "sendRichMessage" && c.chat_id === OWNER).at(-1);
  assert.match(cardBody(dm), /Radiohead — Kid A/);
  assert.match(cardBody(dm), /10\/10/);
  await say(OWNER, "/start " + params[1]);
  dm = calls.filter((c) => c.method === "sendRichMessage" && c.chat_id === OWNER).at(-1);
  assert.match(cardBody(dm), /Radiohead — Kid A \(Other Edition\)/);
  assert.doesNotMatch(cardBody(dm), /10\/10/, "don't substitute the review of a different edition");
  assert.match(cardBody(dm), /В архиве бота нет карточки обзора/);
});

const ISOBEL = { id: "xuCjUE4uU6Y", video_id: "xuCjUE4uU6Y", artist_name: "Isobel",
  album: "scarlet", guest: true, score: null, published: "2026-12-11T04:23:46Z" };

test("existing Honorable Mentions deep link opens the unscored guest review of Isobel, not Doja Cat", async () => {
  archiveRows = [...ARCHIVE, ISOBEL, { id: "doja", artist_name: "Doja Cat", album: "Scarlet", score: 6 }];
  await yearEnd({ list: { ...yearEndList, items: [{ artist: "Isobel", album: "scarlet", rank: null }] } });
  // Old public posts already carry this start payload; no edit or replacement is needed.
  await say(OWNER, "/start ye_mTkik_PXGnY_1", (await import("../src/index.js?isobel")).default);
  const dm = calls.filter((c) => c.method === "sendRichMessage" && c.chat_id === OWNER).at(-1);
  assert.match(cardBody(dm), /Isobel — scarlet/);
  assert.match(cardBody(dm), /гостевой обзор/);
  assert.match(JSON.stringify(dm), /xuCjUE4uU6Y/);
  assert.equal(cardLinks(dm)[0][0], "▶️ Гостевой обзор");
  assert.doesNotMatch(cardBody(dm), /\d+\/10|Не нашлось точной карточки|Doja Cat/);
});

test("List Week falls back to the exact fresh channel card when the archive has not caught up", async () => {
  await yearEnd({ list: { ...yearEndList, items: [{ artist: "Isobel", album: "scarlet", rank: null }] } });
  const previous = globalThis.fetch;
  globalThis.fetch = (url, options) => String(url).endsWith("reviews.json")
    ? Promise.resolve(Response.json([ISOBEL])) : previous(url, options);
  await say(OWNER, "/start ye_mTkik_PXGnY_1", (await import("../src/index.js?recentIsobel")).default);
  const dm = calls.filter((c) => c.method === "sendRichMessage" && c.chat_id === OWNER).at(-1);
  assert.match(cardBody(dm), /гостевой обзор/);
  assert.equal(cardLinks(dm)[0][0], "▶️ Гостевой обзор");
  assert.match(JSON.stringify(dm), /xuCjUE4uU6Y/);
});

test("List Week matches artist and edition strictly and does not invent an EP match", () => {
  const archive = [ISOBEL, { ...ISOBEL, id: "single", track: true },
    { ...ISOBEL, id: "other", album: "scarlet (Deluxe)" },
    { ...ISOBEL, id: "doja", artist_name: "Doja Cat" },
    { ...ISOBEL, id: "idk", artist_name: "IDK", album: "e.t.d.s." }];
  assert.deepEqual(yearEndReviewMatches(archive, "Isobel", "SCARLET"), [ISOBEL]);
  assert.deepEqual(yearEndReviewMatches(archive, "Isobel", "scarlet", "EP"), []);
  assert.deepEqual(yearEndReviewMatches(archive, ".idk.", "e.t.d.s.").map((r) => r.id), ["idk"]);
  assert.deepEqual(yearEndReviewMatches(archive, "Isobel", "scarlet (Live)"), []);
});

test("already-published English manifests keep their page layout and are never re-sent", async () => {
  env.BOT_USERNAME = "lmn_music_bot";
  const [old] = renderYearEnd(env, YEAR_END, yearEndList);
  assert.match(old, /^<b>Honorable Mentions of 2026<\/b>/);
  const save = db.prepare("INSERT INTO settings (key,value) VALUES (?,?)");
  save.run(`year-end:${YEAR_END}:list`, JSON.stringify(yearEndList));
  save.run(`year-end:${YEAR_END}:post:1`, "33");
  assert.equal((await (await yearEnd({ analyse: true })).json()).status, "already_posted");
  assert.deepEqual(yearEndPosts(), []);
});

test("a long numbered video keeps every position and only retries a definitely rejected part", async () => {
  const n = 50;
  const list = { title: "Top 50 Albums of 2026", kind: "best",
    items: Array.from({ length: n }, (_, i) => ({ artist: "A & B", album: "<" + "🎵".repeat(47) + "> " + i, rank: n - i })) };
  let rejected;
  sendToTelegram = (call) => {
    if (yearEndPosts().length === 2) {
      rejected = call.text;
      return Response.json({ ok: false, error_code: 429 });
    }
    return Response.json({ ok: true, result: { message_id: 500 + calls.length } });
  };
  assert.equal((await (await yearEnd({ list })).json()).status, "rejected");
  assert.equal(yearEndPosts().length, 2);
  sendToTelegram = null;
  assert.equal((await (await yearEnd({})).json()).status, "posted");
  assert.equal((await (await yearEnd({})).json()).status, "already_posted");
  const parts = yearEndPosts().map((x) => x.text);
  assert.equal(parts[2], rejected);
  assert.equal(parts.filter((x) => x === parts[0]).length, 1);
  for (const part of parts) {
    assert.equal((part.match(/<blockquote expandable>/g) || []).length, 1);
    assert.ok(part.replace(/<[^>]+>/g, "").replace(/&(?:amp|lt|gt);/g, "x").length <= 4096);
    assert.match(part, /A &amp; B — &lt;/);
  }
  const successful = [parts[0], ...parts.slice(2)].join("\n");
  const places = [...successful.matchAll(/^(\d+)\. <a /gm)].map((m) => Number(m[1]));
  assert.deepEqual(places, Array.from({ length: n }, (_, i) => n - i));
  for (const [, param] of successful.matchAll(/\?start=([^"]+)/g)) assert.ok(/^[\w-]{1,64}$/.test(param));
});

test("ambiguously sent year-end messages are not duplicated on repeat", async () => {
  sendToTelegram = () => { throw new TypeError("connection reset after request"); };
  assert.equal((await (await yearEnd({ list: yearEndList })).json()).status, "uncertain");
  sendToTelegram = null;
  assert.equal((await (await yearEnd({ list: yearEndList })).json()).status, "uncertain");
  assert.equal(yearEndPosts().length, 1);
});

// ---------- «Наверстать» (was «Дослушать») ----------

test("«Наверстать» without marks asks after which album, then lists the newer reviews oldest first", async () => {
  await say(OWNER, "▶ Наверстать");
  assert.match(calls.at(-1).text, /^Отметок «Слушал» у тебя пока нет\. После какого альбома начать\?/);
  calls = [];
  await say(OWNER, "obscure nothing"); // the answer, not a search
  const list = calls.find((c) => c.method === "sendMessage");
  assert.match(list.text, /^<b>Наверстать<\/b> после Obscure — Nothing \(01\.01\.2011\)\n2 обзора, здесь 1–2\n\n/);
  assert.ok(list.text.indexOf("start=q_p") < list.text.indexOf("start=q_k"), "the older one first");
  assert.deepEqual(list.reply_markup.inline_keyboard[0], [{ text: "▶ С первого", callback_data: "qo:p" }]);
  calls = [];
  await say(OWNER, "kid a"); // the question was answered: a search again
  assert.ok(calls.some((c) => c.method === "sendRichMessage"));
});

test("«после какого альбома?» is answered once: no match or a late answer is an ordinary search", async () => {
  await say(OWNER, "▶ Дослушать"); // an old keyboard's button still works
  calls = [];
  await say(OWNER, "zzzz nothing like it");
  assert.match(calls.find((c) => c.method === "sendMessage").text, /^Среди обзоров такого не нашёл/);
  calls = [];
  await say(OWNER, "kid a"); // not taken as the answer any more
  assert.ok(calls.some((c) => c.method === "sendRichMessage"));
  assert.ok(!calls.some((c) => /Наверстать<\/b>/.test(c.text || "")));

  await say(OWNER, "▶ Наверстать");
  db.prepare("UPDATE settings SET value=? WHERE key=?").run(new Date(Date.now() - 11 * 60e3).toISOString(), `qfrom:${OWNER}`);
  calls = [];
  await say(OWNER, "obscure nothing"); // eleven minutes later: a search
  assert.ok(!calls.some((c) => /Наверстать<\/b>/.test(c.text || "")));
  assert.equal(db.prepare("SELECT count(*) AS n FROM settings WHERE key=?").get(`qfrom:${OWNER}`).n, 0);
});

test("the start is the latest review heard, not the last marked; an old one is confirmed first", async () => {
  await press(OWNER, "m:p:done");
  await press(OWNER, "m:x:nope"); // marked later, but its review is older
  calls = [];
  await say(OWNER, "/listen");
  const ask = calls.find((c) => c.method === "sendMessage");
  assert.match(ask.text, /^Последний прослушанный у тебя — <b>Radiohead — A Moon Shaped Pool<\/b>, обзор от 10\.05\.2016\. После него 1 обзор: это больше года\./);
  assert.deepEqual(ask.reply_markup.inline_keyboard[0], [{ text: "Да, показать", callback_data: "ql:p:0" }]);
  calls = [];
  await press(OWNER, "ql:p:0", 555);
  const list = calls.find((c) => c.method === "editMessageText" && c.message_id === 555);
  assert.match(list.text, /🟢 10\/10 · <a href="https:\/\/t\.me\/bot\?start=q_k">Radiohead — Kid A<\/a> · art rock · 01\.01\.2020/);
  // confirmed: the place is remembered, so it isn't asked again
  calls = [];
  await say(OWNER, "/listen");
  assert.match(calls.find((c) => c.method === "sendMessage").text, /^<b>Наверстать<\/b> после Radiohead — A Moon Shaped Pool/);
});

test("an old start not yet confirmed is asked about again, not remembered by showing the question", async () => {
  await press(OWNER, "m:p:done");
  await say(OWNER, "/listen");
  calls = [];
  await say(OWNER, "/listen");
  assert.match(calls.find((c) => c.method === "sendMessage").text, /^Последний прослушанный у тебя — /);
});

test("a card from the list: «✓ Послушал → дальше» marks it, removes it and sends the next; the end gets the trophy", async () => {
  await say(OWNER, "/start q_x");
  const first = calls.find((c) => c.method === "sendRichMessage");
  const kb = first.reply_markup.inline_keyboard;
  // no «✓ Слушал» next to «Послушал → дальше»; every mark moves on, so none overwrites another (owner, 2026-11-02)
  assert.deepEqual(kb[0], [{ text: "♡ Понравилось", callback_data: "lk:x" }, { text: "✓ Послушал → дальше", callback_data: "qd:x" }]);
  assert.deepEqual(kb[1], [{ text: "⏳ Потом → дальше", callback_data: "qd:x:later" }, { text: "✗ Не моё → дальше", callback_data: "qd:x:nope" }]);
  assert.deepEqual(kb[2], [{ text: "← Назад", callback_data: "qb:x" }, { text: "Пропустить →", callback_data: "qs:x" }]);
  assert.match(cardBody(first), /^▶ <i>Навёрстываю · после этого ещё 2 обзора<\/i>/);
  calls = [];
  await press(OWNER, "qd:x", 901);
  assert.equal(db.prepare("SELECT status FROM marks WHERE user_id=? AND review_id='x'").get(OWNER).status, "done");
  assert.ok(calls.some((c) => c.method === "deleteMessage" && c.message_id === 901));
  const next = calls.find((c) => c.method === "sendRichMessage");
  assert.match(cardBody(next), /Radiohead — A Moon Shaped Pool/);
  calls = [];
  await press(OWNER, "qb:p", 905); // back: this card goes, the review before it comes again
  assert.ok(calls.some((c) => c.method === "deleteMessage" && c.message_id === 905));
  const back = calls.find((c) => c.method === "sendRichMessage");
  assert.equal(back.reply_markup.inline_keyboard[0][1].callback_data, "qd:x");
  calls = [];
  await press(OWNER, "qs:p", 902); // skipped: not marked
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM marks WHERE user_id=? AND review_id='p'").get(OWNER).n, 0);
  calls = [];
  await press(OWNER, "qd:p:later", 904); // put off: in «Послушать потом», this card goes, the next comes
  assert.equal(db.prepare("SELECT status FROM marks WHERE user_id=? AND review_id='p'").get(OWNER).status, "later");
  assert.ok(calls.some((c) => c.method === "deleteMessage" && c.message_id === 904));
  assert.ok(calls.some((c) => c.method === "sendRichMessage" && /Навёрстываю/.test(cardBody(c))));
  calls = [];
  await say(OWNER, "⏳ Послушать потом");
  assert.match(calls.find((c) => c.method === "sendMessage").text, /^Послушать потом: 1/);
  calls = [];
  await press(OWNER, "qd:k", 903);
  assert.match(calls.find((c) => c.method === "sendMessage" && /🤘<\/tg-emoji> <b>Ты нагнал/.test(c.text)).text, /Ты нагнал\(а\) всё до самого нового обзора Фантано!.*\nУ тебя 2 обзора с отметкой «прослушано»/s);
});

test("«♡ Понравилось» is its own mark: «Слушал» keeps it, «Не моё» drops it, «♥ Понравившееся» lists it (owner, 2026-11-02)", async () => {
  const card = { message_id: 70, chat: { id: OWNER, type: "private" }, reply_markup: { inline_keyboard: [[{ text: "✓ Слушал", callback_data: "m:k:done" }, { text: "♡ Понравилось", callback_data: "lk:k" }]] } };
  const tap = (data) => tgUpdate({ callback_query: { id: "q", from: { id: OWNER }, data, message: card } });
  await tap("lk:k");
  assert.ok(db.prepare("SELECT 1 FROM likes WHERE user_id=? AND review_id='k'").get(OWNER));
  assert.equal(calls.find((c) => c.method === "answerCallbackQuery").text, "♥ В списке «Понравившееся»");
  const edit = calls.find((c) => c.method === "editMessageReplyMarkup");
  assert.deepEqual(edit.reply_markup.inline_keyboard[0][1], { text: "♥ Понравилось", callback_data: "lk:k" }); // the heart shows it
  await tap("m:k:done");
  assert.ok(db.prepare("SELECT 1 FROM likes WHERE user_id=? AND review_id='k'").get(OWNER), "«Слушал» doesn't drop the like");
  await press(OWNER, "qd:p:later");
  await press(OWNER, "lk:p"); // a channel post or a card without a keyboard: no edit, the answer says it
  calls = [];
  await say(OWNER, "♥ Понравившееся");
  const list = calls.find((c) => c.method === "sendMessage");
  // as in «Наверстать»: colour and score · Artist — Album (its card) · genre · review date; the last liked first
  assert.equal(list.text, "<b>♥ Понравившееся</b> · 2\n\n" +
    '🟢 8/10 · <a href="https://t.me/bot?start=a_p">Radiohead — A Moon Shaped Pool</a> · art rock · 10.05.2016\n' +
    '🟢 10/10 · <a href="https://t.me/bot?start=a_k">Radiohead — Kid A</a> · art rock · 01.01.2020\n\nНажми на альбом: пришлю его карточку.');
  calls = [];
  await press(OWNER, "m:k:nope"); // not mine and liked don't go together
  assert.ok(!db.prepare("SELECT 1 FROM likes WHERE user_id=? AND review_id='k'").get(OWNER));
  assert.equal(calls.find((c) => c.method === "answerCallbackQuery").text, "Отмечено: ✗ не понравилось, и убрано из понравившегося");
  await press(OWNER, "lk:k"); // liking it again takes back «не моё»
  assert.equal(db.prepare("SELECT status FROM marks WHERE user_id=? AND review_id='k'").get(OWNER).status, "done");
  await press(OWNER, "lk:k"); // and off
  assert.ok(!db.prepare("SELECT 1 FROM likes WHERE user_id=? AND review_id='k'").get(OWNER));
  calls = [];
  await say(OWNER, "/liked");
  assert.match(calls.find((c) => c.method === "sendMessage").text, /· 1\n/);
});

test("«Наверстать» lists «Послушать потом» first, goes through it, then on from the place it remembers", async () => {
  await press(OWNER, "m:x:done"); // the place: after Obscure (2011)
  await press(OWNER, "m:k:later"); // the newest review, put off
  calls = [];
  await say(OWNER, "▶ Наверстать");
  const list = calls.find((c) => c.method === "sendMessage");
  assert.match(list.text, /^<b>Наверстать<\/b>\n\n<b>⏳ Послушать потом<\/b> · 1\n\n.*start=q_k.*\n\n<b>Новые обзоры<\/b> после Obscure — Nothing \(01\.01\.2011\)\n2 обзора, здесь 1–2\n\n.*start=q_p.*\n.*start=q_k.* ⏳\n\n.*сначала из «Послушать потом»\.$/s);
  assert.deepEqual(list.reply_markup.inline_keyboard[0], [{ text: "▶ С первого", callback_data: "qo:k" }]);
  calls = [];
  await press(OWNER, "qo:k");
  const card = calls.find((c) => c.method === "sendRichMessage");
  assert.match(cardBody(card), /^▶ <i>Навёрстываю · послушать потом, это последний, потом новые обзоры<\/i>/);
  assert.deepEqual(card.reply_markup.inline_keyboard.slice(0, 3), [
    [{ text: "♡ Понравилось", callback_data: "lk:k" }, { text: "✓ Послушал → дальше", callback_data: "qd:k:done:l" }],
    [{ text: "✗ Не моё → дальше", callback_data: "qd:k:nope:l" }, { text: "Пропустить →", callback_data: "qs:k:l" }],
    [{ text: "← Назад", callback_data: "qb:k:l" }]]);
  calls = [];
  await press(OWNER, "qb:k:l");
  assert.equal(calls.find((c) => c.method === "sendMessage").text, "Это первый альбом в «Послушать потом».");
  calls = [];
  // heard the newest review: the place stays after Obscure, so A Moon Shaped Pool (2016) comes next, not the trophy
  await press(OWNER, "qd:k:done:l", 910);
  assert.equal(db.prepare("SELECT status FROM marks WHERE user_id=? AND review_id='k'").get(OWNER).status, "done");
  const next = calls.find((c) => c.method === "sendRichMessage");
  assert.match(cardBody(next), /^▶ <i>Навёрстываю · после этого ещё 1 обзор<\/i>.*A Moon Shaped Pool/s);
  assert.equal(next.reply_markup.inline_keyboard[0][1].callback_data, "qd:p");
  calls = [];
  await say(OWNER, "/listen"); // the list too goes on from the place, not from Kid A
  assert.match(calls.find((c) => c.method === "sendMessage").text, /^<b>Наверстать<\/b> после Obscure — Nothing/);
  await press(OWNER, "qs:p"); // skipped in the reviews' part: the place moves to it
  calls = [];
  await say(OWNER, "/listen");
  assert.match(calls.find((c) => c.method === "sendMessage").text, /^<b>Наверстать<\/b> после Radiohead — A Moon Shaped Pool/);
});

test("the «Послушать потом» block: the first put off first, the last put off last (owner, 2026-11-02)", async () => {
  await press(OWNER, "m:x:done");
  await press(OWNER, "m:k:later");
  await press(OWNER, "m:p:later");
  db.prepare("UPDATE marks SET later_at=? WHERE review_id='k'").run("2026-11-01T10:00:00Z");
  db.prepare("UPDATE marks SET later_at=? WHERE review_id='p'").run("2026-11-02T10:00:00Z");
  calls = [];
  await say(OWNER, "▶ Наверстать");
  const list = calls.find((c) => c.method === "sendMessage");
  const block = list.text.split("<b>Новые обзоры</b>")[0];
  assert.ok(block.indexOf("start=q_k") < block.indexOf("start=q_p"), "Kid A, put off first, first");
  calls = [];
  await press(OWNER, "qo:k");
  assert.match(cardBody(calls.find((c) => c.method === "sendRichMessage")), /^▶ <i>Навёрстываю · послушать потом, после этого ещё 1<\/i>/);
  calls = [];
  await press(OWNER, "qd:k:done:l", 920); // Kid A leaves the block; the next is the block's next, not a newer review
  const next = calls.find((c) => c.method === "sendRichMessage");
  assert.match(cardBody(next), /^▶ <i>Навёрстываю · послушать потом, это последний, потом новые обзоры<\/i>.*A Moon Shaped Pool/s);
  calls = [];
  await press(OWNER, "qb:p:l"); // Kid A was heard: nothing before it in the block now
  assert.equal(calls.find((c) => c.method === "sendMessage").text, "Это первый альбом в «Послушать потом».");
  calls = [];
  await press(OWNER, "qb:k:l"); // a card that has left the block goes back to the block's last
  const last = calls.find((c) => c.method === "sendRichMessage");
  assert.match(cardBody(last), /^▶ <i>Навёрстываю · послушать потом.*A Moon Shaped Pool/s);
  calls = [];
  await press(OWNER, "qs:p:l"); // skipped: stays put off; the block is done and both reviews after Obscure are marked
  assert.equal(db.prepare("SELECT status FROM marks WHERE user_id=? AND review_id='p'").get(OWNER).status, "later");
  assert.ok(calls.some((c) => c.method === "sendMessage" && /🤘<\/tg-emoji> <b>Ты нагнал/.test(c.text)));
});

test("a vote button sent before «Вайб для» means the word it meant then; a retired word isn't stored", async () => {
  rtMoods = ["ночью", "в дорогу"]; // an old guess: the old buttons were v:k:0 «ночью», v:k:1 «в дорогу»
  await press(OWNER, "v:k:1:y");
  assert.deepEqual(db.prepare("SELECT mood, vote FROM mood_votes WHERE review_id='k'").all().map((x) => ({ ...x })), [{ mood: "в дорогу", vote: "y" }]);
  calls = [];
  await press(OWNER, "v:k:0:y");
  assert.equal(calls.find((c) => c.method === "answerCallbackQuery").text, "Этого варианта больше нет");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM mood_votes WHERE review_id='k'").get().n, 1);
  rtMoods = ["фоном", "перед сном"];
  await press(OWNER, "v:k:0:n"); // merged since: counts as «фоном для работы»
  assert.equal(db.prepare("SELECT vote FROM mood_votes WHERE review_id='k' AND mood='фоном для работы'").get().vote, "n");
  await press(OWNER, "w:k:6:y"); // a w: button for a retired word can't be made, but isn't stored either
  assert.ok(!db.prepare("SELECT 1 FROM mood_votes WHERE mood='ночью'").get());
});

test("the new menu reaches an old keyboard once; «Как пользоваться» repeats the help", async () => {
  db.prepare("DELETE FROM settings WHERE key=?").run(`menu:${OWNER}`);
  await say(OWNER, "🎲 Случайный из архива");
  const note = calls.find((c) => c.method === "sendMessage" && /В меню обновление/.test(c.text));
  assert.deepEqual(note.reply_markup.keyboard, [[{ text: "▶ Наверстать" }, { text: "🎲 Случайный из архива" }],
    [{ text: "⏳ Послушать потом" }, { text: "♥ Понравившееся" }], [{ text: "🔔 Мои артисты" }, { text: "❓ Как пользоваться" }]]);
  calls = [];
  await say(OWNER, "❓ Как пользоваться");
  assert.equal(calls.filter((c) => /В меню обновление/.test(c.text || "")).length, 0);
  const help = calls.at(-1).text;
  assert.match(help, /<b>Наверстать\.<\/b>/);
  assert.doesNotMatch(help, /Лучшее|фан-проект|[✓✗]/); // the digest is off; no check marks in the text (owner, 2026-11-02)
});

test("a new album of a followed artist comes before Fantano's review, once; the first check only remembers", async () => {
  const at = (hours) => { const t = new Date(); t.setUTCHours(12, 0, 0, 0); return t.getTime() + hours * 3600e3; };
  const today = new Date(at(0)).toISOString().slice(0, 10);
  const tick = async (hours) => { const ps = []; await worker.scheduled({ cron: "30 * * * *", scheduledTime: at(hours) }, env, { waitUntil: (p) => ps.push(p) }); await Promise.all(ps); };
  await press(OWNER, "f:k"); // follows Radiohead
  freshAlbums = [{ id: 31, title: "Announced", release_date: "2099-01-01", record_type: "album" }];
  calls = [];
  await tick(0);
  // the Deezer artist found through the reviewed Kid A; what is out already is only remembered
  assert.deepEqual({ ...db.prepare("SELECT dz_id FROM watched_artists").get() }, { dz_id: 399 });
  assert.ok(!calls.some((c) => c.method === "sendRichMessage" || c.method === "sendMessage"));
  await tick(1); // checked an hour ago: not again
  assert.equal(db.prepare("SELECT COUNT(*) n FROM new_releases").get().n, 0);
  freshAlbums = [
    { id: 30, title: "Wall of Eyes", release_date: today, record_type: "album" },
    { id: 32, title: "Wall of Eyes (Deluxe Edition)", release_date: today, record_type: "album" },
    { id: 33, title: "Read the Room", release_date: today, record_type: "single" },
    { id: 34, title: "The Bends (Live)", release_date: today, record_type: "album" },
    { id: 31, title: "Announced", release_date: "2099-01-01", record_type: "album" }];
  calls = [];
  await tick(21);
  const card = calls.filter((c) => c.method === "sendRichMessage");
  assert.equal(card.length, 1); // the album only: no deluxe, single, or a live version of an old title
  assert.equal(card[0].chat_id, OWNER);
  assert.equal(card[0].rich_message.media[0].media.media, "https://cdn/woe.jpg");
  assert.match(cardBody(card[0]), /^🔔 Новый альбом артиста, за которым ты следишь\n\n<b>Radiohead — Wall of Eyes<\/b>\n🆕 Вышел \d+ [а-я]+, обзоров пока нет · Alternative · 8 треков · 45 мин/);
  assert.match(cardBody(card[0]), /<blockquote expandable><b>Треклист<\/b>\n1\. First &amp; Last 1:38<\/blockquote>/);
  assert.ok(!cardLinks(card[0]).some(([t]) => /Apple/.test(t))); // not found there: no link (a search link is lost on a Mac)
  assert.ok(card[0].reply_markup.inline_keyboard.flat().some((b) => b.callback_data === "m:dz30:later"));
  calls = [];
  await tick(22);
  await tick(43);
  assert.ok(!calls.some((c) => c.method === "sendRichMessage")); // once
});

test("release notifications respect 429 and retry a rejected cover without the image", async (t) => {
  await press(OWNER, "f:k");
  const midday = new Date();
  midday.setUTCHours(12, 0, 0, 0);
  let time = midday.getTime();
  t.mock.method(Date, "now", () => time);
  const tick = async () => {
    const waits = [];
    await worker.scheduled({ cron: "30 * * * *", scheduledTime: time }, env, { waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
  };
  const day = midday.toISOString().slice(0, 10);
  // Already completed releases must not use up the run's budget before this one.
  const earlier = new Date(time - 3600_000).toISOString();
  for (let id = 100; id < 135; id++) {
    db.prepare("INSERT INTO new_releases VALUES (?, 'radiohead', 'Radiohead', 'Old album', ?, ?)").run(id, day, earlier);
    db.prepare("INSERT INTO follow_sent VALUES (?, ?, ?)").run(OWNER, `nr:${id}`, earlier);
  }
  db.prepare("INSERT INTO new_releases VALUES (30, 'radiohead', 'Radiohead', 'Wall of Eyes', ?, ?)").run(day, midday.toISOString());
  calls = [];
  sendToTelegram = () => telegramError(429, { retry_after: 3600 });
  await tick();
  assert.deepEqual(calls.map((c) => c.method), ["sendRichMessage"]);

  time += 1800_000;
  await tick();
  assert.equal(calls.length, 1);
  time += 1800_000;
  sendToTelegram = (call) => call.rich_message?.media ? telegramError(400) : telegramOk();
  await tick();
  assert.deepEqual(calls.map((c) => c.method), ["sendRichMessage", "sendRichMessage", "sendRichMessage"]);
  assert.ok(calls[1].rich_message.media);
  assert.ok(!calls[2].rich_message.media && !calls[2].rich_message.html.includes("<img"));
  assert.equal(cardBody(calls[1]), cardBody(calls[2]));
  assert.deepEqual(calls[1].reply_markup, calls[2].reply_markup);

  await tick();
  assert.equal(calls.length, 3);
});

test("new albums wait out the quiet hours", async () => {
  await press(OWNER, "f:k");
  const night = (() => { const t = new Date(); t.setUTCHours(23, 0, 0, 0); return t; })();
  const tick = async (t) => { const ps = []; await worker.scheduled({ cron: "30 * * * *", scheduledTime: t.getTime() }, env, { waitUntil: (p) => ps.push(p) }); await Promise.all(ps); };
  await tick(new Date(night.getTime() - 24 * 3600e3));
  freshAlbums = [{ id: 30, title: "Wall of Eyes", release_date: night.toISOString().slice(0, 10), record_type: "album" }];
  calls = [];
  await tick(night);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM new_releases").get().n, 1);
  assert.ok(!calls.some((c) => c.method === "sendRichMessage"));
  await tick(new Date(night.getTime() + 8 * 3600e3)); // 07:00 UTC, 10:00 in Moscow
  assert.equal(calls.filter((c) => c.method === "sendRichMessage").length, 1);
});

test("after «✓ Слушал»: one message with similar albums as buttons, or a word that there are none", async () => {
  await say(OWNER, "/start");
  calls = [];
  await press(OWNER, "m:k:done");
  const sent = calls.filter((c) => c.method === "sendMessage" && /Похожие|Пока не можем/.test(c.text || ""));
  assert.equal(sent.length, 1);
  assert.ok(!calls.some((c) => c.method === "sendRichMessage")); // no cards until one is pressed
  assert.match(sent[0].text, /^Похожие на <b>Radiohead — Kid A<\/b> по жанрам/);
  const btns = sent[0].reply_markup.inline_keyboard.flat();
  assert.ok(btns.some((b) => b.callback_data === "a:p")); // A Moon Shaped Pool: art rock, 8
  assert.ok(btns.length <= 6 && btns.every((b) => b.callback_data.startsWith("a:") && b.callback_data !== "a:k"));
  calls = [];
  await press(OWNER, `m:${BENDS}:done`); // an album without a review: nothing to compare its genres with
  assert.ok(calls.some((c) => c.method === "sendMessage" && /^Пока не можем найти похожие/.test(c.text)));
});

test("same-title catalog albums have separate cards and reopen by ID from saved lists", async () => {
  av = {
    "1018": { a: "Weezer", t: "Weezer (Blue Album)", d: "1994-05-10", tr: [["My Name Is Jonas", 204]],
      p: "/album/1018-weezer-weezer-blue-album.php", am: "https://music.apple.com/us/album/blue/1" },
    "1015": { a: "Weezer", t: "Weezer (Green Album)", d: "2001-05-15", tr: [["Photograph", 139]],
      p: "/album/1015-weezer-weezer-green-album.php", am: "https://music.apple.com/us/album/green/2" },
  };
  await say(OWNER, "Weezer");
  const list = calls.find((c) => c.method === "sendMessage" && c.text === "Найденные релизы:");
  assert.deepEqual(list.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ["av:1015", "av:1018"]);
  calls = [];
  await press(OWNER, "av:1018");
  const blue = calls.find((c) => c.method === "sendRichMessage");
  assert.match(cardBody(blue), /My Name Is Jonas/);
  assert.doesNotMatch(cardBody(blue), /Photograph/);
  assert.match(cardBody(blue), /https:\/\/music\.apple\.com\/us\/album\/blue\/1/);
  assert.match(blue.rich_message.html, /style="success" url="https:\/\/www\.albumoftheyear\.org\/album\/1018-weezer-weezer-blue-album\.php">AOTY/);
  assert.doesNotMatch(blue.rich_message.html, /🔎 AOTY|style="primary"/);
  await press(OWNER, "m:av1018:later");
  calls = [];
  await press(OWNER, "av:1015");
  const green = calls.find((c) => c.method === "sendRichMessage");
  assert.match(cardBody(green), /Photograph/);
  assert.doesNotMatch(cardBody(green), /My Name Is Jonas/);
  await press(OWNER, "lk:av1015");
  calls = [];
  await say(OWNER, "/liked");
  assert.match(calls.find((c) => c.method === "sendMessage").text, /start=av_1015/);
  calls = [];
  await say(OWNER, "/start av_1015");
  assert.match(cardBody(calls.find((c) => c.method === "sendRichMessage")), /Photograph/);
  calls = [];
  await say(OWNER, "/later");
  assert.equal(calls.find((c) => c.method === "sendMessage").reply_markup.inline_keyboard[0][0].callback_data, "av:1018");
});

test("List Week blocks empty rankings and edits a legacy preview when the full ranking arrives", async () => {
  const preview = { title: "Worst Albums of 2026", kind: "worst" };
  const status = async body => (await (await yearEnd(body)).json()).status;
  assert.equal(await status({ preview }), "waiting");
  assert.equal(yearEndPosts().length, 0);
  db.prepare("INSERT INTO settings (key,value) VALUES (?,?)").run(`year-end:${YEAR_END}:post:1`, "video:501");
  assert.equal(await status({ analyse: true }), "analyse");
  const list = { ...preview, items: yearEndList.items.map((x, i) => ({ ...x, rank: 2 - i })) };
  sendToTelegram = () => Response.json({ ok: false, error_code: 429 });
  assert.equal(await status({ list }), "edit_failed");
  sendToTelegram = null;
  assert.equal(await status({}), "updated");
  assert.equal(await status({ preview }), "already_posted");
  assert.equal(yearEndPosts().length, 0);
  const edits = calls.filter(x => x.method === "editMessageText");
  assert.equal(edits.length, 2);
  assert.ok(edits.every(x => x.message_id === 501 && x.text.includes("<blockquote expandable>")));
});

test("an uncertain List Week preview cannot trigger a duplicate full post", async () => {
  sendToTelegram = () => { throw new TypeError("timeout"); };
  const preview = { title: yearEndList.title, kind: "special" };
  assert.equal((await (await yearEnd({ preview })).json()).status, "uncertain");
  sendToTelegram = null;
  assert.equal((await (await yearEnd({ list: yearEndList })).json()).status, "uncertain");
  assert.equal(yearEndPosts().length, 1);
});

test("explicit List Week specials use the escaped original title without an invented ranking", async () => {
  const preview = { title: "List Week 2027 | A & B <special>", kind: "special" };
  assert.equal((await (await yearEnd({ preview })).json()).status, "video_posted");
  assert.match(yearEndPosts()[0].text, /A &amp; B &lt;special&gt;/);
  assert.equal((await yearEnd({ list: { ...yearEndList, ...preview } })).status, 400);
});

test("List Week warnings go only to the owner, once per reason, and never block publication", async () => {
  const warning = { warning: "possible" };
  assert.equal((await yearEnd(warning, false)).status, 403);
  assert.equal((await yearEnd({ warning: "other" })).status, 400);
  assert.equal((await yearEnd({ ...warning, video_id: "bad" })).status, 400);
  await Promise.all([yearEnd(warning), yearEnd(warning)]);
  assert.equal((await (await yearEnd(warning)).json()).status, "already_warned");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].chat_id, OWNER);
  assert.ok(calls[0].text.includes("https://youtu.be/" + YEAR_END));
  assert.equal((await (await yearEnd({ list: yearEndList })).json()).status, "posted");
  assert.equal((await (await yearEnd(warning)).json()).status, "already_posted");
  assert.equal((await (await yearEnd({ warning: "delivery" })).json()).status, "notified");
  assert.equal(yearEndPosts().length, 1);
  assert.equal(calls.filter(x => x.chat_id === OWNER).length, 2);
});

test("List Week retries an explicitly refused owner notification", async () => {
  sendToTelegram = () => Response.json({ ok: false, error_code: 429 });
  assert.equal((await yearEnd({ warning: "possible" })).status, 400);
  sendToTelegram = null;
  assert.equal((await (await yearEnd({ warning: "possible" })).json()).status, "notified");
  assert.equal(yearEndPosts().length, 0);
});

test("an existing List Week album link opens a catalog cover, tracklist and playlist without a review", async () => {
  await yearEnd({ list: { ...yearEndList, items: [{ artist: "Example", album: "Record", rank: null }] } });
  const previous = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    if (String(url).startsWith("https://api.deezer.com/search/album")) {
      return Promise.resolve(Response.json({ data: [
        { id: 8, title: "Record", artist: { name: "Example" }, record_type: "single" },
        { id: 7, title: "Record", artist: { name: "Example" }, record_type: "album",
          cover_xl: "https://cdn/record.jpg", link: "https://www.deezer.com/album/7", nb_tracks: 2 },
      ] }));
    }
    if (String(url) === "https://api.deezer.com/album/7") {
      return Promise.resolve(Response.json({ release_date: "2026-03-01",
        tracks: { data: [{ title: "Opening", duration: 123 }, { title: "Closing", duration: 180 }] } }));
    }
    return previous(url, options);
  };
  await say(OWNER, "/start ye_mTkik_PXGnY_1", (await import("../src/index.js?yearEndCatalog")).default);
  const card = calls.find(x => x.method === "sendRichMessage" && x.chat_id === OWNER);
  assert.equal(card.rich_message.media[0].media.media, "https://cdn/record.jpg");
  assert.match(cardBody(card), /Example — Record/);
  assert.match(cardBody(card), /Треклист/);
  assert.match(cardBody(card), /Opening 2:03/);
  assert.match(cardBody(card), /https:\/\/www.deezer.com\/album\/7/);
});

test("a List Week album can use Apple artwork and ordered tracks when Deezer has no match", async () => {
  await yearEnd({ list: { ...yearEndList, items: [{ artist: "Example", album: "Record", rank: null }] } });
  const previous = globalThis.fetch;
  globalThis.fetch = (url, options) => {
    if (String(url).startsWith("https://itunes.apple.com/search")) {
      return Promise.resolve(Response.json({ results: [
        { collectionId: 7, collectionName: "Record", artistName: "Another & Example",
          artworkUrl100: "https://cdn/100x100bb.jpg", collectionViewUrl: "https://music.apple.com/us/album/record/7" },
      ] }));
    }
    if (String(url).startsWith("https://itunes.apple.com/lookup")) {
      return Promise.resolve(Response.json({ results: [
        { wrapperType: "track", collectionId: 7, trackName: "Second", discNumber: 1, trackNumber: 2 },
        { wrapperType: "track", collectionId: 7, trackName: "First", discNumber: 1, trackNumber: 1 },
      ] }));
    }
    return previous(url, options);
  };
  await say(OWNER, "/start ye_mTkik_PXGnY_1", (await import("../src/index.js?yearEndApple")).default);
  const card = calls.find(x => x.method === "sendRichMessage" && x.chat_id === OWNER);
  assert.equal(card.rich_message.media[0].media.media, "https://cdn/600x600bb.jpg");
  assert.match(cardBody(card), /1\. First\n2\. Second/);
  assert.match(cardBody(card), /https:\/\/music.apple.com\/us\/album\/record\/7/);
});

test("old List Week links use saved catalog data and resolve a review under a different title", async () => {
  const apple = "https://music.apple.com/us/album/mi7/1889898922";
  const cover = "https://example.test/cover.jpg";
  const mia = { id: "69e82c12e551bc316101d90b", artist_name: "M.I.A.", album: "Christian Album",
    not_good: true, published: "2026-04-24T11:00:00Z", url: "https://theneedledrop.com/album-reviews/m-i-a-s-christian-album-is-not-good/" };
  archiveRows = [...ARCHIVE, mia];
  await yearEnd({ list: { title: "Worst Albums of 2026", kind: "worst", items: [
    { artist: "M.I.A.", album: "M.I.7", rank: 2 },
    { artist: "Example", album: "Record", rank: 1 },
  ] } });
  const starts = [...yearEndPosts()[0].text.matchAll(/\?start=(ye_[A-Za-z0-9_-]+)"/g)].map(x => x[1]);
  const previous = globalThis.fetch;
  globalThis.fetch = (url, opts) => String(url).endsWith("list_week_catalog.json")
    ? Promise.resolve(Response.json({ [YEAR_END]: [
      { artist: "Example", title: "Record", cover, apple: "https://music.apple.com/us/album/record/1", list: [["First", 121]] },
      { artist: "M.I.A.", title: "M.I.7", review_id: mia.id, cover, apple, list: [["Prayer", 119]] },
    ] })) : previous(url, opts);
  const app = (await import("../src/index.js?year-end-saved-catalog")).default;
  for (const start of starts) await say(OWNER, "/start " + start, app);
  const [review, record] = calls.filter(x => x.method === "sendRichMessage" && x.chat_id === OWNER);
  assert.equal(review.rich_message.media[0].media.media, cover);
  assert.match(cardBody(review), /M\.I\.A\. — M\.I\.7/);
  assert.match(cardBody(review), /NOT GOOD/);
  assert.ok(cardBody(review).includes(mia.url) && cardBody(review).includes(apple));
  assert.match(cardBody(review), /Prayer 1:59/);
  assert.equal(record.rich_message.media[0].media.media, cover);
  assert.match(cardBody(record), /First 2:01/);
  assert.match(cardBody(record), /https:\/\/music.apple.com\/us\/album\/record\/1/);
  assert.equal(yearEndPosts().length, 1);
});

test("partial song links are optional and a later edit adds only matched links", async () => {
  const list = { title: "Top 2 Songs of 2026", kind: "best_songs",
    items: yearEndList.items.map((x, i) => ({ ...x, rank: 2 - i })) };
  list.items[0].song_id = "aaaaaaaaaaa";
  const status = async body => (await (await yearEnd(body)).json()).status;
  assert.equal(await status({ list }), "posted");
  assert.doesNotMatch(yearEndPosts()[0].text, /undefined|start=ye_/);
  assert.match(yearEndPosts()[0].text, /1\. Radiohead/);
  assert.equal(await status({ songs: [list.items[0]] }), "already_posted");
  const songs = [{ ...list.items[1], song_id: "bbbbbbbbbbb" }];
  assert.equal(await status({ songs }), "updated");
  assert.equal(await status({ songs }), "already_posted");
  assert.equal(yearEndPosts().length, 1);
  assert.equal(calls.filter(x => x.method === "editMessageText").length, 1);
});

test("only owner approval queues a complete draft for the normal check", async () => {
  const review = { ...yearEndList, reason: "verify" };
  await yearEnd({ review: { ...review, items: null, partial: "fragment" } });
  assert.equal(calls.at(-1).chat_id, OWNER);
  assert.ok(!calls.at(-1).reply_markup);
  await yearEnd({ review });
  const button = calls.at(-1).reply_markup.inline_keyboard[0][0].callback_data;
  await press(OTHER, button);
  assert.equal((await (await yearEnd({})).json()).status, "waiting");
  await press(OWNER, button);
  assert.equal(yearEndPosts().length, 0);
  assert.equal((await (await yearEnd({})).json()).status, "posted");
  await press(OWNER, button);
  assert.equal((await (await yearEnd({})).json()).status, "already_posted");
  assert.equal(yearEndPosts().length, 1);
});

test("List Week resumes exhausted and legacy claims and backs off without stopping", async () => {
  const key = `year-end:${YEAR_END}:analysis`;
  const old = Date.now() - 30 * 60_000;
  db.prepare("INSERT INTO settings (key,value) VALUES (?,?)").run(key, String(old));
  for (let n = 1; n <= 4; n++) {
    assert.equal((await (await yearEnd({ analyse: true })).json()).status, "analyse");
    assert.equal((await (await yearEnd({ analyse: true })).json()).status, "waiting");
    db.prepare("UPDATE settings SET value=? WHERE key=?").run(`${old}:${n}`, key);
  }
  for (const [rounds, minutes, status] of [[12, 30, "waiting"], [12, 61, "analyse"],
                                         [24, 90, "waiting"], [40, 241, "analyse"]]) {
    db.prepare("UPDATE settings SET value=? WHERE key=?").run(`${Date.now() - minutes * 60_000}:${rounds}`, key);
    assert.equal((await (await yearEnd({ analyse: true })).json()).status, status);
  }
});

test("Top 50 edits the existing message once with pinned links and preserves missing review slots", async () => {
  const id = "k2KRC5aQFtc";
  const items = Array.from({ length: 50 }, (_, i) => ({ rank: 50 - i, artist: "artist", album: "album" + i }));
  items[0] = { rank: 50, artist: "Isobel", album: "scarlet" };
  const save = db.prepare("INSERT INTO settings (key,value) VALUES (?,?)");
  save.run(`year-end:${id}:list`, JSON.stringify({ title: "Top 50 Albums of 2026", kind: "best", items, layout: 2 }));
  save.run(`year-end:${id}:post:1`, "123");
  const edits = [];
  const run = () => finishYearEnd({ ...env, BOT_USERNAME: "test_bot", loadReviews: async () => [ISOBEL] },
    { video_id: id }, (text, message) => { edits.push({ text, message }); return { ok: true }; });
  assert.equal((await run()).status, "updated");
  assert.equal((await run()).status, "already_posted");
  assert.equal(edits.length, 1);
  assert.equal(edits[0].message, 123);
  assert.ok(edits[0].text.includes("?start=a_" + ISOBEL.id));
  assert.ok(edits[0].text.includes("?start=ye_" + id + "_2"));
});

test("a fresh review reuses the channel image and the direct links, with private actions", async () => {
  env.SITE_LIVE = "1";
  const previous = globalThis.fetch;
  const fresh = { ...ARCHIVE[0], tg_cover: "saved-file-id", covers: ["https://cdn/other.jpg"],
    tracks: [{ title: "A & B <demo>", sec: 123 }], ai: { best_tracks: ["A & B"] },
    links: { youtube_album: "https://music.youtube.com/watch?v=video&list=album", apple: "https://music.apple.com/album/1",
      bandcamp: "https://artist.bandcamp.com/", soundcloud: "https://soundcloud.com/a/sets/b" } };
  globalThis.fetch = (url, opts) => String(url).endsWith("reviews.json") ? Promise.resolve(Response.json([fresh])) : previous(url, opts);
  await say(OWNER, "/start a_k", (await import("../src/index.js?fresh-card")).default);
  const msg = calls.find(c => c.method === "sendRichMessage");
  assert.equal(msg.rich_message.media[0].media.media, "saved-file-id");
  const html = msg.rich_message.html;
  assert.ok(html.includes("Треклист</b> (★ — выделил Фантано)<br>1. A &amp; B &lt;demo&gt; 2:03 ★"));
  assert.ok(html.includes('style="success" url="https://music.youtube.com/watch?v=video&amp;list=album">YouTube Music'));
  assert.deepEqual(cardLinks(msg).map(([label]) => label), ["▶️ Обзор Фантано", "🌐 На нашем сайте",
    "YouTube Music", "Apple Music", "SoundCloud", "Bandcamp артиста", "🔎 AOTY"]);
  assert.equal(html.match(/<tg-button-row/g).length, 4);
  const message = { chat: { id: OWNER, type: "private" }, message_id: 901, reply_markup: msg.reply_markup, rich_message: { blocks: [] } };
  calls = [];
  await tgUpdate({ update_id: 990, callback_query: { id: "like", from: { id: OWNER }, data: "lk:k", message } });
  const edit = calls.find(c => c.method === "editMessageReplyMarkup");
  assert.equal(edit.message_id, 901);
  assert.equal(edit.reply_markup.inline_keyboard[0][1].text, "♥ Понравилось");
  assert.ok(!calls.some(c => c.method === "sendRichMessage" || c.method === "editMessageText"));
});

test("a rejected rich body falls back to bounded HTML with the same actions and links", async () => {
  rtAl = { cv: "https://cdn/cover", t: Array.from({ length: 500 }, (_, i) => ["Long title " + i, 61]) };
  sendToTelegram = call => call.method === "sendRichMessage" ? telegramError(400) : telegramOk();
  await say(OWNER, "kid a");
  assert.deepEqual(calls.map(c => c.method), ["sendRichMessage", "sendRichMessage", "sendMessage"]);
  const [first, second, fallback] = calls;
  assert.ok(first.rich_message.media && !second.rich_message.media);
  assert.match(first.rich_message.html, /500\. Long title 499/);
  assert.ok(fallback.text.replace(/<[^>]+>/g, "").length <= 4096);
  assert.ok(fallback.text.includes('href="https://t.me/bot?start=t_k">… ещё'));
  assert.ok(fallback.text.includes('href="https://youtu.be/kidavideo01"'));
  assert.doesNotMatch(fallback.text, /<tg-button|<br>|<img/);
  assert.deepEqual(first.reply_markup, fallback.reply_markup);
});

test("no immediate duplicate card on uncertain delivery, throttling or a blocked bot", async () => {
  for (const fail of [() => { throw new Error("lost reply"); }, () => telegramError(429),
    () => telegramError(500), () => telegramError(403), () => Response.json({})]) {
    calls = [];
    sendToTelegram = fail;
    await say(OWNER, "kid a");
    assert.deepEqual(calls.map(c => c.method), ["sendRichMessage"]);
  }
});
