"""Hourly job: find new TND album reviews, post a card to the channel, refresh the pinned 60-day list.

MODE=run   (default) normal hourly run
MODE=dry   no Telegram calls, print what would be sent
MODE=test  send the newest review's card to the owner's private chat only; nothing is saved
"""
import json
import os
import sys
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

from . import aoty_top, card, decade_tens, http, refresh, tnd, watch, youtube
from .colors import EMOJI, color
from .enrich import apply_album_data, archive_entry, enrich
from .telegram import CoverRejected, Telegram

DATA = Path(os.environ.get("DATA_DIR", "data"))
MODE = os.environ.get("MODE", "run")
# One slow Gemini call can take ~10 minutes with its retries, and the job is killed at 30.
# So each run handles at most a few new reviews and stops starting new ones after a time budget;
# the rest are picked up an hour later. Nothing is lost: a review counts as done only once it is saved.
MAX_NEW_PER_RUN = int(os.environ.get("MAX_NEW_PER_RUN") or 5)
TIME_BUDGET_SEC = int(os.environ.get("TIME_BUDGET_SEC") or 12 * 60)


def quiet_now(now=None):
    """Night hours when new cards wait (QUIET_HOURS "1-9" in QUIET_TZ, the owner 2026-11-02: a review out after 1:00 waits till 9:00): no notification at night,
    and Gemini is asked outside the US evening, when it was overloaded twice. Empty QUIET_HOURS: never."""
    spec = (os.environ.get("QUIET_HOURS") or "").strip()
    if not spec:
        return False
    start, end = (int(x) for x in spec.split("-"))
    hour = (now or datetime.now(timezone.utc)).astimezone(ZoneInfo(os.environ.get("QUIET_TZ") or "Europe/Moscow")).hour
    return start <= hour < end if start < end else (hour >= start or hour < end)


def load(name, default):
    p = DATA / name
    return json.loads(p.read_text()) if p.exists() else default


def save(name, obj):
    DATA.mkdir(exist_ok=True)
    (DATA / name).write_text(json.dumps(obj, ensure_ascii=False, indent=1) + "\n")


def send_card(tg, chat_id, r):
    kb = card.buttons(r, with_callbacks=os.environ.get("WORKER_LIVE") == "1")
    return _rich_card(tg, chat_id, r, kb)


def _rich_card(tg, chat_id, r, kb, message_id=None):
    body = card.rich_html(r)
    saved = r.get("tg_cover") if message_id is not None else None
    if not saved or r.get("new_cover"):
        for url in r.get("covers") or []:
            try:
                data = http.get_bytes(url)
            except Exception as ex:
                print(f"cover download failed ({type(ex).__name__}), trying next")
                continue
            try:
                msg = tg.rich(chat_id, body, kb, cover=data, message_id=message_id)
            except CoverRejected:
                print("Telegram refused the upload, trying next cover")
                continue
            if msg:
                blocks = msg.get("rich_message", {}).get("blocks", [])
                sizes = next((b["photo"] for b in blocks if b.get("type") == "photo"), [])
                # Reuse the actual uploaded image even if the original host goes offline.
                r["tg_cover"] = sizes[-1]["file_id"] if sizes else url
            r.pop("new_cover", None)
            return msg
    # Keep the previous image if a replacement is unavailable.
    return tg.rich(chat_id, body, kb, cover=saved, message_id=message_id)


def edit_card(tg, chat_id, r, kb):
    """Edit in place, retaining support for the legacy photo/text restyle tool."""
    if r.get("tg_kind") == "rich":
        return _rich_card(tg, chat_id, r, kb, r["tg_channel_msg"])
    text = card.caption(r)
    if r.get("tg_kind") != "text" and r.get("new_cover"):
        # the post went out with a wrong cover (a single's, links.fits; set by hand in reviews.json): the first of
        # r["covers"] Telegram takes replaces it, else only the caption changes
        for url in r.get("covers") or []:
            try:
                tg.edit_photo(chat_id, r["tg_channel_msg"], url, text, kb)
                r.pop("new_cover")
                return
            except RuntimeError as ex:
                print(f"new cover {url[:80]} refused ({str(ex)[:150]}), trying next")
        r.pop("new_cover")
    if r.get("tg_kind") != "text":
        try:
            tg.edit_caption(chat_id, r["tg_channel_msg"], text, kb)
            r["tg_kind"] = "photo"
            return
        except RuntimeError as ex:
            if "no caption" not in str(ex):
                raise
    tg.edit_message(chat_id, r["tg_channel_msg"], text, kb)
    r["tg_kind"] = "text"


def refresh_cards(reviews, posts, archive, tg, channel, started):
    """Cards already out: fill in what was missing and edit the channel post (see refresh.py). Returns how many were looked at."""
    wl = os.environ.get("WORKER_LIVE") == "1"
    texts = {p["id"]: p.get("plaintext") for p in posts}
    ratings, notes = load("ratings.json", {}), load("notes.json", {})
    looked = 0
    for r in sorted(reviews, key=lambda x: refresh._ts(x["published"]), reverse=True):
        stage = refresh.due(r)
        if not stage:
            continue
        refresh.add_critics(r, ratings, notes)
        need = refresh.missing(r)
        # a post sent with an older layout keeps it: the data is still filled in (for the site and the bot), the post
        # isn't edited (owner, 2026-11-08: «уже опубликованные в канале не надо переписывать»)
        same_layout = r.get("card_v") == card.CARD_V
        stale = bool(r.get("tg_channel_msg")) and same_layout and (r.get("new_cover") or refresh.shown(r, wl) != r.get("tg_shown"))
        if not (need or stale):  # complete and posted as it is: nothing to do, nothing to write
            continue
        if looked >= refresh.MAX_PER_RUN or time.monotonic() - started > TIME_BUDGET_SEC:
            print("refresh: the rest go next hour")
            break
        looked += 1
        if need:
            print(f"refresh {r['id']} ({stage}): looking up {', '.join(need)}")
            try:
                refresh.fill(r, enrich(r, texts.get(r.get("tnd_id") or r["id"]), archive, use_ai="brief" in need or "about" in need))
            except Exception as ex:
                print(f"refresh {r['id']}: enrich failed ({type(ex).__name__}: {str(ex)[:200]})")
        if (r.get("ai") or {}).get("brief") or stage == refresh.LAST:
            r.pop("brief_pending", None)  # written, or the last try: the card stops promising it
        if r.get("tg_channel_msg") and same_layout and (r.get("new_cover") or refresh.shown(r, wl) != r.get("tg_shown")):
            if not tg:
                print("---- edit ----\n" + card.rich_html(r))
            else:
                try:
                    edit_card(tg, channel, r, card.buttons(r, with_callbacks=wl))
                    r["tg_shown"] = refresh.shown(r, wl)
                    print(f"refresh {r['id']}: channel post updated")
                except Exception as ex:
                    r["refresh_tries"] = r.get("refresh_tries", 0) + 1
                    print(f"refresh {r['id']}: editing the channel post failed ({str(ex)[:200]})")
                    if "message to edit not found" not in str(ex) and r["refresh_tries"] < refresh.MAX_TRIES:
                        continue  # what was found is kept; the post is edited next hour
        refresh.mark(r, stage)
    return looked


def owner_chat(tg):
    if os.environ.get("TELEGRAM_OWNER_ID"):
        return int(os.environ["TELEGRAM_OWNER_ID"])
    known = worker_owner_id()
    if known:
        return known
    # Works only until the Worker is deployed: with a webhook set, Telegram answers getUpdates with 409.
    ups = tg.call("getUpdates", limit=100)
    chats = {u["message"]["chat"]["id"] for u in ups if u.get("message", {}).get("chat", {}).get("type") == "private"}
    if len(chats) != 1:
        sys.exit(f"test mode: expected exactly one private chat with the bot, found {len(chats)}. Set TELEGRAM_OWNER_ID.")
    return chats.pop()


def worker():
    """The Worker's address and the secret Actions call it with (lmn/watch.py)."""
    return watch.worker(DATA)


def worker_owner_id():
    """The owner's Telegram id as the Worker knows it (it found it on the first deploy). None if there's no Worker yet."""
    url, secret = worker()
    if not url:
        return None
    try:
        return http.get_json(url + "/api/owner/id", headers={"Authorization": f"Bearer {secret}"}).get("owner_id")
    except Exception as ex:
        print(f"worker owner id unavailable: {type(ex).__name__}")
        return None


def owner_statuses():
    """The owner's marks for the channel's pinned list, if the Worker is up and the 'show in channel' switch is on."""
    url, secret = worker()
    if not url:
        return {}
    try:
        d = http.get_json(url + "/api/owner/channel-marks", headers={"Authorization": f"Bearer {secret}"})
        return d.get("marks", {})
    except Exception as ex:
        print(f"worker marks unavailable: {type(ex).__name__}")
        return {}


FOLLOW_WINDOW = timedelta(days=3)  # a review older than this is no longer news to its artist's followers


def tell_followers(reviews):
    """Hand the Worker each newly posted card, so it messages the people who follow that artist. Unsent ones (the
    Worker was down, Telegram rejected a send temporarily, or the run used up its budget) go again with the next
    check. The Worker guards against duplicate sends and leaves ambiguous sends alone."""
    url, secret = worker()
    now = datetime.now(timezone.utc)
    todo = [r for r in reviews if r.get("tg_channel_msg") and not r.get("followers_told")
            and now - refresh._ts(r["published"]) <= FOLLOW_WINDOW]
    if not (url and todo):
        return False
    payload = [{"id": r["id"], "artist_name": r["artist_name"], "mbid": (r.get("artist") or {}).get("mbid"), "album": r["album"],
                "score": f"{EMOJI[color(r.get('score'), r.get('not_good'), r.get('classic'))]} {card.score_text(r)}",
                "msg": r["tg_channel_msg"]} for r in todo]
    try:
        d = json.loads(http.request(url + "/api/new-reviews", method="POST", json_body={"reviews": payload},
                                    headers={"Authorization": f"Bearer {secret}"}))
        if not d.get("ok"):
            raise ValueError("no ok")
    except Exception as ex:  # a Worker deployed before this feature answers any path with plain text
        print(f"worker: telling followers failed ({type(ex).__name__}); retrying next hour")
        return False
    # the Worker tells many followers in portions: a review it lists as pending goes to it again with the next check
    pending = {str(i) for i in d.get("pending") or []}
    for r in todo:
        if str(r["id"]) not in pending:
            r["followers_told"] = True
    # no count of messages sent: the log is public, and it would show how many people follow which artist
    print(f"followers: {len(todo)} new card(s) handed to the Worker" + ("; some wait for the next check" if pending else ""))
    return True


def bare(rev):
    """A card with only what TND itself gave us, for when enrichment crashed (empty field beats broken pipeline)."""
    r = dict(rev, ai={}, artist={}, links={}, previous=[], previous_unsure=0, covers=[c for c in [rev.get("thumb")] if c])
    if not r.get("artist_name"):
        r["artist_name"], r["album"] = r["title"], ""
    return r


def fetch_review_sources(seeding):
    since = (datetime.now(timezone.utc) - timedelta(days=60)).strftime("%Y-%m-%dT%H:%M:%SZ")
    try:
        response = tnd.fetch_posts(limit=50 if seeding else 15, with_text=True, since=since if seeding else None)
        posts = sorted(response["posts"], key=lambda p: p["published_at"])
    except Exception as ex:
        print(f"::warning::The Needle Drop unavailable ({type(ex).__name__})")
        posts = None

    # It can take days for the site to publish the post for a video, and some never appear there.
    try:
        uploads = youtube.latest_uploads()
        youtube.report_unrecognised(uploads, verbose=MODE == "dry")
    except Exception as ex:
        print(f"::warning::YouTube unavailable ({type(ex).__name__})")
        uploads = None
    if posts is None and uploads is None:
        sys.exit("stopped: no review source available (The Needle Drop and YouTube)")
    return posts, uploads


def complete_archive(archive):
    """Fill the initial archive when TND is reachable, preserving reviews saved during an outage."""
    history = [archive_entry(tnd.parse_post(p)) for p in tnd.fetch_all_light()]
    ids = {a["id"] for a in archive}
    videos = {a["video_id"] for a in archive if a.get("video_id")}
    return archive + [a for a in history if a["id"] not in ids and a.get("video_id") not in videos]


def main():
    started = time.monotonic()
    if MODE == "run":  # the watchdog: the Worker tells the owner when checks stop coming (lmn/watch.py)
        watch.heartbeat(DATA)
    reviews = [tnd.retitle_entry(r) for r in load("reviews.json", [])]
    state = load("state.json", {})
    archive = load("archive.json", [])
    for a in archive:  # old entries were saved before tnd.tidy_album existed
        tnd.tidy_entry(a)

    seeding = not state.get("seeded")
    posts, uploads = fetch_review_sources(seeding)
    tnd_available = posts is not None
    youtube_expected = bool((os.environ.get("YOUTUBE_API_KEY") or "").strip())
    sources_ready = tnd_available and (uploads is not None or not youtube_expected)
    posts = posts if tnd_available else []

    if not archive or state.get("archive_bootstrap_pending"):
        archive_ready = False
        if tnd_available:
            try:
                print("building archive index from TND…")
                archive = complete_archive(archive)
                archive_ready = True
                print(f"archive: {len(archive)} reviews")
            except Exception as ex:
                print(f"::warning::The Needle Drop archive unavailable ({type(ex).__name__})")
        if archive_ready:
            state.pop("archive_bootstrap_pending", None)
        elif not state.get("archive_bootstrap_pending"):
            # The next run must retry the full archive even if this one saves some new reviews.
            state["archive_bootstrap_pending"] = True
            if MODE == "run":
                save("state.json", state)
    arch_ids = {a["id"] for a in archive}
    arch_videos = {a["video_id"] for a in archive if a.get("video_id")}

    if MODE == "test":
        # The newest review anywhere, even if it is already in the channel: a card for the owner only, nothing saved.
        everything, _ = youtube.plan(posts, uploads, [], seeding=False)
        if not everything:
            sys.exit("test mode: no review to send from the available sources")
        item = everything[-1]
        r = next((x for x in reviews if x["id"] == item["rev"]["id"] or (x.get("video_id") and x.get("video_id") == item["rev"].get("video_id"))), None)
        r = r or enrich(item["rev"], item["text"], archive)
        tg = Telegram()
        send_card(tg, owner_chat(tg), r)
        print("test card sent to the owner's private chat:", r["title"])
        return

    tg = Telegram() if MODE == "run" else None
    channel = (os.environ.get("TELEGRAM_CHANNEL") or "").strip()
    new, upgrades = youtube.plan(posts, uploads, reviews, seeding)
    for old, site_rev in upgrades:
        print(f"site post appeared for {old['id']}: linking its transcript page")
        youtube.apply_upgrade(old, site_rev)
    if MODE == "dry" and os.environ.get("DRY_LIMIT"):
        new = new[-int(os.environ["DRY_LIMIT"]):]
    print(f"{len(new)} new review(s), {sum(i['card'] for i in new)} with a card{' (seeding)' if seeding else ''}")
    done, cards, failed = 0, 0, None
    album_cache = load("albums.json", {}) if new else {}
    imported = aoty_top.reviewed([item["rev"] for item in new], load("aoty_top.json", {})) if new else {}
    ratings = load("ratings.json", {})
    quiet = quiet_now()
    for item in new:
        # out after 1:00 and it is still night: this one and the rest, in publishing order, go out at 9:00
        # (one out at 0:30 and noticed at 1:05 goes now: the owner counts by the review's own time)
        if item["card"] and quiet and quiet_now(refresh._ts(item["rev"]["published"])):
            print(f"quiet hours ({os.environ.get('QUIET_HOURS')}): new cards wait")
            break
        if item["card"] and cards >= MAX_NEW_PER_RUN:
            print(f"limit of {MAX_NEW_PER_RUN} cards per run reached; the rest go next hour")
            break
        if done and time.monotonic() - started > TIME_BUDGET_SEC:
            print("time budget used up; the rest go next hour")
            break
        rev = item["rev"]
        # Reviews without a card (seeding, or found too late) only fill the list and the site: no Gemini there,
        # its free daily limit is for new cards.
        try:
            r = enrich(rev, item["text"], archive, use_ai=item["card"])
        except Exception as ex:  # a broken source must not stop the card
            print(f"enrich failed for {rev['id']} ({type(ex).__name__}: {str(ex)[:200]}), posting a bare card")
            r = bare(rev)
        if not r.get("track"):
            apply_album_data(r, aoty_top.with_tracklist(album_cache.get(r["id"]), imported.get(r["id"])))
        if item["card"]:
            cards += 1
            refresh.add_critics(r, ratings)
            if not (r.get("ai") or {}).get("brief") and (os.environ.get("GEMINI_API_KEY") or "").strip():
                r["brief_pending"] = 1  # Gemini was tried and failed: the card says it comes later (refresh.py)
            if tg:
                try:
                    msg = send_card(tg, channel, r)
                except Exception as ex:
                    # Not saved, so it is retried next hour. Stop here to keep the channel in publishing order.
                    failed = f"{type(ex).__name__}: {str(ex)[:300]}"
                    print(f"posting {rev['id']} failed: {failed}")
                    break
                r["tg_channel_msg"] = msg["message_id"]
                r["tg_kind"] = "rich"
                r["tg_shown"] = refresh.shown(r, os.environ.get("WORKER_LIVE") == "1")
                r["card_v"] = card.CARD_V  # the layout it went out with: an older one is never edited (refresh_cards)
            else:
                print("----\n" + card.rich_html(r) + "\n" + json.dumps(card.buttons(r), ensure_ascii=False))
        r["refreshed"] = refresh.passed_stages(r)  # just looked up: a stage already behind it is not repeated
        reviews.append(r)
        done += 1
        if r["id"] not in arch_ids and not (r.get("video_id") and r["video_id"] in arch_videos):
            archive.append(archive_entry(r))
            arch_ids.add(r["id"])
            if r.get("video_id"):
                arch_videos.add(r["video_id"])
        # save after every review so a crash later never re-posts this one
        save("reviews.json", reviews)
        save("archive.json", archive)
    complete = done == len(new)
    new = new[:done]
    if not seeding and refresh_cards(reviews, posts, archive, tg, channel, started):
        save("reviews.json", reviews)
        save("archive.json", archive)
    if upgrades and not new:  # nothing else would save them
        save("reviews.json", reviews)

    items = card.list_items(reviews)
    list_changed = load("list.json", {}).get("items") != items
    if list_changed:  # otherwise every hourly run would commit a new timestamp
        save("list.json", {"updated": datetime.now(timezone.utc).isoformat(timespec="seconds"), "items": items})
    if new or seeding or list_changed or not state.get("channel_pinned_id") or state.get("pin_v") != card.PIN_V:
        text = card.render_list(items, owner_statuses())
        if tg:
            if state.get("channel_pinned_id"):
                try:
                    tg.edit_message(channel, state["channel_pinned_id"], text)
                except RuntimeError as ex:
                    if "message to edit not found" not in str(ex):
                        raise
                    print("pinned list was deleted in the channel; posting a new one")
                    state.pop("channel_pinned_id")
            if not state.get("channel_pinned_id"):
                msg = tg.send_message(channel, text, silent=True)
                tg.pin(channel, msg["message_id"])
                state["channel_pinned_id"] = msg["message_id"]
            state["pin_v"] = card.PIN_V
        else:
            print("---- pinned ----\n" + text)
    if tg and not seeding:
        tell_followers(reviews)
    if tg:
        # Resend the current list even if it did not change, in case the last sync failed.
        url, secret = worker()
        if url:
            try:
                http.request(url + "/api/refresh-lists", method="POST", json_body={"items": items}, headers={"Authorization": f"Bearer {secret}"})
            except Exception as ex:
                print(f"worker refresh failed: {type(ex).__name__}")
    if not state.get("archive_bootstrap_pending") and (DATA / decade_tens.FILENAME).exists():
        added = decade_tens.add_to_archive(archive)
        if added:
            print(f"These Albums Are 10s: {added} archive entries added")
    # An unfinished seed must not turn old reviews from a returning source into channel cards.
    if complete and sources_ready:
        state["seeded"] = True
    save("reviews.json", reviews)
    save("archive.json", archive)
    if MODE == "run":
        save("state.json", state)
    if failed:
        sys.exit(f"stopped: a card could not be posted ({failed}); it will be retried next hour")


if __name__ == "__main__":
    main()
