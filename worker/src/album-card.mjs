// Album cards in private chats follow lmn/card.py rich_html. Personal actions stay in reply_markup.
export const MESSAGE_LIMIT = 4096;
const RICH_LIMIT = 32768;

export function esc(s) {
  return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

const attr = (s) => esc(s).replace(/"/g, "&quot;");

// Visible text after parsing, in UTF-16 units.
export function tgLen(html) {
  return html.replace(/<[^>]+>/g, "").replace(/&(?:[a-z]+|#\d+);/gi, "x").length;
}

export function linkItems(items) {
  return items.map(([text, url]) => `<a href="${attr(url)}">${esc(text)}</a>`).join(" · ");
}

export function albumLinks({ q, review, video, guest, site, youtube, youtubeSearch, apple, soundcloud, bandcamp, deezer, aoty }) {
  const main = [], direct = [], search = [];
  if (video || review) {
    const label = guest ? "Гостевой обзор" : "Обзор Фантано";
    main.push([(video ? "▶️ " : "") + label, video ? `https://youtu.be/${video}` : review]);
  }
  if (site) main.push(["🌐 На нашем сайте", site]);
  if (youtube) direct.push(["YouTube Music", youtube]);
  else search.push(["🔎 YouTube Music", youtubeSearch || `https://music.youtube.com/search?q=${q}`]);
  if (apple) direct.push(["Apple Music", apple]);
  if (soundcloud) direct.push(["SoundCloud", soundcloud]);
  else search.push(["🔎 SoundCloud", `https://soundcloud.com/search?q=${q}`]);
  if (bandcamp) direct.push(bandcamp);
  if (deezer) direct.push(["Deezer", deezer]);
  if (aoty) direct.push(["AOTY", aoty]);
  else search.push(["🔎 AOTY", `https://www.albumoftheyear.org/search/?q=${q}`]);
  return [main, direct, search];
}

function buttonRows(groups) {
  let html = "";
  for (const [index, group] of groups.entries()) {
    const style = [' style="primary"', ' style="success"', ""][index];
    for (let i = 0; i < group.length; i += 3) {
      const buttons = group.slice(i, i + 3).map(([text, url]) =>
        `<tg-button type="url"${style} url="${attr(url)}">${esc(text)}</tg-button>`);
      html += `<tg-button-row align="center">${buttons.join("")}</tg-button-row>`;
    }
  }
  return html;
}

// Keep whole tracks and valid HTML even on very large box sets. Reserve room for the navigation.
export function renderCard({ body, lines, links, more }, rich = true) {
  const tail = rich ? buttonRows(links) : "\n\n" + linkItems(links.flat());
  const limit = (rich ? RICH_LIMIT : MESSAGE_LIMIT) - tgLen(tail);
  if (tgLen(body) > limit) {
    const plain = body.replace(/<[^>]+>/g, "").replace(/&(?:amp|lt|gt|quot);/g,
      (entity) => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"' })[entity]);
    body = esc(plain.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()) + "…";
  }
  const intro = rich ? `<p>${body}</p>` : body;
  for (let n = lines.length; n > 0; n = Math.floor(n / 2)) {
    const shown = lines.slice(0, n);
    const legend = shown.some((line) => line.endsWith("★")) ? " (★ — выделил Фантано)" : "";
    if (n < lines.length) {
      const rest = `… ещё ${lines.length - n}`;
      shown.push(more ? `<a href="${attr(more)}">${rest}</a>` : rest);
    }
    const quote = `<blockquote expandable><b>Треклист</b>${legend}\n${shown.join("\n")}</blockquote>`;
    const text = intro + (rich ? "" : "\n") + quote;
    if (tgLen(text) <= limit) return (rich ? text.replaceAll("\n", "<br>") : text) + tail;
  }
  return (rich ? intro.replaceAll("\n", "<br>") : intro) + tail;
}
