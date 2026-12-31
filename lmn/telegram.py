"""Minimal Telegram Bot API client."""
import json
import os
import urllib.error

from . import http


class CoverRejected(RuntimeError):
    """Telegram explicitly refused a request containing a cover."""


class Telegram:
    def __init__(self, token=None):
        self.token = token or os.environ["TELEGRAM_BOT_TOKEN"].strip()

    def call(self, method, **params):
        payload = {k: v for k, v in params.items() if v is not None}
        # Never resend a new post after a timeout: Telegram may have published it already, and a retry
        # would duplicate it in the channel. A failed send is retried by the next hourly run instead.
        retries = 0 if method.startswith("send") else 2
        try:
            raw = http.request(f"https://api.telegram.org/bot{self.token}/{method}", json_body=payload, retries=retries)
        except http.HttpError as e:
            raise RuntimeError(f"Telegram {method} failed: {e.body[:300]}") from None
        res = json.loads(raw)
        if not res.get("ok"):
            raise RuntimeError(f"Telegram {method} failed: {res}")
        return res["result"]

    def send_photo(self, chat_id, photo, caption, buttons=None):
        return self.call("sendPhoto", chat_id=chat_id, photo=photo, caption=caption,
                         parse_mode="HTML", reply_markup=_markup(buttons))

    def rich(self, chat_id, html, buttons, *, cover=None, message_id=None):
        """Send or update one rich card. A cover is uploaded bytes or a saved Telegram file ID."""
        method = "sendRichMessage" if message_id is None else "editMessageText"
        rich = {"html": html}
        if cover:
            rich["html"] = '<img src="tg://photo?id=cover"/>' + html
            photo = "attach://photo" if isinstance(cover, bytes) else cover
            rich["media"] = [{"id": "cover", "media": {"type": "photo", "media": photo}}]
        try:
            if isinstance(cover, bytes):
                return self._upload(method, chat_id, message_id, rich, buttons, cover)
            return self.call(method, chat_id=chat_id, message_id=message_id,
                             rich_message=rich, reply_markup=_markup(buttons))
        except RuntimeError as exc:
            if message_id is not None and "message is not modified" in str(exc):
                return None
            raise

    def _upload(self, method, chat_id, message_id, rich, buttons, data):
        import uuid
        import urllib.request
        boundary = uuid.uuid4().hex
        fields = {"chat_id": str(chat_id), "rich_message": json.dumps(rich)}
        if message_id is not None:
            fields["message_id"] = str(message_id)
        if buttons:
            fields["reply_markup"] = json.dumps(_markup(buttons))
        body = b""
        for k, v in fields.items():
            body += f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n'.encode()
        body += f'--{boundary}\r\nContent-Disposition: form-data; name="photo"; filename="cover.jpg"\r\nContent-Type: image/jpeg\r\n\r\n'.encode()
        body += data + f"\r\n--{boundary}--\r\n".encode()
        req = urllib.request.Request(f"https://api.telegram.org/bot{self.token}/{method}", data=body,
                                     headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
        try:
            with urllib.request.urlopen(req, timeout=60) as r:
                res = json.loads(r.read())
        except urllib.error.HTTPError as e:
            # Never try another send on a timeout, server error or rate limit.
            error = CoverRejected if e.code == 400 else RuntimeError
            raise error(f"Telegram {method} failed: {e.read()[:300]!r}") from None
        return res["result"]

    def send_message(self, chat_id, text, buttons=None, silent=False):
        return self.call("sendMessage", chat_id=chat_id, text=text, parse_mode="HTML",
                         link_preview_options={"is_disabled": True},
                         disable_notification=silent or None, reply_markup=_markup(buttons))

    def edit_message(self, chat_id, message_id, text, buttons=None):
        try:
            return self.call("editMessageText", chat_id=chat_id, message_id=message_id, text=text,
                             parse_mode="HTML", link_preview_options={"is_disabled": True},
                             reply_markup=_markup(buttons))
        except RuntimeError as e:
            if "message is not modified" in str(e):
                return None
            raise

    def edit_caption(self, chat_id, message_id, caption, buttons=None):
        try:
            return self.call("editMessageCaption", chat_id=chat_id, message_id=message_id, caption=caption,
                             parse_mode="HTML", reply_markup=_markup(buttons))
        except RuntimeError as e:
            if "message is not modified" in str(e):
                return None
            raise

    def edit_photo(self, chat_id, message_id, photo, caption, buttons=None):
        """Replace a photo post's picture (by URL; Telegram fetches it) and its caption."""
        return self.call("editMessageMedia", chat_id=chat_id, message_id=message_id, reply_markup=_markup(buttons),
                         media={"type": "photo", "media": photo, "caption": caption, "parse_mode": "HTML"})

    def pin(self, chat_id, message_id):
        return self.call("pinChatMessage", chat_id=chat_id, message_id=message_id, disable_notification=True)


def _markup(buttons):
    """buttons: list of rows; each row a list of dicts like {"text":..., "url":...} or {"text":..., "callback_data":...}."""
    if not buttons:
        return None
    return {"inline_keyboard": buttons}
