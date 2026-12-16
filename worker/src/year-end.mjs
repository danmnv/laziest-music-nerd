// One immutable list per video. Save it before sending, so every deep link already works when its post goes out.
// Only the authenticated Actions caller can submit lists. D1 claims, not a cache in the runner, prevent reposts.
import { startLink } from "./links.mjs";

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const KINDS = new Set(["mentions", "best", "worst", "eps"]);
const MAX_ITEMS = 100;
const MESSAGE_LIMIT = 4096;
const ANALYSIS_RETRY_MS = 6 * 3600_000;
const escape = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const safeText = (x, max) => typeof x === "string" && x.length <= max && !!x.trim() &&
  !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(x);
const manifestKey = (id) => `year-end:${id}:list`;

async function get(env, key) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key=?").bind(key).first();
  return row?.value ?? null;
}

async function insert(env, key, value) {
  const x = await env.DB.prepare("INSERT OR IGNORE INTO settings (key,value) VALUES (?,?)").bind(key, value).run();
  return x.meta.changes === 1;
}

function validated(value) {
  if (!value || !safeText(value.title, 100) || !KINDS.has(value.kind) ||
      !Array.isArray(value.items) || value.items.length < 1 || value.items.length > MAX_ITEMS) return null;
  const ranked = value.kind !== "mentions";
  const { items } = value;
  const places = items.map((x) => x?.rank);
  if (!items.every((x) => x && safeText(x.artist, 500) && safeText(x.album, 500))) return null;
  if (ranked ? !(places.every((r, i) => r === i + 1) || places.every((r, i) => r === places.length - i))
             : places.some((r) => r !== null)) return null;
  return { title: value.title, kind: value.kind, items: items.map(({ artist, album, rank }) => ({ artist, album, rank })) };
}

export function renderYearEnd(env, id, list) {
  const label = list.kind === "eps" ? "EP" : "Альбомы";
  const watch = `<a href="https://youtu.be/${id}">Смотреть видео</a>`;
  // Telegram measures the visible text after parsing. JS length counts UTF-16 units, including both halves of an
  // emoji; reserve room for a continuation heading (at most 100 parts) and keep each HTML entity in one message.
  const room = MESSAGE_LIMIT - (list.title + "\nСмотреть видео\n\n" + label + " · 100/100\n").length;
  const pages = [[]];
  let size = 0;
  for (const [i, item] of list.items.entries()) {
    const title = `${item.artist} — ${item.album}`;
    const number = item.rank === null ? "" : `${item.rank}. `;
    const n = (number + title + "\n").length;
    if (size + n > room) {
      pages.push([]);
      size = 0;
    }
    const link = startLink(env, `ye:${id}_${i + 1}`);
    pages.at(-1).push(`${number}<a href="${link}">${escape(title)}</a>`);
    size += n;
  }
  return pages.map((rows, i) => {
    const part = pages.length > 1 ? ` · ${i + 1}/${pages.length}` : "";
    return `<b>${escape(list.title)}</b>\n${watch}\n\n<blockquote expandable><b>${label}${part}</b>\n${rows.join("\n")}</blockquote>`;
  });
}

export async function yearEndAlbum(env, payload) {
  const m = /^([A-Za-z0-9_-]{11})_([1-9]\d{0,2})$/.exec(payload);
  if (!m) return null;
  const raw = await get(env, manifestKey(m[1]));
  const list = raw && JSON.parse(raw);
  const item = list?.items[Number(m[2]) - 1];
  return item ? { ...item, kind: list.kind === "eps" ? "EP" : "" } : null;
}

export async function finishYearEnd(env, body, send, now = Date.now()) {
  const id = body?.video_id;
  if (typeof id !== "string" || !VIDEO_ID.test(id)) return { error: "bad video id" };
  if (!env.CHANNEL || !/^[A-Za-z0-9_]{5,32}$/.test(env.BOT_USERNAME || "")) {
    return { error: "year-end channel or bot missing" };
  }
  if (Object.hasOwn(body, "list")) {
    const list = validated(body.list);
    if (!list) return { error: "invalid year-end list" };
    await insert(env, manifestKey(id), JSON.stringify(list));
  }
  const raw = await get(env, manifestKey(id));
  if (!raw) {
    if (body.analyse !== true) return { ok: true, status: "waiting" };
    // Do not ask the model again every check when a fresh video cannot be read or corroborated yet.
    const claim = await env.DB.prepare("INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE " +
      "SET value=excluded.value WHERE CAST(settings.value AS INTEGER)<=?")
      .bind(`year-end:${id}:analysis`, String(now), now - ANALYSIS_RETRY_MS).run();
    return { ok: true, status: claim.meta.changes === 1 ? "analyse" : "waiting" };
  }
  const pages = renderYearEnd(env, id, JSON.parse(raw));
  let sent = false;
  for (const [i, text] of pages.entries()) {
    const key = `year-end:${id}:post:${i + 1}`;
    const prior = await get(env, key);
    if (/^[1-9]\d*$/.test(prior || "")) continue;
    if (prior || !await insert(env, key, "sending")) return { ok: true, status: "uncertain" };
    let response;
    try {
      response = await send(text);
    } catch {
      // Telegram might have accepted the message before the connection failed. Do not send the same part again.
      return { ok: true, status: "uncertain" };
    }
    if (response?.ok === true && Number.isInteger(response.result?.message_id) && response.result.message_id > 0) {
      await env.DB.prepare("UPDATE settings SET value=? WHERE key=?").bind(String(response.result.message_id), key).run();
      sent = true;
    } else if (response?.ok === false && [400, 401, 403, 429].includes(response.error_code)) {
      // A definite rejection is safe to try on the next check. Never rerun analysis or resend successful parts.
      await env.DB.prepare("DELETE FROM settings WHERE key=? AND value='sending'").bind(key).run();
      return { ok: true, status: "rejected" };
    } else {
      return { ok: true, status: "uncertain" };
    }
  }
  return { ok: true, status: sent ? "posted" : "already_posted" };
}
