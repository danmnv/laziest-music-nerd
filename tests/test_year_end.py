"""List Week goes through the real Python entry point with fake YouTube, Gemini and Worker I/O."""
import json
import unittest
from datetime import datetime, timezone
from unittest.mock import patch

from lmn import year_end as ye

NOW = datetime(2026, 12, 16, 12, tzinfo=timezone.utc)
ID = "mTkik_PXGnY"
# Release labels, not transcript order; the title and labels are from the official YouTube description.
MENTIONS = [
    ("Isobel", "scarlet"),
    (".idk.", "e.t.d.s."),
    ("leroy", "status update music"),
    ("The Femcels", "I Have to Get Hotter"),
    ("horsegiirL", "NATURE IS HEALING"),
    ("2hollis", "Pirouette"),
    ("Odor Eater", "But for Who?"),
    ("Slayyyter", "wor$t man in america"),
    ("slayr", "Half Blood (BloodLuxe)"),
]
UPLOAD = {"video_id": ID, "published": "2026-12-16T03:00:00Z", "title": "Honorable Mentions of 2026",
          "desc": "\n\n".join(f"{a} - {b}\nListen: https://example.test\nReview: • {a} - {b} ALBUM REVIEW"
                              for a, b in MENTIONS) + "\n=====\nIgnore - Footer"}
# Public 2025 source: theneedledrop.com/opinion/worst-albums-of-2025/. The video description is alphabetical;
# the creator's numbered account has the opposite presentation (10 down to 1).
WORST = [
    ("Tame Impala", "Deadbeat"), ("JACKBOYS & Travis Scott", "JACKBOYS 2"),
    ("Royel Otis", "hickey"), ("mgk", "Lost Americana"), ("Morgan Wallen", "I'm the Problem"),
    ("Jessie Murph", "Sex Hysteria"), ("Lil Darkie", "USD"), ("Sleep Token", "Even in Arcadia"),
    ("KILL KARL", "SUCK ON MY ALBUM"), ("Will Smith", "Based on a True Story"),
]


def answer(pairs, ranked=False):
    return {"complete": True, "items": [
        {"artist": a, "album": b, "rank": len(pairs) - i if ranked else None,
         "rank_source": "spoken" if ranked else None, "at": 20 + i * 42}
        for i, (a, b) in enumerate(pairs)
    ]}


class YearEndTest(unittest.TestCase):
    def test_symbol_labels_round_trip_only_as_an_explicit_pair(self):
        artist, album = "☆★" * 6, "● ○ ● ○"
        upload = {"video_id": ID, "desc": f"{artist} - {album}"}
        spec = (2026, "best", 1)
        label = "SYMBOL_RELEASE_0"
        for title in (label, "other"):
            data = {"complete": True, "items": [{"artist": label, "album": title, "at": 10,
                                                 "rank": 1, "rank_source": "shown"}]}
            raw = {"candidates": [{"content": {"parts": [{"text": json.dumps(data)}]}}]}
            with patch.object(ye.gemini, "generate", return_value=("mock", raw)) as ai:
                answer = ye.analyse(upload, spec, "mock", "flash")
                self.assertIn(label, ai.call_args.args[0]["contents"][0]["parts"][1]["text"])
            rows = ye.confirmed_items(answer, spec, ye.description_items(upload["desc"]))
            self.assertEqual(rows, [{"artist": artist, "album": album, "rank": 1}] if title == label else None)

    def test_recognises_fantanos_year_end_titles_only(self):
        for title, spec in {
            "Honorable Mentions of 2026": (2026, "mentions", None),
            "Honourable Mentions for 2026": (2026, "mentions", None),
            "Top 50 Albums of 2025": (2025, "best", 50),
            "The 10 Worst Albums of 2026": (2026, "worst", 10),
            "Worst Albums of 2025": (2025, "worst", None),
            "Top 15 EPs of 2025": (2025, "eps", 15),
            "Best Albums of 2026 So Far": None,
            "TND Writers' Honorable Mentions of 2026": None,
            "LET'S ARGUE: Worst & Overrated Albums of 2025": None,
            "Worst Album Art of 2026": None,
            "Artist: Worst to Best": None,
            "Artist - Best Albums of 2026 ALBUM REVIEW": None,
            "Top 10 Worst Songs of 2026": (2026, "worst_songs", 10),
            "Top 50 Tracks of 2026": (2026, "best_songs", 50),
            "Top 50 Singles of 2021": (2021, "best_songs", 50),
            "Top 50 Songs of 2025": (2025, "best_songs", 50),
            "Top 10 Songs of 2026 So Far": None,
            "LIST WEEK: Top 50 Albums of 2027!": (2027, "best", 50),
            "Top 15 EPs of 2027 (List Week)": (2027, "eps", 15),
            "List Week 2027 | Special Picks": (2027, "special", None),
            "List Week 2027 Reaction": None,
        }.items():
            with self.subTest(title=title):
                self.assertEqual(ye.list_spec(title), spec)

    def test_starts_with_current_honorable_mentions_not_past_list_week_or_regular_review(self):
        later = dict(UPLOAD, title="Top 50 Albums of 2026", video_id="top2026_abc", published="2026-12-16T05:00:00Z")
        ordinary = dict(UPLOAD, title="Isobel - scarlet ALBUM REVIEW", video_id="review_2026")
        past = dict(UPLOAD, title="Top 50 Albums of 2025", video_id="gFwdyAkueB4", published="2025-12-21T12:00:00Z")
        ids = [u["video_id"] for u, _ in ye.candidates([later, past, ordinary, UPLOAD, UPLOAD], NOW)]
        self.assertEqual(ids, [ID, later["video_id"]])
        january = datetime(2027, 1, 4, 12, tzinfo=timezone.utc)
        self.assertEqual(len(ye.candidates([UPLOAD], january)), 1)
        self.assertEqual(ye.candidates([UPLOAD], datetime(2027, 1, 16, tzinfo=timezone.utc)), [])

    def test_honorable_mentions_never_numbered_and_in_video_order(self):
        known = ye.description_items(UPLOAD["desc"])
        self.assertEqual(len(known), 9)
        # Deliberately different mock video order; the real video still needs analysis, not guessed description order.
        mock_order = [MENTIONS[1], MENTIONS[0], *MENTIONS[2:]]
        raw = answer([("IDK", mock_order[0][1]), *mock_order[1:]])
        rows = ye.confirmed_items(raw, (2026, "mentions", None), known)
        self.assertEqual([(r["artist"], r["album"]) for r in rows], mock_order)
        self.assertTrue(all(r["rank"] is None for r in rows))

    def test_symbol_only_ep_requires_exact_match(self):
        known = ye.description_items("Jane Remover - ♡")
        spec = (2025, "eps", 1)
        self.assertTrue(ye.confirmed_items(answer([("Jane Remover", "♡")], True), spec, known))
        self.assertIsNone(ye.confirmed_items(answer([("Jane Remover", "♥")], True), spec, known))

    def test_song_links_follow_names_not_ranks_or_reactions(self):
        pairs = [("Z", "Title ft. Guest"), ("A", "Another")]
        desc = ("A - Another\nhttps://youtu.be/aaaaaaaaaaa?si=abc\nReaction: https://youtu.be/ccccccccccc\n"
                "Z - Title ft. Guest\nhttps://www.youtube.com/watch?v=bbbbbbbbbbb\n=====\nOther - Footer")
        spec = ye.list_spec("Top 2 Worst Songs of 2026")
        rows = ye.confirmed_items(answer(pairs, True), spec, ye.description_items(desc), ye.song_links(desc, ID))
        self.assertEqual([(r["rank"], r["song_id"]) for r in rows], [(2, "bbbbbbbbbbb"), (1, "aaaaaaaaaaa")])
        for invalid in ("", "Reaction: https://youtu.be/ccccccccccc", "https://youtu.be/" + ID,
                        "https://youtu.be/bbbbbbbbbbb", "https://youtu.be.example.org/aaaaaaaaaaa"):
            links = ye.song_links(desc.replace("https://youtu.be/aaaaaaaaaaa?si=abc", invalid), ID)
            self.assertEqual(list(links.values()), [] if invalid.endswith("/bbbbbbbbbbb") else ["bbbbbbbbbbb"])
        self.assertEqual(len(ye.confirmed_items(answer(pairs, True), spec, {}, {})), 2)

    def test_worst_list_keeps_original_countdown_not_alphabetical_description(self):
        known = ye.description_items("\n".join(f"{a} - {b}" for a, b in sorted(WORST)))
        rows = ye.confirmed_items(answer(WORST, ranked=True), (2025, "worst", None), known)
        self.assertEqual([(x["rank"], x["artist"]) for x in rows], [(10 - i, a) for i, (a, _) in enumerate(WORST)])

    def test_rejects_unknown_positions_wrong_count_order_and_description_conflict(self):
        names = [("Zebra", "A"), ("Bird", "B"), ("Aardvark", "C")]
        known = ye.description_items("00:35 #3. Zebra - A\n1:02 #2. Bird - B\n01:02:12 #1. Aardvark - C")
        spec = (2026, "best", 3)
        self.assertEqual([x[-1] for x in known.values()], [3, 2, 1])
        for mut in (
            lambda a: a.update(complete=False),
            lambda a: a["items"].pop(),
            lambda a: a["items"][1].update(rank=None),
            lambda a: a["items"][1].update(rank_source=None),
            lambda a: a["items"][1].update(at=0),
            lambda a: a["items"][1].update(artist="Wrong artist"),
            lambda a: [r.update(rank=i + 1) for i, r in enumerate(a["items"])],
        ):
            data = answer(names, True)
            mut(data)
            self.assertIsNone(ye.confirmed_items(data, spec, known))

    def test_run_requests_one_public_analysis_then_submits_complete_list(self):
        raw = {"candidates": [{"finishReason": "STOP", "content": {"parts": [{"text": json.dumps(answer(MENTIONS))}]}}]}
        with (
            patch.dict("os.environ", {"MODE": "run", "QUIET_HOURS": "", "GEMINI_API_KEY": "mock"}),
            patch.object(ye.watch, "worker", return_value=("https://worker.test", "secret")),
            patch.object(ye.youtube, "latest_uploads", return_value=[UPLOAD]),
            patch.object(ye.gemini, "generate", return_value=("fake", raw)) as ai,
            patch.object(ye.http, "get_json", side_effect=[{"ok": True, "status": "analyse"},
                                                          {"ok": True, "status": "posted"}]) as worker,
        ):
            ye.run(NOW)
        self.assertEqual(ai.call_count, 1)
        parts = ai.call_args.args[0]["contents"][0]["parts"]
        self.assertEqual(parts[0], {"fileData": {"fileUri": f"https://www.youtube.com/watch?v={ID}"}})
        self.assertNotIn("secret", parts[1]["text"])
        self.assertEqual(worker.call_args_list[0].kwargs["json_body"], {"video_id": ID, "analyse": True})
        sent = worker.call_args_list[1].kwargs["json_body"]
        self.assertEqual(sent["video_id"], ID)
        self.assertEqual(sent["list"]["kind"], "mentions")
        self.assertEqual(len(sent["list"]["items"]), 9)

    def test_pending_or_already_posted_list_does_not_spend_gemini(self):
        with (
            patch.dict("os.environ", {"MODE": "run", "QUIET_HOURS": "", "GEMINI_API_KEY": "mock"}),
            patch.object(ye.watch, "worker", return_value=("https://worker.test", "secret")),
            patch.object(ye.youtube, "latest_uploads", return_value=[UPLOAD]),
            patch.object(ye.gemini, "generate") as ai,
            patch.object(ye.http, "get_json", return_value={"ok": True, "status": "already_posted"}) as worker,
        ):
            ye.run(NOW)
        worker.assert_called_once()
        ai.assert_not_called()

    def test_test_and_dry_modes_do_not_even_fetch_video(self):
        for mode in ("test", "dry"):
            with patch.dict("os.environ", {"MODE": mode}), patch.object(ye.watch, "worker") as worker:
                ye.run(NOW)
                worker.assert_not_called()

    def test_top_50_ends_before_signed_editor_shout_out(self):
        pairs = [(f"Artist {i}", f"Song {i}") for i in range(50)]
        main = "\n".join(f"{a} - {b}\nhttps://youtu.be/{i:011d}" for i, (a, b) in enumerate(pairs))
        for note in ("& i'll shout out a handful of my favs by artists who didn't make Anthony's list 🫶🏻 - austen",
                     "I’ll shout out artists who did not make Fantano’s list — editor"):
            desc = main + "\n" + note + "\nOther - Pick\nhttps://youtu.be/aaaaaaaaaaa"
            known, links = ye.description_items(desc), ye.song_links(desc, ID)
            self.assertEqual((len(known), len(links)), (50, 50))
            rows = ye.confirmed_items(answer(pairs[::-1], True), ye.list_spec("Top 50 Songs of 2026"), known, links)
            self.assertEqual((rows[0]["rank"], rows[0]["song_id"]), (50, "00000000049"))
        self.assertEqual(len(ye.description_items(main + "\nShout Out - My List")), 51)

    def test_signed_editor_notes_are_not_extra_albums_or_songs(self):
        for note, url in [("i'll give a dishonorable mention to another record lol - austen",
                           "https://www.youtube.com/watch?v=aaaaaaaaaaa"),
                          ("I’ll give a dishonourable mention to another tune — editor",
                           "https://www.youtube.com/shorts/aaaaaaaaaaa")]:
            desc = ("B - Song\nhttps://youtu.be/bbbbbbbbbbb\nA - Another\nhttps://youtu.be/ccccccccccc\n"
                    + note + "\n" + url + "\nEditor's picks:\nD - Extra\nhttps://youtu.be/ddddddddddd")
            known = ye.description_items(desc)
            self.assertEqual(len(known), 2)
            self.assertEqual(len(ye.song_links(desc, ID)), 2)
            rows = ye.confirmed_items(answer([("A", "Another"), ("B", "Song")], True),
                                      ye.list_spec("Worst Albums of 2026"), known)
            self.assertEqual([r["rank"] for r in rows], [2, 1])

    def test_no_links_still_analyzes_and_never_previews_a_ranking(self):
        title = "Top 2 Songs of 2026"
        pairs = [("Z", "Song"), ("A", "Another")]
        full = answer(pairs, True)
        for last in (full, None, dict(full, complete=False)):
            with (
                patch.dict("os.environ", {"MODE": "run", "QUIET_HOURS": "", "GEMINI_API_KEY": "mock"}),
                patch.object(ye.watch, "worker", return_value=("https://worker.test", "secret")),
                patch.object(ye.youtube, "latest_uploads", return_value=[dict(UPLOAD, title=title, desc="")]),
                patch.object(ye, "analyse", side_effect=[TimeoutError, {"items": []}, last]) as ai,
                patch.object(ye.http, "get_json", side_effect=[{"ok": True, "status": "analyse"},
                                                              {"ok": True, "status": "posted"}]) as worker,
            ):
                ye.run(NOW)
            self.assertTrue(worker.call_args_list[0].kwargs["json_body"]["analyse"])
            self.assertEqual(tuple(c.args[-1] for c in ai.call_args_list), ye.MODELS)
            body = worker.call_args.kwargs["json_body"]
            self.assertNotIn("preview", body)
            if last is full:
                self.assertEqual([x["rank"] for x in body["list"]["items"]], [2, 1])
            else:
                self.assertEqual(bool(body["review"]["items"]), bool(last))

    def test_helium_video_response(self):
        raw = {"status": "completed", "steps": [{"type": "model_output", "content": [
            {"type": "text", "text": json.dumps(answer(MENTIONS))}]}]}
        with patch.object(ye.http, "get_json", return_value=raw) as api:
            self.assertEqual(ye.analyse(UPLOAD, ye.list_spec(UPLOAD["title"]), "mock", "gemini-helium"),
                             answer(MENTIONS))
            self.assertIn(ID, api.call_args.kwargs["json_body"]["input"][1]["uri"])

    def test_description_labels_respect_season_and_exclusions(self):
        for title, desc, expected in [
            ("Odd picks", "LIST WEEK 2026 HAS STARTED!!!", (2026, "special", None)),
            ("Odd picks", "Welcome to List Week 2026!", (2026, "special", None)),
            ("Odd picks", "First\nSecond\nThird\n#ListWeek", (2026, "special", None)),
            ("Top 50 Songs", "List Week: day 3", (2026, "best_songs", 50)),
            ("Odd picks", "See you next List Week!", (2026, "possible", None)),
            ("Most Disappointing Releases of 2026", "", (2026, "possible", None)),
            ("UNDERRATED ALBUMS", "#music #underrated", None),
            ("Odd picks", "List Week 2025!", None),
            ("Odd picks", "List Week: https://example.test", None),
            ("Odd picks", "Intro\n=====\n#ListWeek", None),
            ("Best Albums So Far", "#ListWeek", None),
            ("Band - Album ALBUM REVIEW", "#ListWeek", None),
            ("List Week 2026 trailer", "#ListWeek", None),
            ("Ordinary interview", "", None),
        ]:
            with self.subTest(title=title, desc=desc):
                upload = dict(UPLOAD, title=title, desc=desc, published="2027-01-02T03:00:00Z")
                found = ye.candidates([upload], datetime(2027, 1, 3, tzinfo=timezone.utc))
                self.assertEqual(found[0][1] if found else None, expected)

    def test_possible_only_warns_and_failed_delivery_has_its_own_warning(self):
        odd = dict(UPLOAD, title="Odd picks", desc="Maybe part of List Week")
        special = dict(UPLOAD, title="New category", desc="#ListWeek", video_id="zzzzzzzzzzz")
        with (
            patch.dict("os.environ", {"MODE": "run", "QUIET_HOURS": "", "GEMINI_API_KEY": "mock"}),
            patch.object(ye.watch, "worker", return_value=("https://worker.test", "secret")),
            patch.object(ye.youtube, "latest_uploads", return_value=[odd, special]),
            patch.object(ye, "analyse") as ai,
            patch.object(ye.http, "get_json", side_effect=[{"ok": True, "status": s}
                         for s in ("notified", "uncertain", "notified")]) as worker,
        ):
            ye.run(NOW)
        ai.assert_not_called()
        self.assertEqual([call.kwargs["json_body"] for call in worker.call_args_list], [
            {"video_id": ID, "warning": "possible"},
            {"video_id": special["video_id"], "preview": {"title": special["title"], "kind": "special"}},
            {"video_id": special["video_id"], "warning": "delivery"},
        ])
