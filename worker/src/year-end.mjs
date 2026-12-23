// One ranked list per video. Save it before sending, so every deep link already works when its post goes out.
// Only the authenticated Actions caller can submit lists. D1 claims, not a cache in the runner, prevent reposts.
import { startLink } from "./links.mjs";
import { selfTitled } from "./deezer.mjs";
import { fullName } from "./top.mjs";

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const KINDS = new Set(["mentions", "best", "worst", "eps", "best_songs", "worst_songs"]);
const MAX_ITEMS = 100;
const MESSAGE_LIMIT = 4096;
const ANALYSIS_RETRY_MS = 20 * 60_000;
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

function validated(value, id) {
  if (!value || !safeText(value.title, 100) || !KINDS.has(value.kind) ||
      !Array.isArray(value.items) || value.items.length < 1 || value.items.length > MAX_ITEMS) return null;
  const ranked = value.kind !== "mentions";
  const { items } = value;
  const places = items.map((x) => x?.rank);
  if (!items.every((x) => x && safeText(x.artist, 500) && safeText(x.album, 500))) return null;
  if (ranked ? !(places.every((r, i) => r === i + 1) || places.every((r, i) => r === places.length - i))
             : places.some((r) => r !== null)) return null;
  const songs = value.kind.endsWith("_songs");
  const linked = items.filter(x => x.song_id !== undefined);
  if (songs && (!linked.every(({ song_id }) => typeof song_id === "string" && VIDEO_ID.test(song_id) && song_id !== id)
      || new Set(linked.map(x => x.song_id)).size !== linked.length)) return null;
  return { layout: 2, title: value.title, kind: value.kind,
    items: items.map(({ artist, album, rank, song_id }) => ({ artist, album, rank, ...(songs ? { song_id } : {}) })) };
}

// A guest review is a real card too. Never match on the title alone, relax an edition,
// or pick one of multiple reviews of an identically named release by guesswork.
export function yearEndReviewMatches(archive, artist, album, kind) {
  const wantedArtist = fullName(artist);
  const wantedTitle = fullName(selfTitled(artist, album));
  if (!wantedArtist || !wantedTitle) return [];
  return archive.filter((a) => !a.track && !a.non_review && !a.dup_of && (kind !== "EP" || a.type === "ep") &&
    fullName(a.artist_name) === wantedArtist && fullName(selfTitled(a.artist_name, a.album)) === wantedTitle);
}

function heading(list) {
  if (list.kind === "special") return list.title;
  const year = list.title.match(/(?:^|\D)(20\d{2})\b/)?.[1];
  if (list.kind === "mentions") return year ? `Honorable Mentions ${year}` : "Honorable Mentions";
  const titles = {
    best: "Лучшие альбомы по версии Фантано",
    worst: "Худшие альбомы по версии Фантано",
    best_songs: "Лучшие треки по версии Фантано",
    worst_songs: "Худшие треки по версии Фантано",
    eps: "Итоги года Фантано: EP",
  };
  return titles[list.kind] + (year ? ` · ${year}` : "");
}

export function renderYearEnd(env, id, list) {
  const songs = list.kind.endsWith("_songs");
  const label = songs ? "Треки" : list.kind === "eps" ? "EP" : "Альбомы";
  // An older manifest can have already-sent pages. Preserve the exact partition
  // on a retry; only newly persisted lists get the Russian layout.
  const localized = list.layout === 2;
  const title = localized ? heading(list) : list.title;
  const intro = localized && list.kind === "mentions" ? "Фантано открывает List Week подборкой музыки, которая ему понравилась, но не попала в итоговый топ." : "";
  const watch = `<a href="https://youtu.be/${id}">Смотреть видео</a>`;
  const tag = "#ListWeek";
  // Telegram measures visible text in UTF-16; budget for the first part's intro in every part.
  const room = MESSAGE_LIMIT - (localized
    ? [title, intro, "Смотреть видео", tag, "", label + " · 100/100", ""].join("\n").length
    : (title + "\nСмотреть видео\n\n" + label + " · 100/100\n").length);
  const pages = [[]];
  let size = 0;
  for (const [i, item] of list.items.entries()) {
    const alias = item.reviewId === "6a5e94e44bbf3cc762d3b094" ? " (Four Tet)" : "";
    const title = `${item.artist}${alias} — ${item.album}`;
    const number = item.rank === null ? "" : `${item.rank}. `;
    const n = (number + title + "\n").length;
    if (size + n > room) {
      pages.push([]);
      size = 0;
    }
    if (songs && !item.song_id) {
      pages.at(-1).push(number + escape(title));
      size += n;
      continue;
    }
    const link = songs ? `https://www.youtube.com/watch?v=${item.song_id}` :
      startLink(env, item.reviewId ? `a:${item.reviewId}` : `ye:${id}_${i + 1}`);
    pages.at(-1).push(`${number}<a href="${link}">${escape(title)}</a>`);
    size += n;
  }
  return pages.map((rows, i) => {
    const part = pages.length > 1 ? ` · ${i + 1}/${pages.length}` : "";
    const head = [`<b>${escape(title)}</b>`, i === 0 && intro, watch, localized && i === 0 && tag].filter(Boolean).join("\n");
    return `${head}\n\n<blockquote expandable><b>${label}${part}</b>\n${rows.join("\n")}</blockquote>`;
  });
}

export async function yearEndAlbum(env, payload) {
  const m = /^([A-Za-z0-9_-]{11})_([1-9]\d{0,2})$/.exec(payload);
  if (!m) return null;
  const raw = await get(env, manifestKey(m[1]));
  const list = raw && JSON.parse(raw);
  if (list?.kind?.endsWith("_songs")) return null;
  const item = list?.items[Number(m[2]) - 1];
  return item ? { ...item, videoId: m[1], kind: list.kind === "eps" ? "EP" : "" } : null;
}

// Owner-only notices share the authenticated endpoint, never the channel sender.
export async function warnYearEnd(env, body, notify) {
  const { video_id: id, warning } = body;
  if (typeof id !== "string" || !VIDEO_ID.test(id) || !["possible", "delivery"].includes(warning)) {
    return { error: "invalid year-end warning" };
  }
  if (!env.OWNER_ID) return { error: "owner missing" };
  if (warning === "possible" && /^(?:video:)?[1-9]\d*$/.test(await get(env, `year-end:${id}:post:1`) || "")) {
    return { ok: true, status: "already_posted" };
  }
  const key = `year-end:${id}:warning:${warning}`;
  if (!await insert(env, key, "sending")) {
    return { ok: true, status: await get(env, key) === "sent" ? "already_warned" : "uncertain" };
  }
  const text = warning === "possible"
    ? "Возможно, это выпуск List Week. Формат не распознан, бот не публиковал видео. Проверь выпуск."
    : "List Week. Не удалось подтвердить публикацию или обновление поста. Проверь канал перед повторной отправкой.";
  const reply = await notify(text + "\nhttps://youtu.be/" + id);
  if (reply?.ok) {
    await env.DB.prepare("UPDATE settings SET value='sent' WHERE key=?").bind(key).run();
    return { ok: true, status: "notified" };
  }
  // Retry definite refusals only. A timeout may mean the owner already received the notice.
  if (reply?.ok === false && [400, 401, 403, 429].includes(reply.error_code)) {
    await env.DB.prepare("DELETE FROM settings WHERE key=? AND value='sending'").bind(key).run();
  }
  return { error: "notification not confirmed" };
}

// A draft is immutable. Approval queues it for the usual runner, respecting quiet hours
// and the same manifest and Telegram message IDs as automatic delivery.
export async function reviewYearEnd(env, body, notify) {
  const { video_id: id, review } = body;
  if (typeof id !== "string" || !VIDEO_ID.test(id) || !review || !safeText(review.title, 100) ||
      !KINDS.has(review.kind) || typeof review.reason !== "string" || !env.OWNER_ID) {
    return { error: "invalid review" };
  }
  if (await get(env, manifestKey(id))) return { ok: true, status: "already_saved" };
  const list = validated(review, id);
  const key = `year-end:${id}:${list ? "draft" : "incomplete"}`;
  if (!await insert(env, key, JSON.stringify(list))) return { ok: true, status: "already_warned" };
  const head = `List Week · ${review.title}\nhttps://youtu.be/${id}\n${review.reason.slice(0, 450)}`;
  const pages = [head + (list ? "\nСверь места и названия с видео. Автопроверка продолжится."
    : "\nПолный список не подтверждён. Публикация заблокирована.\n" + String(review.partial || "").slice(0, 2800))];
  if (list) {
    pages.push("");
    for (const row of list.items) {
      const line = `${row.rank ?? "•"}. ${row.artist} — ${row.album}\n`;
      if (pages.at(-1).length + line.length > 3900) pages.push("");
      pages[pages.length - 1] += line;
    }
  }
  for (const [i, text] of pages.entries()) {
    const reply = await notify(text, list && i === pages.length - 1 ? `yeapprove:${id}` : null);
    if (!reply?.ok) {
      await env.DB.prepare("DELETE FROM settings WHERE key=?").bind(key).run();
      return { error: "owner notification failed" };
    }
  }
  return { ok: true, status: "notified" };
}

export async function approveYearEnd(env, id) {
  if (!VIDEO_ID.test(id)) return false;
  const draft = await get(env, `year-end:${id}:draft`);
  return !!draft && await insert(env, manifestKey(id), draft);
}

export async function finishYearEnd(env, body, send, now = Date.now()) {
  const id = body?.video_id;
  if (typeof id !== "string" || !VIDEO_ID.test(id)) return { error: "bad video id" };
  if (!env.CHANNEL || !/^[A-Za-z0-9_]{5,32}$/.test(env.BOT_USERNAME || "")) {
    return { error: "year-end channel or bot missing" };
  }
  if (Object.hasOwn(body, "list")) {
    const list = validated(body.list, id);
    if (!list) return { error: "invalid year-end list" };
    await insert(env, manifestKey(id), JSON.stringify(list));
  }
  const raw = await get(env, manifestKey(id));
  const preview = !raw && body.preview;
  if (preview && (!safeText(preview.title, 100) || (preview.kind !== "special" && !KINDS.has(preview.kind)))) {
    return { error: "invalid year-end preview" };
  }
  if (preview && preview.kind !== "special") return { ok: true, status: "waiting" };
  if (!raw && !preview) {
    if (body.analyse !== true) return { ok: true, status: "waiting" };
    // Back off during prolonged outages. Existing three-round claims resume automatically.
    const key = `year-end:${id}:analysis`;
    const prior = await get(env, key);
    const [last, rounds = 0] = (prior || "0").split(":").map(Number);
    const delay = rounds < 12 ? ANALYSIS_RETRY_MS : rounds < 24 ? 60 * 60_000 : 4 * 60 * 60_000;
    if (prior && now - last < delay) return { ok: true, status: "waiting" };
    const next = `${now}:${rounds + 1}`;
    const claimed = prior === null ? await insert(env, key, next) :
      (await env.DB.prepare("UPDATE settings SET value=? WHERE key=? AND value=?")
        .bind(next, key, prior).run()).meta.changes === 1;
    return { ok: true, status: claimed ? "analyse" : "waiting" };
  }
  const saved = raw ? JSON.parse(raw) : preview;
  // Upgrade the already published Top 50 once, without changing page/slot identifiers.
  if (id === "k2KRC5aQFtc" && raw && saved.kind === "best" && saved.items.length === 50 && !saved.pinLinks) {
    const prior = await get(env, `year-end:${id}:post:1`);
    if (/^[1-9]\d*$/.test(prior || "") && Number.isSafeInteger(Number(prior))) {
      const failed = { ok: true, status: "edit_failed" };
      const archive = await env.loadReviews();
      const items = saved.items.map(item => {
        // The review uses a different truncation of the same symbol-heavy title.
        const matches = item.rank === 43 && item.artist.startsWith("⣎⡇")
          ? archive.filter(a => a.id === "6a5e94e44bbf3cc762d3b094" && a.artist_name.startsWith("⣎⡇"))
          : yearEndReviewMatches(archive, item.artist, item.album, saved.kind);
        return matches.length === 1 && /^[a-zA-Z0-9_-]{1,60}$/.test(matches[0].id || "")
          ? { ...item, reviewId: matches[0].id } : item;
      });
      if (!items.some(item => item.reviewId) || await get(env, `year-end:${id}:post:2`)) return failed;
      const upgraded = { ...saved, items, pinLinks: true };
      const edits = renderYearEnd(env, id, upgraded);
      if (edits.length !== 1) return failed;
      const reply = await send(edits[0], Number(prior));
      if (!reply?.ok && !(reply?.error_code === 400 && /message is not modified/i.test(reply.description))) return failed;
      await env.DB.prepare("UPDATE settings SET value=? WHERE key=? AND value=?")
        .bind(JSON.stringify(upgraded), manifestKey(id), raw).run();
      console.log(`List Week: updated ${items.filter(x => x.reviewId).length} review links`);
      return { ok: true, status: "updated" };
    }
  }
  if (!preview && saved.kind.endsWith("_songs") && saved.items.some(x => !x.song_id) &&
      (saved.items.some(x => x.at !== undefined) || (body.songs?.length &&
        /^[1-9]\d*$/.test(await get(env, `year-end:${id}:post:1`) || "")))) {
    // Upgrade timestamp posts in place. Never send a replacement or use description order.
    const failed = { ok: true, status: "edit_failed" };
    if (!Array.isArray(body.songs)) return failed;
    const items = saved.items.map(item => {
      if (item.song_id) return item;
      const matches = body.songs.filter(s => s?.artist === item.artist && s.album === item.album);
      return matches.length === 1 ? { ...item, song_id: matches[0].song_id } : item;
    });
    const legacy = saved.items.some(x => x.at !== undefined);
    if (legacy && items.some(x => !x.song_id)) return failed;
    const upgraded = validated({ ...saved, items }, id);
    if (!upgraded) return failed;
    const edits = renderYearEnd(env, id, upgraded);
    // Complete interrupted multi-page delivery before enriching the links.
    if (!legacy && (items.every((item, i) => item === saved.items[i]) ||
        !/^[1-9]\d*$/.test(await get(env, `year-end:${id}:post:${edits.length}`) || ""))) edits.length = 0;
    for (const [i, text] of edits.entries()) {
      const prior = await get(env, `year-end:${id}:post:${i + 1}`);
      if (!/^[1-9]\d*$/.test(prior || "") || !Number.isSafeInteger(Number(prior))) return failed;
      const reply = await send(text, Number(prior));
      if (!reply?.ok && !(reply?.error_code === 400 && /message is not modified/i.test(reply.description))) return failed;
    }
    if (edits.length) {
      await env.DB.prepare("UPDATE settings SET value=? WHERE key=? AND value=?")
        .bind(JSON.stringify(upgraded), manifestKey(id), raw).run();
      return { ok: true, status: "updated" };
    }
  }
  // Reserve the same first page for both formats. Only a confirmed message ID can be upgraded.
  const pages = preview
    ? [`<b>${escape(heading(saved))}</b>\n<a href="https://youtu.be/${id}">Смотреть видео</a>\n#ListWeek`]
    : renderYearEnd(env, id, saved);
  let sent = false, edited = false;
  for (const [i, text] of pages.entries()) {
    const key = `year-end:${id}:post:${i + 1}`;
    const prior = await get(env, key);
    if (/^[1-9]\d*$/.test(prior || "")) continue;
    if (i === 0 && /^video:[1-9]\d*$/.test(prior || "")) {
      if (preview) return { ok: true, status: "video_only" };
      const messageId = Number(prior.slice(6));
      const reply = await send(text, messageId);
      if (!reply?.ok && !(reply?.error_code === 400 && /message is not modified/i.test(reply.description))) {
        return { ok: true, status: "edit_failed" };
      }
      await env.DB.prepare("UPDATE settings SET value=? WHERE key=? AND value=?")
        .bind(String(messageId), key, prior).run();
      sent = edited = true;
      continue;
    }
    if (prior || !await insert(env, key, "sending")) return { ok: true, status: "uncertain" };
    let response;
    try {
      response = await send(text);
    } catch {
      // Telegram might have accepted the message before the connection failed. Do not send the same part again.
      return { ok: true, status: "uncertain" };
    }
    if (response?.ok === true && Number.isInteger(response.result?.message_id) && response.result.message_id > 0) {
      const value = (preview ? "video:" : "") + response.result.message_id;
      await env.DB.prepare("UPDATE settings SET value=? WHERE key=?").bind(value, key).run();
      if (preview) return { ok: true, status: "video_posted" };
      sent = true;
    } else if (response?.ok === false && [400, 401, 403, 429].includes(response.error_code)) {
      // A definite rejection is safe to try on the next check. Never rerun analysis or resend successful parts.
      await env.DB.prepare("DELETE FROM settings WHERE key=? AND value='sending'").bind(key).run();
      return { ok: true, status: "rejected" };
    } else {
      return { ok: true, status: "uncertain" };
    }
  }
  return { ok: true, status: edited ? "updated" : sent ? "posted" : "already_posted" };
}
