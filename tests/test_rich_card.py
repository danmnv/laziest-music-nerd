"""Channel navigation is part of the rich body. The keyboard only changes user state."""
import io
import json
import unittest
import urllib.error
from unittest.mock import Mock, patch

from lmn import card, check, refresh
from lmn.telegram import Telegram


@patch.object(card, "SITE_LIVE", True)
class RichCardTest(unittest.TestCase):
    def setUp(self):
        self.r = dict(id="sample", artist_name="A & B", album="<Album>", video_id="v",
                      ai=dict(brief="Brief", who="Artist", moods=["в дорогу", "на прогулку"]),
                      tracks=[dict(title="Song", sec=180)], covers=["first", "second"],
                      links=dict(apple="https://example.org/?a=1&b=2", bandcamp="https://a.bandcamp.com/album/b"))

    def test_layout(self):
        body = card.rich_html(self.r)
        self.assertIn("A &amp; B — &lt;Album&gt;", body)
        self.assertEqual(body.count("<br><br>"), 2)
        self.assertIn("<blockquote expandable>", body)
        self.assertNotIn("<a ", body)
        self.assertEqual(body.count("<tg-button-row"), 3)
        self.assertEqual(body.count('<tg-button type="url"'), 7)
        self.assertIn('style="primary" url="https://youtu.be/v">▶️ Обзор Фантано', body)
        self.assertIn(f'style="primary" url="{card.page_url(self.r)}">🌐 На нашем сайте', body)
        self.assertIn('style="success" url="https://example.org/?a=1&amp;b=2">Apple Music', body)
        self.assertEqual(body.count('style="success"'), 2)
        self.assertEqual(body.count("🔎 "), 3)
        self.assertIn("🔎 AOTY", body)
        self.assertTrue(all("callback_data" in b and "url" not in b for row in card.buttons(self.r, True) for b in row))

    def test_missing_links_and_tracks(self):
        with patch.object(card, "SITE_LIVE", False):
            r = dict(self.r, tracks=[], video_id=None, links={}, url="https://example.org/review")
            body = card.rich_html(r)
            self.assertIn('url="https://example.org/review">Обзор Фантано', body)
            self.assertNotIn("На нашем сайте", body)
            self.assertNotIn("blockquote", body)
            self.assertNotIn('style="success"', body)
            self.assertNotIn("Обзор Фантано", card.rich_html(dict(r, url=None)))

    def test_tracklist_and_fingerprint(self):
        r = dict(self.r, tg_kind="rich", tracks=[dict(title="Long track title")] * 100)
        self.assertIn("100. Long track title", card.rich_html(r))
        old = refresh.shown(r, True)
        r["links"]["youtube_album"] = "https://example.org/full"
        self.assertNotEqual(old, refresh.shown(r, True))
        self.assertNotIn("🔎 YouTube Music", card.rich_html(r))
        self.assertIn('style="success" url="https://example.org/full">YouTube Music', card.rich_html(r))
        r["tracks"] *= 30
        self.assertLessEqual(card.tg_len(card.rich_html(r)), card.RICH_LIMIT)
        self.assertIn("… ещё", card.rich_html(r))

    @patch("lmn.check.http.get_bytes", return_value=b"jpg")
    @patch("urllib.request.urlopen")
    def test_upload_rejection_reuse_and_replacement(self, send, download):
        tg = Telegram("fake")
        msg = {"message_id": 42, "rich_message": {"blocks": [
            {"type": "photo", "photo": [{"file_id": "small"}, {"file_id": "large"}]}]}}
        response = Mock()
        response.__enter__ = Mock(return_value=io.BytesIO(json.dumps(dict(ok=True, result=msg)).encode()))
        response.__exit__ = Mock(return_value=False)
        send.side_effect = [urllib.error.HTTPError("", 400, "", {}, io.BytesIO(b"bad photo")), response]
        self.assertEqual(check.send_card(tg, "@test", self.r), msg)
        self.assertEqual(download.call_count, 2)
        req = send.call_args.args[0]
        self.assertTrue(req.full_url.endswith("/sendRichMessage"))
        self.assertIn(b"attach://photo", req.data)
        self.assertIn(b'name="photo"; filename="cover.jpg"', req.data)
        self.assertEqual(self.r["tg_cover"], "large")
        self.r.update(tg_kind="rich", tg_channel_msg=42)
        kb = card.buttons(self.r, True)
        with patch.object(tg, "call") as call:
            check.edit_card(tg, "@test", self.r, kb)
            self.assertEqual(call.call_args.args, ("editMessageText",))
            data = call.call_args.kwargs
            self.assertEqual(data["message_id"], 42)
            self.assertEqual(data["rich_message"]["media"][0]["media"]["media"], "large")
            self.assertEqual(data["reply_markup"]["inline_keyboard"], kb)
            self.assertEqual(download.call_count, 2)
        self.r["new_cover"] = 1
        with patch.object(tg, "_upload", return_value=msg) as upload:
            check.edit_card(tg, "@test", self.r, kb)
            self.assertEqual(upload.call_args.args[:3], ("editMessageText", "@test", 42))
            self.assertNotIn("new_cover", self.r)

    @patch("lmn.check.http.get_bytes", side_effect=TimeoutError)
    def test_cover_unavailable(self, download):
        tg = Telegram("fake")
        with patch.object(tg, "call") as call:
            check.send_card(tg, "@test", self.r)
            self.assertEqual(call.call_args.args, ("sendRichMessage",))
            self.assertNotIn("media", call.call_args.kwargs["rich_message"])
            self.r.update(tg_kind="rich", tg_channel_msg=42, tg_cover="old", new_cover=1)
            check.edit_card(tg, "@test", self.r, [])
            self.assertEqual(call.call_args.kwargs["rich_message"]["media"][0]["media"]["media"], "old")

    @patch("lmn.check.http.get_bytes", return_value=b"jpg")
    @patch("urllib.request.urlopen", side_effect=TimeoutError)
    def test_uncertain_delivery_never_retries(self, send, download):
        with self.assertRaises(TimeoutError):
            check.send_card(Telegram("fake"), "@test", self.r)
        self.assertEqual(send.call_count, 1)
