"""MusicBrainz lookups. Max 1 request/second, User-Agent required. Any failure -> None."""
import re
import time
import urllib.parse
import unicodedata

from . import http

BASE = "https://musicbrainz.org/ws/2"
_last = [0.0]


def _get(path, **params):
    wait = 1.1 - (time.time() - _last[0])
    if wait > 0:
        time.sleep(wait)
    _last[0] = time.time()
    params["fmt"] = "json"
    return http.get_json(f"{BASE}/{path}?{urllib.parse.urlencode(params)}")


def norm(s):
    s = unicodedata.normalize("NFKD", s or "").encode("ascii", "ignore").decode().lower()
    s = s.replace("&", "and")
    return re.sub(r"[^a-z0-9]+", "", s)


def _title_key(title):
    """Compare title spelling across punctuation and accents, retaining every writing system."""
    return "".join(c for c in unicodedata.normalize("NFKD", (title or "").casefold()) if c.isalnum())


def _q(s):
    return '"' + s.replace('"', " ").replace("\\", " ") + '"'


def find_release_group(artist, album):
    """Return dict(rg_id, artist_id, artist_name, title, type, date) or None if not confidently matched."""
    try:
        res = _get("release-group", query=f"releasegroup:{_q(album)} AND artist:{_q(artist)}", limit=5)
    except http.HttpError as e:
        print(f"musicbrainz search failed: {e.status}")
        return None
    na, nt = norm(artist), norm(album)
    matches = []
    for rg in res.get("release-groups", []):
        credit = rg.get("artist-credit") or []
        names = norm("".join(c.get("name", "") + c.get("joinphrase", "") for c in credit))
        first = credit[0]["artist"] if credit and "artist" in credit[0] else None
        if rg.get("score", 0) >= 90 and norm(rg.get("title")) == nt and first and (names == na or norm(first["name"]) == na or na in names):
            matches.append((rg, first))
    if not matches:
        return None
    # A title track often exists as a single too; prefer the album/EP.
    pref = {"Album": 0, "EP": 1, None: 2, "Other": 2, "Broadcast": 3, "Single": 4}
    rg, first = min(matches, key=lambda m: pref.get(m[0].get("primary-type"), 2))
    # A local edition can precede the releases with the artist's album title in the search results.
    title = _title_key(rg.get("title"))
    releases = sorted(rg.get("releases") or [], key=lambda r: (
        r.get("status") not in ("Official", None),
        _title_key(r.get("title")) != title,
    ))
    return {
        "rg_id": rg["id"],
        "artist_id": first["id"],
        "artist_name": first["name"],
        "title": rg.get("title"),
        "type": rg.get("primary-type"),
        "secondary": rg.get("secondary-types", []),
        "date": rg.get("first-release-date"),
        "releases": [r["id"] for r in releases],
    }


def artist_info(artist_id):
    try:
        d = _get(f"artist/{artist_id}", inc="aliases+release-groups")
    except http.HttpError:
        return None
    span = d.get("life-span") or {}
    rgs = [rg for rg in d.get("release-groups", []) if rg.get("primary-type") == "Album" and not rg.get("secondary-types")]
    return {
        "type": d.get("type"),
        "country": d.get("country"),
        "area": (d.get("area") or {}).get("name"),
        "begin": span.get("begin"),
        "end": span.get("end"),
        "aliases": sorted({a["name"] for a in d.get("aliases", []) if a.get("name") != d.get("name")})[:6],
        "albums": sorted((rg.get("first-release-date") or "", rg["id"], rg.get("title")) for rg in rgs),
    }


def cover_url(rg_id):
    return f"https://coverartarchive.org/release-group/{rg_id}/front-500"


def release_details(release_ids, named=None):
    """Choose a timed tracklist, preferring an edition whose titles agree with the tracks the reviewer names."""
    out = {"duration_min": None, "bandcamp": None, "smartlink": None, "apple": None, "tracks": None}
    names = {_title_key(title) for title in named or ()} - {""}
    best = (0, False)
    for rid in release_ids[:3]:
        try:
            d = _get(f"release/{rid}", inc="recordings+url-rels")
        except http.HttpError:
            continue
        apple = None
        for rel in d.get("relations", []):
            u = (rel.get("url") or {}).get("resource", "")
            if not apple and re.fullmatch(r"https://music\.apple\.com/[a-z]{2}/album/(?:[^/?]+/)?\d+(?:\?[^#]*)?", u):
                apple = u.split("?")[0]
            if "bandcamp.com" in u and not out["bandcamp"]:
                out["bandcamp"] = u
            if not out["smartlink"] and is_smartlink(u):
                out["smartlink"] = u
        tracks = [t for m in d.get("media", []) for t in m.get("tracks", [])]
        # MusicBrainz pseudo-releases are alternative presentations, including translations and transliterations.
        if d.get("status") != "Pseudo-Release" and tracks and all(t.get("length") for t in tracks):
            recordings = [(t.get("recording") or {}).get("title") for t in tracks]
            titles = [t.get("title") or recording for t, recording in zip(tracks, recordings)]
            matches = len(names.intersection(map(_title_key, titles)))
            recording_matches = len(names.intersection(map(_title_key, recordings)))
            # Multiple matches can confirm that a translated edition points to recordings with the original titles.
            use_recordings = (all(recordings) and recording_matches >= matches + 2
                              and recording_matches * 2 >= len(names))
            if use_recordings:
                titles, matches = recordings, recording_matches
            rank = (matches if matches >= 2 else 0, not use_recordings)
            if not out["tracks"] or rank > best:
                best = rank
                out["apple"] = apple  # the streaming ID for the edition that supplied the tracklist
                out["duration_min"] = round(sum(t["length"] for t in tracks) / 60000)
                out["tracks"] = [{"title": title, "sec": round(t["length"] / 1000)} for title, t in zip(titles, tracks)]
        elif not out["tracks"] and apple and not out["apple"]:
            out["apple"] = apple
        if out["tracks"] and out["bandcamp"] and (len(names) < 2 or best == (len(names), True)):
            break
    return out


# Link-aggregator pages ("smart links") that labels and artists make for a release: one page with every service.
SMARTLINK_HOSTS = ("lnk.to", "ffm.to", "fanlink.tv", "fanlink.to", "smarturl.it", "orcd.co", "found.ee", "hypeddit.com",
                   "ditto.fm", "linkfire.com", "song.link", "album.link", "odesli.co", "distrokid.com/hyperfollow",
                   "push.fm", "show.co", "bfan.link", "sml.to", "nfan.link", "sng.to", "x-l.co", "vyd.co", "songwhip.com")


def is_smartlink(url):
    rest = url.lower().split("://", 1)[-1]
    host = rest.split("/", 1)[0].removeprefix("www.")
    for h in SMARTLINK_HOSTS:
        if "/" in h:
            if (host + rest[len(rest.split("/", 1)[0]):]).startswith(h):
                return True
        elif host == h or host.endswith("." + h):
            return True
    return False
