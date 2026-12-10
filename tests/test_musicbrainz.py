import unittest
from unittest.mock import patch

from lmn import musicbrainz


def edition(titles, recordings, status="Official", apple=None):
    return {
        "status": status,
        "media": [{"tracks": [
            {"title": title, "recording": {"title": recording}, "length": seconds * 1000}
            for title, recording, seconds in zip(titles, recordings, (239, 197, 121))
        ]}],
        "relations": [{"url": {"resource": apple}}] if apple else [],
    }


class MusicBrainzTrackTitlesTests(unittest.TestCase):
    def test_native_album_title_is_checked_before_local_editions(self):
        releases = [
            {"id": "jp", "title": "アメリカで最低の男", "status": "Official"},
            {"id": "pseudo", "title": "wor$t man in america", "status": "Pseudo-Release"},
            {"id": "us", "title": "WOR$T MAN IN AMERICA", "status": "Official"},
        ]
        group = {"id": "rg", "title": "wor$t man in america", "score": 100,
                 "artist-credit": [{"name": "Slayyyter", "artist": {"id": "artist", "name": "Slayyyter"}}],
                 "releases": releases}
        with patch.object(musicbrainz, "_get", return_value={"release-groups": [group]}):
            match = musicbrainz.find_release_group("Slayyyter", "wor$t man in america")
        self.assertEqual(match["releases"], ["us", "jp", "pseudo"])

    def test_original_track_titles_and_streaming_id_from_the_same_edition(self):
        original = ["brand new chanel$", "crank 2", "$$$"]
        japanese = ["ブランニュー・シャネルズ", "クランク2", "$$$"]
        apple_jp = "https://music.apple.com/jp/album/100"
        apple_us = "https://music.apple.com/us/album/200"
        with patch.object(musicbrainz, "_get", side_effect=[
            edition(japanese, original, apple=apple_jp), edition(original, original, apple=apple_us),
        ]):
            details = musicbrainz.release_details(["jp", "us"], ["BRAND NEW CHANEL$", "CRANK 2"])
        self.assertEqual(details["tracks"], [{"title": t, "sec": s} for t, s in zip(original, (239, 197, 121))])
        self.assertEqual(details["apple"], apple_us)
        self.assertEqual(details["duration_min"], 9)

    def test_recording_titles_when_only_the_local_edition_has_timings(self):
        original = ["brand new chanel$", "crank 2", "$$$"]
        japanese = ["ブランニュー・シャネルズ", "クランク2", "$$$"]
        with patch.object(musicbrainz, "_get", return_value=edition(japanese, original)):
            details = musicbrainz.release_details(["jp"], ["BRAND NEW CHANEL$", "CRANK 2"])
        self.assertEqual([t["title"] for t in details["tracks"]], original)

    def test_keeps_original_japanese_titles_over_transliteration(self):
        original = ["青い空", "君の声", "雨"]
        latin = ["Aoi Sora", "Kimi no Koe", "Ame"]
        with patch.object(musicbrainz, "_get", side_effect=[
            edition(original, original), edition(latin, original, status="Pseudo-Release"),
        ]):
            details = musicbrainz.release_details(["jp", "pseudo"], latin)
        self.assertEqual([t["title"] for t in details["tracks"]], original)

    def test_preserves_edition_titles_without_evidence_to_use_recording_titles(self):
        titles = ["Introduction", "Second Song", "Third Song"]
        recordings = ["Intro", "Second Song (live)", "Third Song"]
        with patch.object(musicbrainz, "_get", return_value=edition(titles, recordings)):
            details = musicbrainz.release_details(["original"], ["Second Song (live)"])
        self.assertEqual([t["title"] for t in details["tracks"]], titles)
