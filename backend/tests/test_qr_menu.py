"""Passenger QR menu (7.8). Synthetic data only, on a throw-away database."""

import io
import json
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import uuid
import zipfile
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))
_TMP = tempfile.mkdtemp(prefix="obs-qrmenu-test-")
os.environ["OBS_DB_PATH"] = os.path.join(_TMP, "qr.db")
os.environ["OBS_EMBEDDED_WORKER"] = "0"

import uvicorn  # noqa: E402

import main  # noqa: E402
from database import get_connection  # noqa: E402
from tests.fake_smtp import free_port  # noqa: E402

PORT = free_port()
BASE = f"http://127.0.0.1:{PORT}"
TOKENS = {}
_server = None
def _png():
    from PIL import Image
    buf = io.BytesIO()
    Image.new("RGB", (8, 8), (46, 107, 62)).save(buf, "PNG")
    return buf.getvalue()


# A real picture: uploads are decoded, so a header followed by zeros is refused.
PNG = _png()


def setUpModule():
    global _server
    _server = uvicorn.Server(uvicorn.Config(main.app, host="127.0.0.1", port=PORT, log_level="warning"))
    threading.Thread(target=_server.run, daemon=True).start()
    for _ in range(100):
        try:
            urllib.request.urlopen(f"{BASE}/health", timeout=1)
            break
        except Exception:  # noqa: BLE001
            time.sleep(0.1)
    connection = get_connection()
    connection.execute("INSERT OR REPLACE INTO app_settings(key,value) VALUES ('require_strong_passwords','0')")
    connection.commit()
    connection.close()


def tearDownModule():
    if _server:
        _server.should_exit = True


def token(who):
    if who not in TOKENS:
        status, out, _ = raw("POST", "/login", body={"employee_id": who, "password": "1234"})
        assert status == 200, out
        TOKENS[who] = json.loads(out)["token"]
    return TOKENS[who]


def raw(method, path, who=None, body=None, data=None, ctype="application/json"):
    headers = {"Content-Type": ctype}
    if who:
        headers["Authorization"] = f"Bearer {token(who)}"
    payload = data if data is not None else (json.dumps(body).encode() if body is not None else None)
    request = urllib.request.Request(f"{BASE}{path}", data=payload, method=method, headers=headers)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.status, response.read(), dict(response.headers)
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(), dict(exc.headers)


def call(method, path, who=None, body=None):
    status, out, _ = raw(method, path, who, body)
    return status, json.loads(out or b"null")


def upload(who, content, filename="dish.png", mime="image/png"):
    boundary = uuid.uuid4().hex
    data = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n"
            f"Content-Type: {mime}\r\n\r\n").encode() + content + f"\r\n--{boundary}--\r\n".encode()
    status, out, _ = raw("POST", "/qr-menu/images", who, data=data,
                         ctype=f"multipart/form-data; boundary={boundary}")
    return status, json.loads(out or b"null")


class QrMenuTests(unittest.TestCase):
    def test_koseli_menu_loaded_on_first_start(self):
        status, menu = call("GET", "/qr-menu", "ADMIN001")
        self.assertEqual(status, 200)
        names = [i["name_en"] for s in menu["sections"] for i in s["items"]]
        self.assertIn("Nepali Momo Fridge Magnet", names)
        self.assertIn("Playing Cards + Carlsberg Elephant 500ml", names)
        self.assertEqual(len(menu["posters"]), 4)
        page = raw("GET", "/public/menu")[1].decode()
        self.assertIn("Gurkhas &amp; Guns Whiskey (90ml)", page.replace("Gurkhas & Guns", "Gurkhas &amp; Guns"))
        self.assertEqual(raw("GET", "/public/menu/media/header.jpg")[0], 200)
        # Restore after changes brings everything back.
        _, s = call("POST", "/qr-menu/sections", "ADMIN001", {"name_en": "Temporary"})
        status, result = call("POST", "/qr-menu/restore-koseli", "ADMIN001")
        self.assertEqual((status, result["posters"]), (200, 4))
        self.assertNotIn("Temporary", [x["name_en"] for x in call("GET", "/qr-menu", "ADMIN001")[1]["sections"]])
        self.assertEqual(call("POST", "/qr-menu/restore-koseli", "INV001")[0], 403)

    def test_only_admin_can_manage(self):
        for who in ("INV001", "CREW001"):
            self.assertEqual(call("GET", "/qr-menu", who)[0], 403, who)
            self.assertEqual(call("POST", "/qr-menu/sections", who, {"name_en": "X"})[0], 403, who)
        self.assertEqual(call("GET", "/qr-menu")[0], 401)
        self.assertEqual(call("GET", "/qr-menu", "ADMIN001")[0], 200)

    def test_full_crud_and_public_page(self):
        status, section = call("POST", "/qr-menu/sections", "ADMIN001",
                               {"name_en": "Test Snacks", "name_zh": "测试小吃", "sort_order": 1})
        self.assertEqual(status, 200, section)
        status, image = upload("ADMIN001", PNG)
        self.assertEqual(status, 200, image)
        status, item = call("POST", "/qr-menu/items", "ADMIN001", {
            "section_id": section["id"], "name_en": "Sample Momo Box", "name_zh": "样品馍馍",
            "desc_en": "Synthetic </script><b>item", "price": 1200, "photo": image["name"]})
        self.assertEqual(status, 200, item)

        status, html, headers = raw("GET", "/public/menu")
        page = html.decode()
        self.assertEqual(status, 200)
        self.assertIn("Sample Momo Box", page)
        self.assertIn(image["name"], page)
        self.assertIn('M="/menu/media/"', page)
        self.assertNotIn("</script><b>", page)  # text cannot break out of the page script
        self.assertIn("popstate", page)  # back button is locked to the menu

        status, media, _ = raw("GET", f"/public/menu/media/{image['name']}")
        self.assertEqual((status, media), (200, PNG))
        self.assertEqual(raw("GET", "/public/menu/media/..%2Fqr.db")[0], 404)

        status, item = call("PUT", f"/qr-menu/items/{item['id']}", "ADMIN001", {
            "section_id": section["id"], "name_en": "Sample Momo Box", "price": 1350, "active": False})
        self.assertEqual((status, item["price"], item["active"]), (200, 1350, 0))
        self.assertNotIn("Sample Momo Box", raw("GET", "/public/menu")[1].decode())  # hidden

        status, out = call("DELETE", f"/qr-menu/sections/{section['id']}", "ADMIN001")
        self.assertEqual(status, 400, out)  # still has an item
        self.assertEqual(call("DELETE", f"/qr-menu/items/{item['id']}", "ADMIN001")[0], 200)
        self.assertEqual(call("DELETE", f"/qr-menu/sections/{section['id']}", "ADMIN001")[0], 200)

        connection = get_connection()
        rows = connection.execute("SELECT COUNT(*) FROM audit_logs WHERE module='QR MENU'").fetchone()[0]
        connection.close()
        self.assertGreaterEqual(rows, 5)

    def test_rejects_bad_uploads(self):
        self.assertEqual(upload("ADMIN001", b"not a picture")[0], 400)
        self.assertEqual(upload("ADMIN001", b"GIF89a", "a.gif", "image/gif")[0], 400)
        self.assertEqual(upload("INV001", PNG)[0], 403)
        self.assertEqual(upload("ADMIN001", b'<?xml version="1.0"?><svg onload="alert(1)"></svg>', "a.svg", "image/svg+xml")[0], 400)

    def test_any_picture_is_accepted_and_converted(self):
        from PIL import Image
        for fmt, mime, ext in (("GIF", "image/gif", ".png"), ("BMP", "image/bmp", ".jpg"), ("TIFF", "image/tiff", ".jpg"),
                               ("JPEG", "application/octet-stream", ".jpg")):
            buf = io.BytesIO()
            Image.new("RGB", (40, 30), (200, 30, 30)).save(buf, fmt)
            status, out = upload("ADMIN001", buf.getvalue(), "photo." + fmt.lower(), mime)
            self.assertEqual(status, 200, (fmt, out))
            if fmt != "GIF":
                self.assertTrue(out["name"].endswith(ext), (fmt, out))

    def test_public_page_languages_and_download_choice(self):
        status, page, _ = raw("GET", "/public/menu")
        page = page.decode()
        self.assertEqual(status, 200)
        for needle in ('data-l="ne"', "नेपाली", "makePicture", "koseli-menu.pdf", 'id="bk"'):
            self.assertIn(needle, page)
        self.assertEqual(call("POST", "/qr-menu/items", "ADMIN001", {
            "section_id": 1, "name_en": "x", "photo": "missing.png"})[0], 400)

    def test_settings_qr_and_offline_package(self):
        status, settings = call("PUT", "/qr-menu/settings", "ADMIN001",
                                {"title_en": "Test Onboard Menu", "currency": "NPR"})
        self.assertEqual((status, settings["title_en"]), (200, "Test Onboard Menu"))
        status, svg, _ = raw("GET", "/qr-menu/qr.svg?url=http%3A%2F%2F10.0.0.5%2Fmenu", "ADMIN001")
        self.assertEqual(status, 200)
        self.assertTrue(svg.startswith(b"<svg") or b"<svg" in svg[:200])
        self.assertEqual(raw("GET", "/qr-menu/qr.svg?url=javascript%3Aalert(1)", "ADMIN001")[0], 400)

        _, section = call("POST", "/qr-menu/sections", "ADMIN001", {"name_en": "Offline Drinks"})
        _, image = upload("ADMIN001", PNG)
        call("POST", "/qr-menu/items", "ADMIN001",
             {"section_id": section["id"], "name_en": "Sample Tea", "price": 300, "photo": image["name"]})
        status, body, headers = raw("GET", "/qr-menu/offline.zip", "ADMIN001")
        self.assertEqual(status, 200)
        names = zipfile.ZipFile(io.BytesIO(body)).namelist()
        for expected in ("koseli-menu/public/index.html", "koseli-menu/server.py", "koseli-menu/qrgen.py",
                         "koseli-menu/start-server.bat", "koseli-menu/public/qr.html",
                         f"koseli-menu/public/assets/media/{image['name']}"):
            self.assertIn(expected, names)
        index = zipfile.ZipFile(io.BytesIO(body)).read("koseli-menu/public/index.html").decode()
        self.assertIn('M="assets/media/"', index)
        self.assertIn("Test Onboard Menu", index)


if __name__ == "__main__":
    unittest.main()


class MenuChatTests(unittest.TestCase):
    """7.19: the QR menu's chat assistant. No real AI service is called."""

    def tearDown(self):
        call("PUT", "/qr-menu/chat-settings", "ADMIN001", {"enabled": True, "provider": "none", "api_key": "-"})

    def test_page_has_the_assistant_and_chat_falls_back_without_ai(self):
        page = raw("GET", "/public/menu")[1].decode()
        self.assertIn('id="kcFab"', page)
        self.assertIn("customercare@himalaya-airlines.com", page)
        self.assertIn("cash only", page)
        self.assertIn('"ai": false', page)
        status, out = call("POST", "/public/menu/chat", body={"messages": [{"role": "user", "content": "hello"}]})
        self.assertEqual((status, out), (200, {"fallback": True}))
        # Only passengers' turns end a conversation; empty or odd roles are refused.
        self.assertEqual(call("POST", "/public/menu/chat", body={"messages": [{"role": "system", "content": "x"}]})[0], 422)

    def test_settings_keep_the_key_secret(self):
        self.assertEqual(call("GET", "/qr-menu/chat-settings", "INV001")[0], 403)
        self.assertEqual(call("PUT", "/qr-menu/chat-settings", "ADMIN001", {"provider": "openai"})[0], 400)
        self.assertEqual(call("PUT", "/qr-menu/chat-settings", "ADMIN001", {"provider": "gemini", "api_key": "<script>"})[0], 400)
        key = "TESTKEY_" + "x" * 30 + "9876"
        status, out = call("PUT", "/qr-menu/chat-settings", "ADMIN001",
                           {"enabled": True, "provider": "gemini", "api_key": key, "bot_name": "Koseli friend"})
        self.assertEqual(status, 200, out)
        self.assertTrue(out["key_saved"])
        self.assertEqual(out["key_hint"], "…9876")
        self.assertNotIn(key, json.dumps(out))
        connection = get_connection()
        stored = connection.execute("SELECT value FROM app_settings WHERE key='chat_key'").fetchone()[0]
        connection.close()
        self.assertNotIn(key, stored)
        page = raw("GET", "/public/menu")[1].decode()
        self.assertNotIn(key, page)
        self.assertIn('"ai": true', page)
        self.assertIn("Koseli friend", page)
        # Saving again without a key keeps it; "-" removes it.
        self.assertTrue(call("PUT", "/qr-menu/chat-settings", "ADMIN001", {"provider": "gemini"})[1]["key_saved"])
        self.assertFalse(call("PUT", "/qr-menu/chat-settings", "ADMIN001", {"provider": "gemini", "api_key": "-"})[1]["key_saved"])

    def test_ai_answer_uses_the_live_menu_and_falls_back_on_error(self):
        from routers import menu_chat
        call("PUT", "/qr-menu/chat-settings", "ADMIN001", {"provider": "groq", "api_key": "gsk_" + "a" * 40})
        seen = {}

        def fake(url, payload, headers):
            seen["url"], seen["payload"], seen["headers"] = url, payload, headers
            return {"choices": [{"message": {"content": "Welcome aboard! Try the **Gurkhas & Guns Whiskey (90ml)** with Cup Noodles."}}]}

        original = menu_chat._call_json
        menu_chat._call_json = fake
        try:
            status, out = call("POST", "/public/menu/chat", body={
                "messages": [{"role": "user", "content": "What goes with whiskey?"}], "lang": "en", "destination": "Dubai"})
        finally:
            menu_chat._call_json = original
        self.assertEqual(status, 200, out)
        self.assertEqual(out["engine"], "ai")
        self.assertNotIn("**", out["reply"])
        self.assertTrue(out["items"], out)
        system = seen["payload"]["messages"][0]["content"]
        self.assertIn("Gurkhas & Guns Whiskey (90ml)", system)        # the live menu
        self.assertIn("CASH only", system)
        self.assertIn("customercare@himalaya-airlines.com", system)
        self.assertIn("Dubai", system)
        self.assertTrue(seen["headers"]["Authorization"].startswith("Bearer gsk_"))
        # A product removed from the menu is gone from what the AI is told.
        _, menu = call("GET", "/qr-menu", "ADMIN001")
        item = [i for s in menu["sections"] for i in s["items"] if i["name_en"] == "Gurkhas & Guns Whiskey (90ml)"][0]
        self.assertEqual(call("DELETE", f"/qr-menu/items/{item['id']}", "ADMIN001")[0], 200)
        menu_chat._call_json = fake
        try:
            call("POST", "/public/menu/chat", body={"messages": [{"role": "user", "content": "whiskey?"}]})
        finally:
            menu_chat._call_json = original
        self.assertNotIn("Gurkhas & Guns Whiskey (90ml)", seen["payload"]["messages"][0]["content"])
        call("POST", "/qr-menu/restore-koseli", "ADMIN001")

        def broken(url, payload, headers):
            raise RuntimeError("HTTP 429: quota")
        menu_chat._call_json = broken
        try:
            self.assertEqual(call("POST", "/public/menu/chat", body={"messages": [{"role": "user", "content": "hi"}]})[1], {"fallback": True})
        finally:
            menu_chat._call_json = original

    def test_feedback_is_kept_with_optional_details(self):
        self.assertEqual(call("POST", "/public/menu/feedback", body={})[0], 400)
        status, _ = call("POST", "/public/menu/feedback", body={
            "rating": 5, "message": "Lovely crew", "name": "Test Passenger", "phone": "+977 98-000<x>", "pnr": "ab-12cd"})
        self.assertEqual(status, 200)
        self.assertEqual(call("GET", "/qr-menu/feedback", "INV001")[0], 403)
        _, data = call("GET", "/qr-menu/feedback", "ADMIN001")
        row = data["items"][0]
        self.assertEqual((row["rating"], row["pnr"], row["phone"]), (5, "AB12CD", "+977 98-000"))
        self.assertGreaterEqual(data["new"], 1)
        self.assertEqual(call("POST", f"/qr-menu/feedback/{row['id']}/reviewed", "ADMIN001")[0], 200)
        self.assertEqual(call("DELETE", f"/qr-menu/feedback/{row['id']}", "ADMIN001")[0], 200)
        self.assertEqual(call("DELETE", f"/qr-menu/feedback/{row['id']}", "ADMIN001")[0], 404)

    def test_offline_package_has_the_built_in_assistant(self):
        status, body, _ = raw("GET", "/qr-menu/offline.zip", "ADMIN001")
        self.assertEqual(status, 200)
        html = zipfile.ZipFile(io.BytesIO(body)).read("koseli-menu/public/index.html").decode()
        self.assertIn('id="kcFab"', html)
        self.assertIn('"ai": false', html)
