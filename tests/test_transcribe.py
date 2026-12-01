"""Transcripts of archive reviews that are only a video (lmn/transcribe.py), and Luna's descriptions from them
(lmn/briefs.py)."""
import json
import os
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from lmn import briefs, gemini, llm, transcribe, transcribe_quota

SPOKEN = ("Hi everyone, Anthony Fantano here, the internet's busiest music nerd, and it's time for a review of the new "
          "Artist 1 album, Album 1. ") * 24


def arch(i, published, video=True, **kw):
    return {"id": f"{i:024x}", "artist_name": f"Artist {i}", "album": f"Album {i}", "published": published, "score": 7,
            "genres": ["noise rock"], **({"video_id": f"v{i}"} if video else {}), **kw}


def gemini_answer(text, finish="STOP"):
    return {"candidates": [{"content": {"parts": [{"text": text}]}, "finishReason": finish}]}


class Todo(unittest.TestCase):
    def test_only_retellings_with_a_video_and_no_transcript_newest_first(self):
        archive = [arch(1, "2012-01-01T00:00:00Z"), arch(2, "2015-01-01T00:00:00Z"), arch(3, "2013-01-01T00:00:00Z"),
                   arch(4, "2014-01-01T00:00:00Z", video=False), arch(5, "2016-01-01T00:00:00Z"), arch(6, "2011-01-01T00:00:00Z"),
                   arch(7, "2017-01-01T00:00:00Z")]
        data = {archive[0]["id"]: {"brief": "x", "src": "short"}, archive[1]["id"]: {"skip": "short", "short": "none"},
                archive[2]["id"]: {"brief": "x", "src": "short", "vf": transcribe.FAIL_MAX},
                archive[3]["id"]: {"brief": "x", "src": "short"}, archive[4]["id"]: {"brief": "full text one"},
                archive[5]["id"]: {"brief": "x", "src": "short"}, archive[6]["id"]: {"brief": "x", "src": "short"}}
        d = Path(tempfile.mkdtemp())
        (d / "notes.json").write_text(json.dumps({archive[3]["id"]: {"video_id": "from-notes"}}))
        with mock.patch.object(transcribe, "DATA", d):
            got = transcribe.todo(archive, data, {archive[6]["id"]})
        self.assertEqual([a["id"] for a in got], [archive[1]["id"], archive[3]["id"], archive[0]["id"], archive[5]["id"]])
        self.assertEqual(got[1]["video_id"], "from-notes")


class Ask(unittest.TestCase):
    a = {**arch(1, "2012-01-01T00:00:00Z"), "video_id": "abc"}

    def test_request_is_the_video_and_plain_text(self):
        with mock.patch.object(gemini, "generate", return_value=("m1", gemini_answer(SPOKEN))) as gen:
            self.assertEqual(transcribe.ask(self.a, "k"), ("ok", SPOKEN.strip(), "m1"))
        body = gen.call_args.args[0]
        self.assertEqual(body["contents"][0]["parts"][0], {"fileData": {"fileUri": "https://www.youtube.com/watch?v=abc"}})
        self.assertIn('"Artist 1 - Album 1"', body["contents"][0]["parts"][1]["text"])
        self.assertNotIn("responseMimeType", body["generationConfig"])
        self.assertEqual(gen.call_args.kwargs["budget"], gemini.VIDEO_BUDGET_SEC)

    def test_what_is_not_a_transcript(self):
        cases = [(gemini_answer("Too short."), "bad"), (gemini_answer(SPOKEN, "MAX_TOKENS"), "bad"),
                 (gemini_answer(SPOKEN.replace("Anthony Fantano", "a guy").replace("music nerd", "fan")), "bad"),
                 ({"candidates": []}, "bad"), ({"promptFeedback": {"blockReason": "OTHER"}}, "blocked"),
                 ({"promptFeedback": {}}, "bad"), ({"candidates": [{"finishReason": "PROHIBITED_CONTENT"}]}, "refused"),
                 ({"candidates": [{"finishReason": "RECITATION"}]}, "refused"),  # no content at all (2026-11-09)
                 ({"candidates": [{"content": {}, "finishReason": "STOP"}]}, "bad")]
        for raw, want in cases:
            with mock.patch.object(gemini, "generate", return_value=("m1", raw)):
                self.assertEqual(transcribe.ask(self.a, "k")[0], want)
        with mock.patch.object(gemini, "generate", return_value=("m1", gemini_answer(SPOKEN))):  # ~3200 characters
            self.assertEqual(transcribe.ask(self.a, "k", mins=7)[0], "ok")
            self.assertEqual(transcribe.ask(self.a, "k", mins=9)[0], "bad")  # a 9-minute video: cut short or a summary
        with mock.patch.object(gemini, "generate", return_value=(None, None)):
            self.assertEqual(transcribe.ask(self.a, "k"), ("none", None, None))


class Run(unittest.TestCase):
    def setUp(self):
        gemini._unavailable.clear()
        gemini.requests.clear()
        self.addCleanup(gemini._unavailable.clear)
        self.addCleanup(gemini.requests.clear)
        self.dir = Path(tempfile.mkdtemp())
        self.archive = [arch(i, f"20{10 + i:02d}-01-01T00:00:00Z") for i in range(1, 7)]
        self.data = {a["id"]: {"brief": "пересказ", "who": "кто", "src": "short"} for a in self.archive}
        (self.dir / "archive.json").write_text(json.dumps(self.archive))
        (self.dir / "briefs.json").write_text(json.dumps(self.data))

    def go(self, answers, lengths=None, env=None, models=("m1", "m2")):
        calls = []

        def gen(body, key, **kw):
            vid = body["contents"][0]["parts"][0]["fileData"]["fileUri"][-2:]
            calls.append(vid)
            a = answers(len(calls))
            reserve = kw["before_request"]
            model = next(m for m in kw["model_order"] if reserve(m, float("inf")))
            gemini.requests[model] = gemini.requests.get(model, 0) + 1
            if a is None and reserve(model, float("inf")):  # an unsuccessful request may be retried
                gemini.requests[model] += 1
            if a is None:
                return None, None
            if isinstance(a, dict):  # a raw answer
                return model, a
            i = vid[1:]
            return model, gemini_answer(a.replace("Artist 1", f"Artist {i}").replace("Album 1", f"Album {i}"))
        lengths = lengths or {f"v{i}": 6 for i in range(1, 7)}
        with mock.patch.object(transcribe, "DATA", self.dir), mock.patch.object(briefs, "DATA", self.dir), \
                mock.patch.object(gemini, "MODELS", list(models)), mock.patch.object(gemini, "generate", side_effect=gen), \
                mock.patch.object(transcribe, "REQUEST_GAP_SEC", 0), \
                mock.patch.object(transcribe, "minutes", side_effect=lambda ids: {i: lengths[i] for i in ids if i in lengths}), \
                mock.patch.dict(os.environ, {"GEMINI_API_KEY": "k", **(env or {})}), mock.patch("builtins.print"):
            transcribe.run()
        return calls, json.loads((self.dir / "briefs.json").read_text())

    def saved(self, i):
        p = self.dir / "transcripts" / f"{i:024x}.txt"
        return p.read_text() if p.exists() else None

    def test_writes_transcripts_newest_first(self):
        calls, data = self.go(lambda n: SPOKEN, env={"VIDEO_LIMIT": "2"})
        self.assertEqual(calls, ["v6", "v5"])
        self.assertIn("Artist 6 album, Album 6", self.saved(6))
        self.assertIsNone(self.saved(4))
        self.assertEqual(data, self.data)  # the retellings stay until Luna writes from the transcript

    def test_a_second_run_skips_what_is_done(self):
        self.go(lambda n: SPOKEN, env={"VIDEO_LIMIT": "2"})
        calls, _ = self.go(lambda n: SPOKEN, env={"VIDEO_LIMIT": "1"})
        self.assertEqual(calls, ["v4"])

    def test_a_blocked_video_is_not_asked_again(self):
        blocked = {"promptFeedback": {"blockReason": "PROHIBITED_CONTENT"}}
        calls, data = self.go(lambda n: blocked if n == 1 else "Too short.", env={"VIDEO_LIMIT": "2"})
        self.assertEqual(data[f"{6:024x}"]["vf"], transcribe.FAIL_MAX)  # the video itself: its retelling stays
        self.assertEqual(data[f"{5:024x}"]["vf"], 1)  # a bad answer: one more try another day

    def test_a_recited_video_is_retold_on_the_next_run(self):
        recited = {"candidates": [{"finishReason": "RECITATION"}]}
        models = ("a-lite", "b-lite", "full")
        one = {"VIDEO_LIMIT": "1"}
        _, data = self.go(lambda n: recited, env=one, models=models)
        v6 = data[f"{6:024x}"]
        self.assertEqual((v6["vr"], v6["vf"]), (["a-lite"], transcribe.FAIL_MAX))  # not word for word again
        gemini._unavailable.clear()
        gemini.requests.clear()
        asked = []
        told = "He says the record sounds heavy. " * 40
        calls, data = self.go(lambda n: (asked.append(sorted(gemini._unavailable)), told)[1], env=one, models=models)
        self.assertEqual((calls, asked), (["v6"], [[]]))  # a-lite too: the retelling is another request
        self.assertTrue(self.saved(6).startswith(transcribe.RETOLD))
        self.assertEqual(gemini._unavailable, set())

    def test_retell_off(self):
        recited = {"candidates": [{"finishReason": "RECITATION"}]}
        self.go(lambda n: recited, env={"VIDEO_LIMIT": "1"})
        gemini._unavailable.clear()
        gemini.requests.clear()
        with mock.patch.object(transcribe, "RETELL", False):
            calls, _ = self.go(lambda n: SPOKEN, env={"VIDEO_LIMIT": "1"})
        self.assertEqual(calls, ["v5"])  # v6 is left with its old retelling

    def test_a_full_model_refusing_is_final(self):
        recited = {"candidates": [{"finishReason": "RECITATION"}]}
        _, data = self.go(lambda n: recited, env={"VIDEO_LIMIT": "1"}, models=("full",))
        self.assertEqual(data[f"{6:024x}"]["vf"], transcribe.FAIL_MAX)

    def test_keeps_the_days_share_of_video(self):
        with mock.patch.object(transcribe, "VIDEO_MINUTES", 20):
            calls, _ = self.go(lambda n: SPOKEN)
        self.assertEqual(len(calls), 3)  # 6 + 6 + 6 minutes; a fourth would pass 20

    def test_skips_long_and_missing_videos(self):
        lengths = {"v6": transcribe.MAX_VIDEO_MIN + 1, "v4": 5, "v3": 5, "v2": 5, "v1": 5}  # v5: gone
        calls, _ = self.go(lambda n: SPOKEN, lengths=lengths, env={"VIDEO_LIMIT": "1"})
        self.assertEqual(calls, ["v4"])

    def test_each_model_leaves_a_share_for_new_reviews(self):
        with mock.patch.object(transcribe, "PER_MODEL", 2):
            calls, _ = self.go(lambda n: SPOKEN)
        self.assertEqual(len(calls), 4)  # two on m1, two on m2, then every model's share is used

    def test_requests_without_an_answer_count_too(self):
        with mock.patch.object(transcribe, "PER_MODEL", 2):
            calls, _ = self.go(lambda n: None if n == 1 else SPOKEN)
        self.assertEqual(len(calls), 3)  # m1: two requests for no answer, so its share is gone; m2: two answers

    def test_no_answer_still_counts_its_minutes(self):
        with mock.patch.object(transcribe, "VIDEO_MINUTES", 14):
            calls, _ = self.go(lambda n: None if n == 1 else SPOKEN)
        self.assertEqual(len(calls), 1)  # the first video used 12 minutes across two attempts

    def test_retell_asks_every_model_and_counts_its_own_failures(self):
        k = self.archive[5]["id"]
        self.data = {k: {**self.data[k], "vf": 2, "vr": ["m1", "m2"]}}
        (self.dir / "briefs.json").write_text(json.dumps(self.data))
        recited = {"candidates": [{"finishReason": "RECITATION"}]}
        with mock.patch.object(transcribe, "RETELL", True):
            calls, data = self.go(lambda n: recited)
            self.assertEqual((calls, data[k]["vt"]), (["v6"], 1))  # m1 is asked though it refused the transcript
            gemini._unavailable.clear()
            gemini.requests.clear()
            calls, data = self.go(lambda n: "He says it sounds great. " * 50)
        self.assertEqual(calls, ["v6"])
        self.assertTrue(self.saved(6).startswith(transcribe.RETOLD))

    def test_hydrogen_is_reserved_for_first_retellings_and_has_its_own_limit(self):
        for i in (5, 4, 3):
            self.data[f"{i:024x}"].update(vf=transcribe.FAIL_MAX, vr=["lite"])
        self.data[f"{5:024x}"]["vt"] = 1
        (self.dir / "briefs.json").write_text(json.dumps(self.data))
        with mock.patch.object(transcribe, "RETELL", True), mock.patch.object(transcribe, "RETELL_MODEL", "hydrogen"), \
                mock.patch.object(transcribe, "PER_RETELL_MODEL", 1), \
                mock.patch.object(transcribe, "ask", wraps=transcribe.ask) as ask:
            self.go(lambda n: SPOKEN, env={"VIDEO_LIMIT": "4"}, models=("lite", "hydrogen"))
        self.assertEqual([call.kwargs["model_order"] for call in ask.call_args_list],
                         [["lite"], ["lite"], ["hydrogen", "lite"], ["lite"]])

    def test_late_pass_prioritizes_one_retelling_and_continues_with_lite(self):
        self.data[self.archive[1]["id"]].update(vf=transcribe.FAIL_MAX, vr=["lite"], vt=1)
        (self.dir / "briefs.json").write_text(json.dumps(self.data))
        start = datetime(2026, 11, 19, 7, 7, tzinfo=timezone.utc)
        quota_path = self.dir / transcribe_quota.FILENAME
        transcribe_quota.claim(quota_path, "late", "run", 360, {"lite": 24, "hydrogen": 4, "flash": 8},
                               {"lite": 8, "hydrogen": 1}, start)
        env = {"TRANSCRIBE_QUOTA_SLOT": "late", "TRANSCRIBE_QUOTA_OWNER": "run", "VIDEO_LIMIT": "2"}
        with mock.patch.object(transcribe, "datetime") as clock, \
                mock.patch.object(transcribe, "RETELL", True), mock.patch.object(transcribe, "RETELL_MODEL", "hydrogen"):
            clock.now.return_value = start
            calls, _ = self.go(lambda n: SPOKEN, env=env, models=("lite", "flash", "hydrogen"))
        self.assertEqual(calls, ["v2", "v6"])
        self.assertTrue(self.saved(2).startswith(transcribe.RETOLD))
        complete = transcribe_quota.read(quota_path, "2026-11-18")["passes"]["late"]
        self.assertEqual(complete["requests"], {"hydrogen": 1, "lite": 1})
        self.assertEqual(complete["minutes"], 12)

    def test_archive_paces_fallbacks_and_reserves_their_minutes(self):
        from functools import partial

        now = [0]
        calls = []
        clock = lambda: now[0]

        def sleep(seconds):
            now[0] += seconds

        def get_json(url, **kw):
            model = url.split("/models/")[1].split(":")[0]
            calls.append((model, now[0]))
            if model.endswith("-flash-lite"):
                raise gemini.http.HttpError(503, "{}", url)
            return gemini_answer(SPOKEN)

        models = ["gemini-3.5-flash-lite", "gemini-3.6-flash"]
        with mock.patch.object(transcribe.time, "monotonic", clock), mock.patch.object(transcribe.time, "sleep", sleep), \
                mock.patch.object(transcribe, "VIDEO_MINUTES", 14), mock.patch.object(transcribe, "PER_LITE_MODEL", 1), \
                mock.patch.object(gemini.http, "get_json", side_effect=get_json):
            budget = transcribe.RunBudget()
            model, _ = gemini.generate({}, "key", sleep=sleep, clock=clock, model_order=models,
                                       before_request=partial(budget.reserve, 6))
        self.assertEqual(model, models[1])
        self.assertEqual(calls, [(models[0], 0), (models[1], transcribe.REQUEST_GAP_SEC)])
        self.assertEqual(budget.minutes_left, 2)

    def test_unusable_answer_counts_no_answer_stops(self):
        calls, data = self.go(lambda n: "Too short." if n == 1 else None)
        self.assertEqual(len(calls), 1 + transcribe.GIVE_UP)
        first = data[self.archive[5]["id"]]
        self.assertEqual((first["vf"], first["brief"], first["src"]), (1, "пересказ", "short"))
        self.assertNotIn("vf", data[self.archive[4]["id"]])  # no answer is not the video's fault


LUNA = {"brief": "Полное описание.", "about": "Длинно.", "who": "Группа; дебютный альбом.", "moods": [],
        "en": {"brief": "Full.", "about": "Long.", "who": "Band; debut album."}}


class Retell(unittest.TestCase):
    """RETELL (on by default): a video a model refused (RECITATION) is asked again for a retelling, not word for word."""
    a = {**arch(1, "2012-01-01T00:00:00Z"), "video_id": "abc", "tracks": ["Crown of Horns"]}
    TOLD = "He says the record sounds heavy and praises Crown of Horns. " * 20

    def test_the_tracklist_is_in_both_prompts(self):
        for retell, word in ((False, "word for word, in English"), (True, "Do not quote him")):
            with mock.patch.object(gemini, "generate", return_value=("m1", gemini_answer(self.TOLD))) as gen:
                transcribe.ask(self.a, "k", retell=retell)
            text = gen.call_args.args[0]["contents"][0]["parts"][1]["text"]
            self.assertIn(word, text)
            self.assertIn("track titles, for spelling them when he names one: Crown of Horns.", text)

    def test_a_retelling_is_marked_and_needs_no_host_name(self):
        with mock.patch.object(gemini, "generate", return_value=("m1", gemini_answer(self.TOLD))):
            got, text, _ = transcribe.ask(self.a, "k", retell=True)
        self.assertEqual(got, "ok")
        self.assertTrue(text.startswith(transcribe.RETOLD + "\n\n"))
        for bad in ("Short.", "I'm sorry, I can't watch this video. " * 30):
            with mock.patch.object(gemini, "generate", return_value=("m1", gemini_answer(bad))):
                self.assertEqual(transcribe.ask(self.a, "k", retell=True)[0], "bad")

    def test_only_refused_videos_and_only_when_on(self):
        archive = [arch(i, f"20{10 + i:02d}-01-01T00:00:00Z") for i in range(1, 5)]
        data = {archive[0]["id"]: {"src": "short", "vf": 2, "vr": ["a-lite", "b-lite"]},  # refused: retold
                archive[1]["id"]: {"src": "short", "vf": 2},  # the request blocked: never
                archive[2]["id"]: {"src": "short", "vf": 2, "vr": ["full"], "vt": 2},  # retelling given up
                archive[3]["id"]: {"src": "short"}}
        d = Path(tempfile.mkdtemp())
        with mock.patch.object(transcribe, "DATA", d):
            with mock.patch.object(transcribe, "RETELL", False):
                self.assertEqual([a["id"] for a in transcribe.todo(archive, data, set())], [archive[3]["id"]])
            with mock.patch.object(transcribe, "RETELL", True):
                got = transcribe.todo(archive, data, set())
        self.assertEqual([(a["id"], a.get("retell")) for a in got], [(archive[3]["id"], None), (archive[0]["id"], True)])


class BriefsFromTranscript(unittest.TestCase):
    """lmn/briefs.py: a retelling whose video has a transcript is written again, from the transcript, as a full one."""

    def setUp(self):
        self.dir = Path(tempfile.mkdtemp())
        self.archive = [arch(1, "2012-01-01T00:00:00Z"), arch(2, "2013-01-01T00:00:00Z"), arch(3, "2014-01-01T00:00:00Z")]
        (self.dir / "archive.json").write_text(json.dumps(self.archive))
        (self.dir / "transcripts").mkdir()
        for i in (1, 2):
            (self.dir / "transcripts" / f"{i:024x}.txt").write_text(f"What he says about album {i}. " * 40)
        self.data = {self.archive[0]["id"]: {"brief": "пересказ", "who": "кто", "src": "short", "p": 3, "tr": "m", "en": {"brief": "r"}},
                     self.archive[1]["id"]: {"skip": "short", "short": "none", "who": "кто", "p": 3},
                     self.archive[2]["id"]: {"brief": "пересказ", "src": "short", "p": 3, "tr": "m", "en": {"brief": "r"}}}
        (self.dir / "briefs.json").write_text(json.dumps(self.data))

    def go(self, answer):
        env = {"BRIEFS_LANG": "both", "BRIEFS_MINUTES": "5"}
        out = dict(gemini.parse_answer(json.dumps(answer, ensure_ascii=False)), model="m") if answer else None
        with mock.patch.object(briefs, "DATA", self.dir), mock.patch.dict(os.environ, env), \
                mock.patch.object(briefs.tnd, "fetch_texts", side_effect=lambda ids: {i: "One line." for i in ids}), \
                mock.patch.object(llm, "summarize", return_value=out) as summ, \
                mock.patch.object(llm, "available", return_value=True), mock.patch("builtins.print"):
            briefs.run()
        return summ, json.loads((self.dir / "briefs.json").read_text())

    def test_written_again_from_the_transcript(self):
        summ, data = self.go(LUNA)
        self.assertEqual(len(summ.call_args_list), 2)  # the third has no transcript: its retelling stays
        for c in summ.call_args_list:
            self.assertIn("What he says about album", c.args[1])
            self.assertNotIn("short", c.kwargs)  # the full description's prompt, not the retelling's
        for i in (0, 1):
            e = data[self.archive[i]["id"]]
            self.assertEqual((e["brief"], e["src"], e["en"]["brief"], e.get("skip")), ("Полное описание.", "video", "Full.", None))
        self.assertEqual(data[self.archive[2]["id"]], self.data[self.archive[2]["id"]])
        self.assertTrue(briefs.finished(data[self.archive[0]["id"]], "both"))

    def test_late_youtube_review_gets_a_video_brief(self):
        video_id = "test-video1"
        review = {**self.archive[0], "id": video_id, "video_id": video_id}
        song = {**review, "id": "test-video2", "video_id": "test-video2", "track": True}
        archive = [review, song]
        (self.dir / "archive.json").write_text(json.dumps(archive))
        (self.dir / "reviews.json").write_text(json.dumps([review]))
        (self.dir / "briefs.json").write_text("{}")
        with mock.patch.object(transcribe, "DATA", self.dir):
            self.assertEqual([item["id"] for item in transcribe.todo(archive, {}, set())], [video_id])
        self.assertEqual(briefs.targets(archive, [review], set()), [])

        (self.dir / "transcripts" / f"{video_id}.txt").write_text(SPOKEN)
        summ, data = self.go(LUNA)
        self.assertEqual(summ.call_count, 1)
        self.assertEqual(summ.call_args.args[1], SPOKEN.strip())
        self.assertEqual(data[video_id]["src"], "video")

    def test_a_rewritten_retelling_keeps_what_transcribe_counted(self):
        k = self.archive[2]["id"]  # no transcript: a new prompt version writes its retelling again
        marks = {"vf": 2, "vr": ["a-lite", "b-lite"]}
        for lines, want in (("His lines about the sound. " * 10, "short"), ("", None)):  # retold, or nothing to retell
            self.data[k] = {**self.data[k], "p": 2, **marks}
            (self.dir / "briefs.json").write_text(json.dumps(self.data))
            with mock.patch.object(briefs, "short_lines", return_value=lines):
                summ, data = self.go(LUNA)
            self.assertEqual(data[k].get("src"), want)
            self.assertEqual({f: data[k].get(f) for f in marks}, marks)  # or the video would be watched again

    def test_a_failure_keeps_the_retelling_and_who(self):
        _, data = self.go(None)
        self.assertEqual(data[self.archive[0]["id"]]["brief"], "пересказ")
        none = data[self.archive[1]["id"]]
        self.assertEqual((none["who"], none["short"], none["tf"]), ("кто", "none", 1))
        self.assertEqual(data[self.archive[0]["id"]]["tf"], 1)

    def test_an_earlier_failure_of_the_retelling_does_not_count(self):
        self.data[self.archive[1]["id"]]["fail"] = 2
        (self.dir / "briefs.json").write_text(json.dumps(self.data))
        summ, _ = self.go(LUNA)
        self.assertEqual(len(summ.call_args_list), 2)

    def test_given_up_after_two_failures_from_the_transcript(self):
        for k in (self.archive[0]["id"], self.archive[1]["id"]):
            self.data[k]["tf"] = 2
        (self.dir / "briefs.json").write_text(json.dumps(self.data))
        summ, _ = self.go(LUNA)
        self.assertEqual(len(summ.call_args_list), 0)

    def test_a_long_transcript_keeps_its_end(self):
        (self.dir / "transcripts" / f"{1:024x}.txt").write_text("start " + "x" * 40000 + " the conclusion")
        with mock.patch.object(briefs, "DATA", self.dir):
            t = briefs.transcript(f"{1:024x}")
        self.assertTrue(t.startswith("start ") and t.endswith(" the conclusion") and len(t) <= 30010)

    def test_tracklist_goes_with_the_transcript_and_old_ones_are_written_again(self):
        k0, k1 = self.archive[0]["id"], self.archive[1]["id"]
        self.data[k1] = {"brief": "old", "src": "video", "p": 3}  # written before the tracklist was given
        (self.dir / "briefs.json").write_text(json.dumps(self.data))
        (self.dir / "albums.json").write_text(json.dumps({k0: {"dz": 1, "t": [["Kronmec", 277], ["Wendorlan (Original Mix)", 1]]},
                                                          k1: {"dz": 2, "t": [["Holorform", 284]]}}))
        summ, data = self.go(LUNA)
        self.assertEqual([c.kwargs.get("tracks") for c in summ.call_args_list], [["Holorform"], ["Kronmec", "Wendorlan"]])
        self.assertEqual((data[k0]["tl"], data[k1]["tl"], data[k1]["brief"]), (1, 1, "Полное описание."))
        summ, _ = self.go(LUNA)
        self.assertEqual(len(summ.call_args_list), 0)  # once each

    def test_without_a_tracklist_one_from_a_transcript_stays(self):
        k1 = self.archive[1]["id"]
        self.data[k1] = {"brief": "old", "src": "video", "p": 3}
        (self.dir / "briefs.json").write_text(json.dumps(self.data))
        summ, data = self.go(LUNA)
        self.assertEqual(len(summ.call_args_list), 1)  # only the first one, still a retelling
        self.assertEqual(data[k1]["brief"], "old")
        self.assertNotIn("tl", data[self.archive[0]["id"]])

    def test_the_tracklist_is_in_lunas_prompt(self):
        with mock.patch.dict(os.environ, {"SELECTEL_API_KEY": "k"}), \
                mock.patch.object(llm.http, "get_json", return_value=None) as post, \
                mock.patch("builtins.print"), mock.patch.object(llm.time, "sleep"):
            llm.ask("selectel", "A - B", "text " * 200, model="m", lang="both", tracks=["Kronmec", "Holorform"])
        prompt = post.call_args.kwargs["json_body"]["messages"][0]["content"]
        self.assertIn("Треклист релиза: Kronmec; Holorform.", prompt)

    def test_briefs_never_rewrites_one_from_a_transcript(self):
        self.assertTrue(briefs.finished({"brief": "x", "en": {"brief": "y"}, "tr": "m", "p": 1, "src": "video"}, "both"))


if __name__ == "__main__":
    unittest.main()
