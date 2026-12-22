"""7.18: own crew logins, offline multi-phone selling, currency rounding,
cash sheets, forms outside the flight flow, diversions, monthly rates, and a
permission sweep over every route. Synthetic data only, throw-away database."""

import json
import math
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BACKEND))
_TMP = tempfile.mkdtemp(prefix="obs-crew-test-")
os.environ.setdefault("OBS_DB_PATH", os.path.join(_TMP, "crew.db"))
os.environ["OBS_EMBEDDED_WORKER"] = "0"

import uvicorn  # noqa: E402

import main  # noqa: E402
from database import DEFAULT_CREW_PASSWORD, get_connection  # noqa: E402
from report_forms import REPORT_TYPES  # noqa: E402
from tests.fake_smtp import free_port  # noqa: E402

PORT = free_port()
BASE = f"http://127.0.0.1:{PORT}"
TOKENS = {}
NEW_PASSWORD = "Trolley#Count2026"
CREW = ["10046", "10131", "10043", "10049"]      # four crew members from the roster
_server = None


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


def raw(method, path, token=None, body=None, headers=None):
    h = {"Content-Type": "application/json", **(headers or {})}
    if token:
        h["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(f"{BASE}{path}", data=json.dumps(body).encode() if body is not None else None,
                                     method=method, headers=h)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            data = response.read()
            ctype = response.headers.get("Content-Type", "")
            return response.status, (json.loads(data or b"null") if "json" in ctype else data.decode("utf-8", "replace"))
    except urllib.error.HTTPError as exc:
        data = exc.read()
        try:
            return exc.code, json.loads(data or b"null")
        except ValueError:
            return exc.code, data.decode("utf-8", "replace")


def login(who):
    """Sign in; a crew login changes its default password first, as the app forces."""
    if who in TOKENS:
        return TOKENS[who]
    from routers import auth as _auth
    _auth._ip_failures.clear()          # other test modules share this server's address
    candidates = (NEW_PASSWORD, DEFAULT_CREW_PASSWORD) if who.isdigit() else ("1234", NEW_PASSWORD)
    for password in candidates:
        status, out = raw("POST", "/login", body={"employee_id": who, "password": password})
        if status == 200:
            break
    assert status == 200, (who, out)
    token = out["token"]
    if out.get("user", {}).get("must_change_password") or out.get("must_change_password"):
        status, changed = raw("POST", "/change-password", token, {
            "old_password": password, "new_password": NEW_PASSWORD, "confirm_password": NEW_PASSWORD})
        assert status == 200, changed
        status, out = raw("POST", "/login", body={"employee_id": who, "password": NEW_PASSWORD})
        assert status == 200, out
        token = out["token"]
    TOKENS[who] = token
    return token


def call(method, path, who=None, body=None):
    return raw(method, path, login(who) if who else None, body)


class CrewSystemTests(unittest.TestCase):
    seq = 0

    @classmethod
    def setUpClass(cls):
        connection = get_connection()
        cls.member = {r["crew_code"]: r["id"] for r in connection.execute("SELECT id, crew_code FROM crew_members")}
        connection.close()

    def tearDown(self):
        connection = get_connection()
        connection.execute("UPDATE flights SET trip_completed_at=COALESCE(trip_completed_at, '2026-01-01T00:00:00')")
        connection.commit()
        connection.close()

    # ------------------------------------------------------------------ helpers
    def trip(self, trip_type="ROUND_TRIP", loaded=10, crew=CREW, days=0):
        CrewSystemTests.seq += 1
        flight_date = (date.today() + timedelta(days=days)).isoformat()
        status, legs = call("POST", "/flights", "INV001", {
            "flight_number": f"H9{300 + CrewSystemTests.seq}", "flight_date": flight_date, "origin": "KTM",
            "destination": "DXB", "trip_type": trip_type})
        self.assertEqual(status, 200, legs)
        legs.sort(key=lambda l: 0 if l["direction"] == "OUTBOUND" else 1)
        status, out = call("POST", f"/trips/{legs[0]['id']}/assign", "INV001", {"crew_accounts": list(crew)})
        self.assertEqual(status, 200, out)
        products = call("GET", "/main-inventory", "INV001")[1]
        product = max(products, key=lambda p: p["quantity"])
        status, out = call("POST", "/inventory/load", "INV001",
                           {"flight_id": legs[0]["id"], "lines": [{"product_id": product["product_id"], "loaded_quantity": loaded}]})
        self.assertEqual(status, 200, out)
        price = [p for p in call("GET", "/products", "INV001")[1] if p["id"] == product["product_id"]][0]["selling_price"]
        return legs, product["product_id"], float(price)

    def open_leg(self, leg, who=CREW[0]):
        self.assertEqual(call("PUT", f"/flights/{leg['id']}/pax-load", who, {"passengers": 150})[0], 200)
        status, group = call("POST", f"/flights/{leg['id']}/duty-group", who,
                             {"member_ids": [self.member[c] for c in CREW]})
        self.assertEqual(status, 200, group)
        return group

    def offline_sale(self, who, leg, product, qty=1, currency="NPR", amount=None, seat="12A", cart=None):
        CrewSystemTests.seq += 1
        tx = {"order_ref": f"OFF-{who}-{leg['id']}-{CrewSystemTests.seq:04d}", "flight_id": leg["id"],
              "seat_number": seat, "lines": [{"product_id": product, "quantity": qty}], "cart": cart,
              "payment_currency": currency, "transaction_time": f"{date.today().isoformat()}T10:00:00"}
        if amount is not None:
            tx["payment_amount"] = amount
        status, out = call("POST", "/sales/sync", who, {"transactions": [tx]})
        self.assertEqual(status, 200, out)
        return out["results"][0]

    # ------------------------------------------------------------------ tests
    def test_01_every_crew_member_has_a_login(self):
        # A new roster entry: its login starts on the default, which must be changed first.
        code = f"98{int(time.time()) % 1000:03d}"
        self.assertEqual(call("POST", "/crew-members", "ADMIN001", {"crew_code": code, "name": "NEW JOINER", "position": "Cabin Crew"})[0], 200)
        status, out = raw("POST", "/login", body={"employee_id": code, "password": DEFAULT_CREW_PASSWORD})
        self.assertEqual(status, 200, out)
        token = out["token"]
        self.assertTrue(out.get("user", {}).get("must_change_password", out.get("must_change_password")), out)
        # Nothing but the password change works until then.
        self.assertEqual(raw("GET", "/flights", token)[0], 403)
        token = login(CREW[0])
        status, me = raw("GET", "/me", token)
        self.assertEqual((status, me["role"]), (200, "crew"), me)
        accounts = {a["employee_id"] for a in call("GET", "/crew-accounts", "INV001")[1]}
        self.assertTrue(set(CREW) <= accounts)
        # A new roster entry gets a login straight away; deactivating it disables the login.
        status, member = call("POST", "/crew-members", "ADMIN001", {"crew_code": "99901", "name": "TEST CREW", "position": "Cabin Crew"})
        self.assertEqual(status, 200, member)
        self.assertEqual(raw("POST", "/login", body={"employee_id": "99901", "password": DEFAULT_CREW_PASSWORD})[0], 200)
        self.assertEqual(call("PUT", f"/crew-members/{member['id']}", "ADMIN001",
                              {"crew_code": "99901", "name": "TEST CREW", "position": "Cabin Crew", "active": False})[0], 200)
        self.assertNotEqual(raw("POST", "/login", body={"employee_id": "99901", "password": DEFAULT_CREW_PASSWORD})[0], 200)

    def test_02_offline_phones_share_one_trolley(self):
        (out, back), product, price = self.trip(loaded=10)
        self.open_leg(out)
        # Another phone entering a different list does not replace the first one.
        status, again = call("POST", f"/flights/{out['id']}/duty-group", CREW[1],
                             {"member_ids": [self.member[c] for c in CREW[:2]]})
        self.assertEqual((status, again.get("already_formed")), (200, True), again)
        # Four phones, each sold 2 of the 10 offline, upload when they land.
        for who in CREW:
            for _ in range(2):
                self.assertEqual(self.offline_sale(who, out, product)["status"], "success")
        position = call("GET", f"/flights/{out['id']}/sector-stock", "MGT001")[1]
        line = [i for i in position["items"] if i["product_id"] == product][0]
        self.assertEqual((line["sold_quantity"], line["expected_remaining"]), (8, 2))
        # The seller of each sale is the login; the ranking shows all four.
        ranking = call("GET", f"/crew-ranking?year={out['flight_date'][:4]}", "MGT001")[1]["sales_ranking"]
        mine = {r["crew_code"]: r for r in ranking}
        for who in CREW:
            self.assertGreaterEqual(mine[who]["units"], 2)
        # A fifth upload claiming more than is left is kept (the cash is real) and flagged.
        result = self.offline_sale(CREW[0], out, product, qty=3)
        self.assertEqual(result["status"], "success", result)
        diff = call("GET", f"/sales/flights/{out['id']}/differences", "MGT001")[1]
        self.assertTrue(any(c["field"] == "oversell" for c in diff["conflicts"]), diff)
        # A live (online) sale beyond the stock is still refused.
        CrewSystemTests.seq += 1
        status, err = call("POST", "/sales", CREW[1], {
            "order_ref": f"LIVE-{out['id']}-{CrewSystemTests.seq:04d}", "flight_id": out["id"], "seat_number": "3C",
            "lines": [{"product_id": product, "quantity": 1}], "transaction_time": f"{date.today().isoformat()}T11:00:00"})
        self.assertEqual(status, 422, err)

    def test_03_currency_is_rounded_up_to_the_next_unit(self):
        month = date.today().strftime("%Y-%m")
        self.assertEqual(call("POST", "/exchange-rates/month", "FIN001", {
            "month": month, "rates": [{"currency_code": "AED", "unit": 1, "rate_to_npr": 40.80}]})[0], 200)
        (leg,), product, price = self.trip("ONE_WAY")
        self.open_leg(leg)
        result = self.offline_sale(CREW[0], leg, product, qty=1, currency="AED")
        expected = math.ceil(price / 40.80 - 1e-9)
        self.assertEqual((result["currency"], result["total_currency"]), ("AED", float(expected)), result)
        self.assertEqual(result["total_currency"], float(int(result["total_currency"])))   # a whole number
        sales = call("GET", f"/sales?flight_id={leg['id']}&page=1", "MGT001")[1]["items"]
        self.assertAlmostEqual(sum(s["transaction_currency_amount"] for s in sales), expected)
        # 3.0 stays 3; anything above goes up.
        from routers.sales import currency_amount
        self.assertEqual(currency_amount(122.4, 40.8, "AED"), 3.0)
        self.assertEqual(currency_amount(122.5, 40.8, "AED"), 4.0)
        self.assertEqual(currency_amount(102.0, 40.8, "AED"), 3.0)    # 2.5 -> 3
        self.assertEqual(currency_amount(150.0, 1.0, "NPR"), 150.0)

    def test_04_stock_counts_once_for_the_trolley_and_the_flow_needs_no_forms(self):
        (out, back), product, price = self.trip(loaded=10)
        self.open_leg(out)
        for who in CREW:
            self.offline_sale(who, out, product)
        for who in CREW:
            self.assertEqual(call("PUT", f"/flights/{out['id']}/finish", who)[0], 200)
            self.assertEqual(call("GET", f"/flights/{out['id']}/trip-progress", who)[1]["step"], "STOCK_FIRST")
        # A counts the trolley: 10 loaded, 4 sold -> 6 expected; A finds 6.
        status, count = call("POST", f"/flights/{out['id']}/sector-stock", CREW[0],
                             {"lines": [{"product_id": product, "declared_remaining": 6}]})
        self.assertEqual((status, count["submitted"]), (200, True), count)
        # B counted 5 on another phone while offline: A's stands, B's is a difference.
        status, b = call("POST", f"/flights/{out['id']}/sector-stock", CREW[1],
                         {"lines": [{"product_id": product, "declared_remaining": 5}]})
        self.assertEqual((status, b.get("conflict")), (200, True), b)
        self.assertEqual([i for i in b["items"] if i["product_id"] == product][0]["declared_remaining"], 6)
        # C says another crew member did it.
        status, c = call("POST", f"/flights/{out['id']}/sector-stock", CREW[2], {"by_other": True})
        self.assertEqual(status, 200, c)
        for who in CREW[:3]:
            self.assertEqual(call("GET", f"/flights/{out['id']}/trip-progress", who)[1]["step"], "START_SECOND", who)
        # No form was filed and the second flight still starts.
        for who in CREW:
            self.assertEqual(call("POST", f"/flights/{back['id']}/start-second", who)[0], 200, who)
        self.assertEqual(call("PUT", f"/flights/{back['id']}/pax-load", CREW[0], {"passengers": 140})[0], 200)
        self.assertEqual(call("POST", f"/flights/{back['id']}/duty-group", CREW[0],
                              {"member_ids": [self.member[c] for c in CREW]})[0], 200)
        for who in CREW:
            self.offline_sale(who, back, product, seat="20A")
            self.assertEqual(call("PUT", f"/flights/{back['id']}/finish", who)[0], 200)
        # Final return: 10 - 4 - 4 = 2 expected, A declares 2.
        # 7.21: Inventory seals the trolley case with the load.
        self.assertEqual(call("POST", "/inventory/load", "INV001", {"flight_id": out["id"], "lines": [],
                                                                    "seals": ["123123", "154636, 154637/154638 157527", "", "9"]})[0], 200)
        status, r1 = call("POST", "/reconciliations", CREW[0], {"flight_id": out["id"], "lines": [{"product_id": product, "declared_remaining": 2}],
                                                                "seals": {"1": "3123"}})
        self.assertEqual((status, r1["status"]), (200, "PENDING"), r1)
        line = [i for i in r1["items"] if i["product_id"] == product][0]
        self.assertEqual((line["expected_remaining"], line["declared_remaining"], line["variance"]), (2, 2, 0))
        status, r2 = call("POST", "/reconciliations", CREW[1], {"flight_id": out["id"], "lines": [{"product_id": product, "declared_remaining": 3}]})
        self.assertEqual((status, r2.get("conflict")), (200, True), r2)
        seals = call("GET", f"/seals/{back['id']}", "MGT001")[1]
        by = {x["place"]: x for x in seals["seals"]}
        self.assertEqual((by["FWD"]["warehouse_seal"], by["FWD"]["crew_seal"], by["FWD"]["crew_by"]), ("123123", "3123", CREW[0]))
        self.assertEqual(by["AFT"]["warehouse_numbers"], ["154636", "154637", "154638", "157527"])
        self.assertEqual(by["Extra 1"]["warehouse_seal"], "9")
        self.assertEqual(by["Pouch"]["warehouse_seal"], None)
        self.assertEqual(seals["route"], "KTM DXB KTM")
        listed = call("GET", f"/seals?q={out['flight_number']}", "INV001")[1]
        self.assertTrue(any(t["flight_id"] == out["id"] and t["crew_sealed"] == 1 for t in listed["items"]), listed)
        self.assertEqual(call("GET", "/seals", CREW[0])[0], 403)
        self.assertEqual(call("PUT", f"/seals/{out['id']}/crew", CREW[2], {"seals": {"1": "3124", "3": "77 78"}})[1]["seals"][0]["crew_seal"], "3124")
        # 7.24: FWD/AFT entered on their own later; the pouch and the crew seals stay.
        status, sealed = call("PUT", f"/seals/{back['id']}/warehouse", "INV001", {"seals": ["F1 F2", "A1", "123", "9"]})
        self.assertEqual(status, 200, sealed)
        self.assertEqual({x["place"]: x["warehouse_seal"] for x in sealed["seals"]}["FWD"], "F1, F2")
        self.assertEqual(call("PUT", f"/seals/{out['id']}/warehouse", CREW[0], {"seals": ["x"]})[0], 403)
        pouch = [x for x in call("GET", f"/seals/{out['id']}", "INV001")[1]["seals"] if x["place"] == "Pouch"][0]
        self.assertEqual(pouch["crew_numbers"], ["77", "78"])
        self.assertEqual(call("PUT", f"/seals/{out['id']}/crew", "FIN001", {"seals": {"1": "9"}})[0], 403)
        self.assertEqual(call("POST", f"/flights/{out['id']}/stock-return-by-other", CREW[2])[0], 200)
        for who in CREW:
            status, done = call("POST", f"/flights/{out['id']}/complete-trip", who)
            self.assertEqual((status, done["step"]), (200, "DONE"), (who, done))
        diff = call("GET", f"/sales/flights/{out['id']}/differences", "MGT001")[1]
        self.assertTrue(any(c["field"] == "stock_count" for c in diff["conflicts"]))
        diff = call("GET", f"/sales/flights/{back['id']}/differences", "MGT001")[1]
        merged = call("GET", f"/flights/{out['id']}/trip-progress", "MGT001")[1]
        self.assertTrue(merged["completed"])

    def test_05_forms_outside_the_flow_draft_then_final(self):
        (leg,), product, price = self.trip("ONE_WAY")
        sectors = call("GET", "/flight-reports/my-sectors", CREW[0])[1]
        self.assertTrue(any(s["id"] == leg["id"] for s in sectors))
        t = REPORT_TYPES[0]
        # A draft, before the flight has even been opened.
        status, draft = call("POST", "/flight-reports", CREW[0], {"flight_id": leg["id"], "report_type": t, "payload": {}, "submit": False})
        self.assertEqual((status, draft["status"]), (200, "DRAFT"), draft)
        status, draft = call("POST", "/flight-reports", CREW[1], {"flight_id": leg["id"], "report_type": t, "payload": {}, "submit": False})
        self.assertEqual(status, 200, draft)
        # B leaves the rest to a colleague with one press.
        status, sector = call("POST", "/flight-reports/defer-all", CREW[2], {"flight_id": leg["id"]})
        self.assertEqual(status, 200, sector)
        # Final submission locks it for the crew; the audit log names who.
        status, sector = call("POST", "/flight-reports/final-submit", CREW[0], {"flight_id": leg["id"]})
        self.assertEqual(status, 200, sector)
        entry = [e for e in sector["reports"] if e["report_type"] == t][0]
        self.assertEqual((entry["status"], entry["report"]["submitted_by"]), ("SUBMITTED", CREW[0]))
        self.assertEqual(call("POST", "/flight-reports", CREW[1], {"flight_id": leg["id"], "report_type": t, "payload": {}, "submit": False})[0], 400)
        self.assertEqual(call("PUT", f"/flight-reports/{entry['report']['id']}", CREW[0], {"payload": {}, "remarks": "x"})[0], 403)
        self.assertEqual(call("POST", f"/flight-reports/{entry['report']['id']}/unsubmit", CREW[0])[0], 403)
        again = call("POST", "/flight-reports/final-submit", CREW[0], {"flight_id": leg["id"]})
        self.assertEqual((again[0], again[1].get("already_submitted")), (200, True))
        # Management: trip by trip, with pending forms.
        trips = call("GET", f"/flight-reports/trips?date={leg['flight_date']}", "MGT001")[1]
        mine = [x for x in trips if x["root_id"] == leg["id"]][0]
        self.assertEqual(mine["label"], f"KTM-DXB ({leg['flight_date']})")
        states = {f["report_type"]: f["status"] for f in mine["legs"][0]["forms"]}
        self.assertEqual(states[t], "SUBMITTED")
        self.assertTrue(all(v in ("PENDING", "AWAITING_OTHER") for k, v in states.items() if k != t))
        # Inventory reads but cannot write or switch forms off.
        self.assertEqual(call("GET", f"/flight-reports/trips?date={leg['flight_date']}", "INV001")[0], 200)
        # Inventory reads the form definitions (to open a form read-only), Finance does not.
        self.assertEqual(call("GET", "/report-forms", "INV001")[0], 200)
        self.assertEqual(call("GET", "/report-forms", "FIN001")[0], 403)
        self.assertEqual(call("GET", f"/flights/{leg['id']}/reports", "INV001")[0], 200)
        self.assertEqual(call("POST", "/flight-reports", "INV001", {"flight_id": leg["id"], "report_type": t, "payload": {}})[0], 403)
        self.assertEqual(call("PUT", "/report-forms/visibility", "INV001", {"enabled": REPORT_TYPES})[0], 403)
        # A crew member not on the sector cannot see it.
        self.assertEqual(call("GET", f"/flights/{leg['id']}/reports", "10295")[0], 403)
        self.assertEqual(call("GET", "/flight-reports/trips", CREW[0])[0], 403)

    def test_06_diversion(self):
        (leg,), product, price = self.trip("ONE_WAY")
        self.open_leg(leg)
        self.assertEqual(call("POST", f"/flights/{leg['id']}/diversion", CREW[0],
                              {"diverted_to": "12", "reason": "Weather", "remarks": "x"})[0], 422)
        self.assertEqual(call("POST", f"/flights/{leg['id']}/diversion", CREW[0],
                              {"diverted_to": "KTM", "reason": "Weather", "remarks": "Fog at DXB"})[0], 400)
        status, out = call("POST", f"/flights/{leg['id']}/diversion", CREW[0],
                           {"diverted_to": "mct", "reason": "Weather", "remarks": "Fog at DXB", "client_ref": f"DV-{leg['id']}"})
        self.assertEqual(status, 200, out)
        replay = call("POST", f"/flights/{leg['id']}/diversion", CREW[0],
                      {"diverted_to": "MCT", "reason": "Weather", "remarks": "Fog at DXB", "client_ref": f"DV-{leg['id']}"})
        self.assertEqual((replay[0], len(replay[1]["diversions"])), (200, 1))
        flight = [f for f in call("GET", "/flights", "MGT001")[1] if f["id"] == leg["id"]][0]
        self.assertEqual((flight["destination"], flight["original_destination"]), ("MCT", "DXB"))
        self.assertEqual(call("POST", f"/flights/{leg['id']}/diversion", "10295",
                              {"diverted_to": "BKK", "reason": "x1", "remarks": "x1"})[0], 403)
        self.assertEqual(call("POST", f"/flights/{leg['id']}/diversion", "FIN001",
                              {"diverted_to": "BKK", "reason": "x1", "remarks": "x1"})[0], 403)

    def test_06b_a_sector_can_divert_several_times(self):
        """7.19: every diversion is kept, each with where it came from."""
        (leg,), product, price = self.trip("ONE_WAY")
        self.open_leg(leg)
        for code, why in (("MCT", "Fog at DXB"), ("BAH", "Runway closed at MCT"), ("DOH", "Crew duty hours")):
            status, out = call("POST", f"/flights/{leg['id']}/diversion", CREW[0],
                               {"diverted_to": code, "reason": "Weather", "remarks": why})
            self.assertEqual(status, 200, out)
        rows = call("GET", f"/flights/{leg['id']}/diversions", "MGT001")[1]
        self.assertEqual([(r["sequence"], r["previous_destination"], r["diverted_to"], r["planned_destination"]) for r in rows],
                         [(1, "DXB", "MCT", "DXB"), (2, "MCT", "BAH", "DXB"), (3, "BAH", "DOH", "DXB")])
        self.assertEqual([r["remarks"] for r in rows], ["Fog at DXB", "Runway closed at MCT", "Crew duty hours"])
        flight = [f for f in call("GET", "/flights", "MGT001")[1] if f["id"] == leg["id"]][0]
        self.assertEqual((flight["destination"], flight["original_destination"]), ("DOH", "DXB"))
        summary = call("GET", f"/sales/flights/{leg['id']}/summary", "MGT001")[1]
        self.assertEqual(len(summary["diversions"]), 3)
        # The same airport twice in a row is refused (the sector already ends there).
        self.assertEqual(call("POST", f"/flights/{leg['id']}/diversion", CREW[0],
                              {"diverted_to": "DOH", "reason": "Weather", "remarks": "again"})[0], 400)
        connection = get_connection()
        logged = connection.execute("SELECT COUNT(*) FROM audit_logs WHERE action='DIVERSION' AND target_id=?", (str(leg["id"]),)).fetchone()[0]
        connection.close()
        self.assertEqual(logged, 3)

    def test_07_monthly_rates(self):
        month = "2031-02"
        self.assertEqual(call("POST", "/exchange-rates/month", "FIN001", {
            "month": "2031-01", "rates": [{"currency_code": "USD", "rate_to_npr": 134.5}, {"currency_code": "AED", "rate_to_npr": 36.6}]})[0], 200)
        self.assertEqual(call("POST", "/exchange-rates/month", "INV001", {"month": month, "rates": []})[0], 403)
        status, copied = call("POST", "/exchange-rates/month/copy", "ADMIN001", {"month": month})
        self.assertEqual(status, 200, copied)
        rates = {r["currency_code"]: r for r in call("GET", f"/exchange-rates/month?month={month}", "FIN001")[1]["rates"]}
        self.assertEqual((rates["USD"]["rate_to_npr"], rates["USD"]["set_for_month"]), (134.5, True))
        self.assertEqual((rates["USD"]["effective_from"], rates["USD"]["effective_to"]), ("2031-02-01", "2031-02-28"))
        self.assertEqual(call("GET", "/exchange-rates/month?month=2031-13", "FIN001")[0], 400)

    def test_08_cash_sheet(self):
        """7.19: one block per sector: one opening and one closing float for the
        whole crew, and one collection for every sale on the sector."""
        (leg,), product, price = self.trip("ONE_WAY", crew=CREW[:2])
        self.open_leg(leg)
        a, b = CREW[0], CREW[1]
        for _ in range(3):
            self.offline_sale(a, leg, product)                 # A: 3 x price NPR
        self.offline_sale(b, leg, product)                     # B: 1 x price NPR
        url = f"/cash/flights/{leg['id']}"
        def sector(view):
            rows = view["blocks"] + view["pending_crew"]
            self.assertEqual(len(rows), 1, rows)
            return rows[0]
        # Before anything is saved: one empty sector block, with every sale of the sector.
        view = call("GET", url, "MGT001")[1]
        blk = sector(view)
        self.assertEqual(blk["crew_account"], "SECTOR")
        self.assertAlmostEqual(blk["auto"]["total_npr"], price * 4)          # both phones together
        self.assertEqual(len(blk["crew_list"]), len(CREW))                   # the duty group entered on board
        # Inventory hands out the floating cash once for the sector.
        status, sheet = call("PUT", f"{url}/blocks", "INV001", {
            "crew_account": a, "section": "float_open", "denominations": {"100": 25, "50": 25, "20": 25, "10": 25, "5": 25}})
        self.assertEqual(status, 200, sheet)
        self.assertEqual(sector(sheet)["float_open_total"], 4625)
        # Whatever account is named, it is the same block.
        self.assertEqual(call("PUT", f"{url}/blocks", "INV001", {
            "crew_account": b, "section": "float_open", "denominations": {"100": 1}})[0], 400)   # already saved
        # Floating cash: Inventory or the administrator only; finance never fills.
        # Opening: Inventory only. Closing: the crew on the sector (not Inventory, not management).
        self.assertEqual(call("PUT", f"{url}/blocks", a, {"crew_account": a, "section": "float_open", "denominations": {"100": 1}})[0], 403)
        self.assertEqual(call("PUT", f"{url}/blocks", "INV001", {"crew_account": a, "section": "float_close", "denominations": {"100": 1}})[0], 403)
        self.assertEqual(call("PUT", f"{url}/blocks", "MGT001", {"crew_account": a, "section": "float_close", "denominations": {"100": 1}})[0], 403)
        self.assertEqual(call("PUT", f"{url}/blocks", "10295", {"crew_account": a, "section": "float_close", "denominations": {"100": 1}})[0], 403)
        view = call("GET", url, a)[1]
        self.assertEqual(view["may_section"], {"float_open": False, "float_close": True, "collection": True})
        self.assertFalse(sector(view)["editable"]["float_open"])
        self.assertTrue(sector(view)["editable"]["float_close"])
        self.assertEqual(call("PUT", f"{url}/blocks", "FIN001", {"crew_account": a, "section": "collection", "denominations": {}})[0], 403)
        fin = call("GET", url, "FIN001")[1]
        self.assertFalse(fin["sees_float"])
        self.assertEqual(sector(fin)["float_open_total"], 0)
        self.assertNotIn("FLOATING CASH BALANCE", call("GET", f"{url}/print", "FIN001")[1])
        self.assertEqual(call("GET", url, "10295")[0], 403)                 # not on the sector
        # The collection keeps adding up as sales sync, from any phone.
        self.offline_sale(b, leg, product)
        blk = sector(call("GET", url, "MGT001")[1])
        self.assertAlmostEqual(blk["auto"]["total_npr"], price * 5)
        self.assertEqual((blk["collected_from"], blk["total_collected"]), ("sales", price * 5))
        # 7.21: every crew member counts the cash of their own sales (B: 2, A: 3);
        # the sector adds the counts up. A is NPR 100 short.
        b_notes = {"5": int(price * 2) // 5}
        status, sheet = call("PUT", f"{url}/blocks", b, {"crew_account": a, "section": "collection", "denominations": b_notes})
        self.assertEqual(status, 200, sheet)
        blk = sector(sheet)
        self.assertEqual([c["crew_account"] for c in blk["contributions"]], [b])      # counted as B's own, whatever was named
        self.assertFalse(blk["collection_complete"])
        self.assertEqual([w["crew_account"] for w in blk["waiting_count_from"]], [a])
        self.assertEqual(blk["reconcile"]["status"], "pending")
        self.assertIn("Waiting for the cash count", blk["reconcile"]["reason"])
        self.assertEqual(call("POST", f"{url}/approve", "INV001", {"remarks": "x"})[0], 400)  # not complete
        short = int(price * 3) - 100
        notes = {"5": short // 5}
        status, sheet = call("PUT", f"{url}/blocks", a, {"crew_account": a, "section": "collection", "denominations": notes})
        self.assertEqual(status, 200, sheet)
        blk = sector(sheet)
        self.assertTrue(blk["collection_complete"])
        self.assertEqual(blk["total_collected"], price * 5 - 100)
        self.assertEqual({c["crew_account"]: c["difference"] for c in blk["contributions"]}, {a: -100.0, b: 0.0})
        # The same count replayed from the phone's offline queue is accepted; a different one is not.
        self.assertEqual(call("PUT", f"{url}/blocks", a, {"crew_account": a, "section": "collection", "denominations": notes})[0], 200)
        self.assertEqual(call("PUT", f"{url}/blocks", a, {"crew_account": a, "section": "collection", "denominations": {"5": 1}})[0], 400)
        short = int(price * 5) - 100
        # No notice until every rostered phone has uploaded (finished the sector).
        self.assertFalse([x for x in call("GET", "/cash/alerts", "MGT001")[1] if x["flight_id"] == leg["id"]])
        for who in (a, b):
            self.assertEqual(call("PUT", f"/flights/{leg['id']}/finish", who)[0], 200)
        sheet = call("GET", url, "MGT001")[1]
        self.assertEqual(sector(sheet)["differences"], [{"currency": "NPR", "entered": float(short), "system": price * 5, "difference": -100.0}])
        alerts = [x for x in call("GET", "/cash/alerts", a)[1] if x["flight_id"] == leg["id"]]
        self.assertEqual(len(alerts), 1)
        self.assertEqual(call("POST", f"/cash/alerts/{alerts[0]['id']}/fix", "MGT001", {"remarks": "system"})[0], 403)
        self.assertEqual(call("POST", f"{url}/approve", "INV001", {})[0], 400)       # open difference: remarks needed
        # The administrator corrects it with remarks; the notice closes by itself.
        full = int(price * 3)
        fixed_notes = {"5": full // 5}
        self.assertEqual(call("PUT", f"{url}/blocks", "ADMIN001", {"crew_account": a, "section": "collection", "denominations": fixed_notes})[0], 400)
        status, sheet = call("PUT", f"{url}/blocks", "ADMIN001", {"crew_account": a, "section": "collection",
                                                                 "denominations": fixed_notes, "remarks": "Recounted the bag"})
        self.assertEqual(status, 200, sheet)
        self.assertFalse([x for x in call("GET", "/cash/alerts", "MGT001")[1] if x["flight_id"] == leg["id"]])
        self.assertTrue(any(e["action"] == "CORRECTED" for e in sheet["events"]))
        self.assertAlmostEqual(sector(sheet)["commission"], sheet["totals"]["sector_commission"])
        status, sheet = call("POST", f"{url}/approve", "INV001", {"remarks": "OK"})
        self.assertEqual((status, sheet["status"]), (200, "APPROVED"), sheet)
        self.assertEqual(call("PUT", f"{url}/blocks", a, {"crew_account": a, "section": "float_close", "denominations": {}})[0], 400)
        # Bad notes are refused; the printed sheet escapes what people typed.
        self.assertEqual(call("PUT", f"{url}/blocks", "ADMIN001", {
            "crew_account": a, "section": "float_close", "denominations": {"300": 1}, "remarks": "x"})[0], 400)
        status, sheet = call("PUT", f"{url}/blocks", "ADMIN001", {
            "crew_account": a, "section": "float_close", "denominations": {"100": 25}, "remarks": "<script>alert(1)</script>"})
        self.assertEqual(status, 200, sheet)
        page = call("GET", f"{url}/print", "MGT001")[1]
        self.assertNotIn("<script>alert(1)</script>", page)
        # Paper-form FCY line: Deno x Qty gives the amount when no amount is written.
        status, sheet = call("PUT", f"{url}/blocks", "ADMIN001", {
            "crew_account": a, "section": "collection", "denominations": fixed_notes,
            "fcy": [{"currency": "AED", "amount": 0, "deno": 50, "qty": 3, "rate": 40.8}], "remarks": "paper form"})
        self.assertEqual(status, 200, sheet)
        self.assertEqual(sector(sheet)["fcy_collect"][0]["amount"], 150)

    def test_08b_cash_reconcile(self):
        """7.19: (opening - closing) + sales in NPR must equal the cash sales collection."""
        (leg,), product, price = self.trip("ONE_WAY", crew=CREW[:2])
        self.open_leg(leg)
        a = CREW[0]
        self.offline_sale(a, leg, product)
        self.offline_sale(CREW[1], leg, product)              # sales: 2 x price NPR, two phones
        url = f"/cash/flights/{leg['id']}"

        def rec(who="MGT001"):
            view = call("GET", url, who)[1]
            return (view["blocks"] + view["pending_crew"])[0]["reconcile"], view
        r, _ = rec()
        self.assertEqual((r["status"], r["sales_npr"]), ("pending", price * 2))
        # Float 1000 out, 900 back: NPR 100 of float went out as change.
        self.assertEqual(call("PUT", f"{url}/blocks", "INV001", {"crew_account": a, "section": "float_open", "denominations": {"100": 10}})[0], 200)
        self.assertEqual(call("PUT", f"{url}/blocks", a, {"crew_account": a, "section": "float_close", "denominations": {"100": 9}})[0], 200)
        r, _ = rec()
        self.assertEqual((r["status"], r["float_difference"], r["expected"]), ("pending", 100, price * 2 + 100))
        total = int(price * 2 + 100)
        self.assertEqual(total % 5, 0)
        # A hands in the whole bag; the other phone sold too, so it still waits for that count.
        self.assertEqual(call("PUT", f"{url}/blocks", a, {"crew_account": a, "section": "collection", "denominations": {"5": total // 5}})[0], 200)
        r, _ = rec()
        self.assertEqual(r["status"], "pending")
        self.assertEqual(call("PUT", f"{url}/blocks", CREW[1], {"section": "collection", "crew_account": CREW[1], "denominations": {}})[0], 200)
        r, view = rec()
        self.assertEqual((r["status"], r["difference"], r["collected"]), ("match", 0, total))
        fr, fview = rec("FIN001")
        self.assertEqual((fr["status"], fr["float_difference"], fr["opening"]), ("match", None, None))
        self.assertIsNone(fview["totals"]["reconcile"]["float_difference"])
        self.assertEqual(call("PUT", f"{url}/blocks", "ADMIN001", {"crew_account": a, "section": "collection",
                                                                   "denominations": {"5": total // 5 - 1}, "remarks": "recount"})[0], 200)
        r, view = rec()
        self.assertEqual((r["status"], r["difference"]), ("mismatch", -5))
        self.assertIn("CASH RECONCILE", call("GET", f"{url}/print", "MGT001")[1])

    def test_08c_return_sector_opening_by_crew(self):
        """7.19: Crew 1 (outbound) opening: Inventory. Crew 2 (return) opening:
        the crew, pre-filled with what was left after the outbound sector."""
        (out, back), product, price = self.trip("ROUND_TRIP", crew=CREW[:2], days=400)
        a = CREW[0]
        u_out, u_back = f"/cash/flights/{out['id']}", f"/cash/flights/{back['id']}"
        self.assertEqual(call("PUT", f"{u_out}/blocks", a, {"crew_account": a, "section": "float_open", "denominations": {"100": 10}})[0], 403)
        self.assertEqual(call("PUT", f"{u_out}/blocks", "INV001", {"crew_account": a, "section": "float_open", "denominations": {"100": 10}})[0], 200)
        view = call("GET", u_back, a)[1]
        self.assertTrue(view["may_section"]["float_open"])
        self.assertIsNone(view["opening_from_previous"])
        self.assertEqual([x["id"] for x in view["trip_legs"]], [out["id"], back["id"]])
        # Closing of Crew 1 by the crew, then the return opens with it.
        self.assertEqual(call("PUT", f"{u_out}/blocks", a, {"crew_account": a, "section": "float_close", "denominations": {"100": 8}})[0], 200)
        view = call("GET", u_back, a)[1]
        self.assertEqual(view["opening_from_previous"], {"100": 8})
        status, sheet = call("PUT", f"{u_back}/blocks", CREW[1], {"crew_account": a, "section": "float_open", "denominations": {"100": 8}})
        self.assertEqual(status, 200, sheet)
        self.assertEqual((sheet["blocks"][0]["float_open_total"], sheet["blocks"][0]["float_open_by"]), (800, CREW[1]))
        self.assertIsNone(call("GET", u_back, "FIN001")[1]["opening_from_previous"])     # Finance: no float

    def test_08d_round_trip_cash_statement(self):
        """7.21: the closing count with "used" notes; the return crew makes the
        float up again from the sales cash; the statement accounts for it on
        each sector and over the whole trip."""
        (out, back), product, price = self.trip("ROUND_TRIP", crew=CREW[:1], days=410)
        a = CREW[0]
        self.open_leg(out)
        for _ in range(2):
            self.offline_sale(a, out, product)                  # outbound sales: 2 x price
        uo, ub = f"/cash/flights/{out['id']}", f"/cash/flights/{back['id']}"

        def blk(url, who="MGT001"):
            v = call("GET", url, who)[1]
            return (v["blocks"] + v["pending_crew"])[0]
        # Inventory: opening 20 x 100. Crew 1 closing: 3 notes of 100 used as change -> 17 left.
        self.assertEqual(call("PUT", f"{uo}/blocks", "INV001", {"section": "float_open", "denominations": {"100": 20}})[0], 200)
        status, sheet = call("PUT", f"{uo}/blocks", a, {"section": "float_close", "denominations": {"100": 17}, "used": {"100": 3}})
        self.assertEqual(status, 200, sheet)
        b1 = (sheet["blocks"] + sheet["pending_crew"])[0]
        self.assertEqual((b1["float_close_total"], b1["float_close_used"]), (1700, {"100": 3}))
        # Crew 1's sales cash: sales + the 300 of change = sales + 300 handed... counted after making up Crew 2's float.
        r = blk(uo)["reconcile"]
        self.assertEqual(r["status"], "pending")
        # Crew 2 makes the float up to Crew 1's opening (2000): 1700 left + 300 from the sales cash.
        view = blk(ub, a)
        self.assertEqual((view["previous_opening_total"], view["previous_closing_total"]), (2000, 1700))
        self.assertEqual(call("PUT", f"{ub}/blocks", a, {"section": "float_open", "denominations": {"100": 20}})[0], 200)
        self.assertEqual(blk(ub)["transfer_in"], 300)
        self.assertEqual(blk(uo)["transfer_out"], 300)
        # Crew 1 counts the sales cash left after giving 300 to the float: sales exactly.
        sales = int(price * 2)
        self.assertEqual(call("PUT", f"{uo}/blocks", a, {"section": "collection", "denominations": {"5": sales // 5}})[0], 200)
        r = blk(uo)["reconcile"]
        # E = (2000 - 1700) + sales - 300 = sales
        self.assertEqual((r["float_difference"], r["transfer_out"], r["expected"], r["status"]), (300, 300, sales, "match"))
        # Finance sees the result, not the float figures.
        fr = blk(uo, "FIN001")
        self.assertIsNone(fr["transfer_out"])
        self.assertIsNone(fr["reconcile"]["transfer_out"])
        self.assertEqual(fr["reconcile"]["status"], "match")

    def test_08e_fwd_aft_stations(self):
        """7.21: each crew member is marked FWD or AFT; Management sees it."""
        (leg,), product, price = self.trip("ONE_WAY", crew=CREW[:2], days=420)
        group = self.open_leg(leg)
        ids = [m["id"] for m in group["members"]]
        url = f"/flights/{leg['id']}/duty-group/stations"
        self.assertEqual(call("PUT", url, CREW[0], {"stations": {str(ids[0]): "fwd", str(ids[1]): "AFT"}})[0], 200)
        self.assertEqual(call("PUT", url, CREW[0], {"stations": {str(ids[0]): "MID"}})[0], 400)
        # Doors: one phone fills them in, another leaves them blank, nothing is lost.
        self.assertEqual(call("PUT", url, CREW[1], {"sections": {str(ids[0]): "r4c", str(ids[1]): "L1"}})[0], 200)
        self.assertEqual(call("PUT", url, CREW[0], {"sections": {str(ids[0]): "", str(ids[1]): None}, "stations": {str(ids[0]): ""}})[0], 200)
        self.assertEqual(call("PUT", url, CREW[0], {"sections": {str(ids[0]): "L9"}})[0], 400)
        self.assertEqual(call("PUT", url, "FIN001", {"stations": {str(ids[0]): "AFT"}})[0], 403)
        g = call("GET", f"/flights/{leg['id']}/duty-group", "MGT001")[1]
        self.assertEqual({m["id"]: (m["station"], m["cabin_section"]) for m in g["members"]}[ids[0]], ("FWD", "R4C"))
        summary = call("GET", f"/sales/flights/{leg['id']}/summary", "MGT001")
        if summary[0] == 200:
            self.assertIn("FWD", [c.get("station") for c in summary[1]["crew"]])
        # A correction of the list keeps the stations.
        status, amended = call("PUT", f"/flights/{leg['id']}/duty-group", CREW[0], {"member_ids": ids, "remarks": "check"})
        self.assertEqual(status, 200, amended)
        self.assertEqual({m["id"]: (m["station"], m["cabin_section"]) for m in amended["members"]}[ids[1]], ("AFT", "L1"))

    def test_08f_crew_per_sector_and_added_on_board(self):
        """7.21: Inventory assigns each sector its own crew; a name added to
        the duty group on board gets the sector; Inventory can take a crew
        member off a sector before they sell."""
        A, B, C, D = CREW
        (out, back), product, price = self.trip(crew=[A], days=430)
        url = f"/trips/{out['id']}/assign"
        # Return sector: B and D; outbound stays A.
        status, trip = call("POST", url, "INV001", {"legs": {str(back["id"]): [B, D]}})
        self.assertEqual(status, 200, trip)
        legs = {l["id"]: l["crew_account"] for l in trip["legs"]}
        self.assertEqual((legs[out["id"]], sorted(legs[back["id"]].split(","))), (A, sorted([B, D])))
        # D cannot travel: Inventory takes D off the return sector.
        self.assertEqual(call("POST", url, "INV001", {"legs": {str(back["id"]): [B]}})[0], 200)
        # 7.24: the trips list filters by day, destination and flight number.
        d = out["flight_date"]
        listed = call("GET", f"/trips?year={d[:4]}&month={int(d[5:7])}&day={int(d[8:])}&destination=DXB&page=1", "INV001")[1]["items"]
        self.assertIn(out["id"], [t["root_id"] for t in listed])
        self.assertEqual(call("GET", f"/trips?year={d[:4]}&month={int(d[5:7])}&day={int(d[8:])}&destination=ZZZ&page=1", "INV001")[1]["items"], [])
        self.assertIn(out["id"], [t["root_id"] for t in call("GET", f"/trips?flight_number={out['flight_number']}&page=1", "INV001")[1]["items"]])
        self.assertNotIn(back["id"], [f["id"] for f in call("GET", "/flights", D)[1]])
        # Outbound: A forms the group with C added on board -> C gets the sector.
        self.assertEqual(call("PUT", f"/flights/{out['id']}/pax-load", A, {"passengers": 150})[0], 200)
        status, g = call("POST", f"/flights/{out['id']}/duty-group", A, {"member_ids": [self.member[A], self.member[C]]})
        self.assertEqual(status, 200, g)
        self.assertIn(out["id"], [f["id"] for f in call("GET", "/flights", C)[1]])
        self.offline_sale(A, out, product)
        self.assertEqual(call("PUT", f"/flights/{out['id']}/finish", A)[0], 200)
        # C never used the sector, so it does not hold it open.
        self.assertEqual(call("GET", f"/flights/{out['id']}/trip-progress", "MGT001")[1]["legs"][0]["status"], "FLOWN")
        self.assertEqual(call("GET", f"/flights/{out['id']}/trip-progress", A)[1]["step"], "STOCK_FIRST")
        self.assertEqual(call("POST", f"/flights/{out['id']}/sector-stock", A,
                              {"lines": [{"product_id": product, "declared_remaining": 9}]})[0], 200)
        self.assertEqual(call("GET", f"/flights/{out['id']}/trip-progress", A)[1]["step"], "COMPLETE")
        self.assertEqual(call("GET", "/reconciliations/pending", A)[1], [])
        self.assertEqual(call("POST", f"/flights/{out['id']}/complete-trip", A)[0], 200)
        # The return crew sells straight away: no "Start second flight" for them.
        self.assertEqual(call("GET", f"/flights/{back['id']}/trip-progress", B)[1]["step"], "SELL_SECOND")
        self.assertEqual(call("PUT", f"/flights/{back['id']}/pax-load", B, {"passengers": 120})[0], 200)
        self.assertEqual(call("POST", f"/flights/{back['id']}/duty-group", B, {"member_ids": [self.member[B], self.member[D]]})[0], 200)
        self.offline_sale(B, back, product)
        # B sold, so B cannot be taken off any more.
        self.assertEqual(call("POST", url, "INV001", {"legs": {str(back["id"]): [D]}})[0], 400)
        self.assertEqual(call("PUT", f"/flights/{back['id']}/finish", B)[0], 200)
        pending = call("GET", "/reconciliations/pending", B)[1]
        self.assertEqual([p["flight_id"] for p in pending], [out["id"]])
        self.assertEqual(call("POST", "/reconciliations", A, {"flight_id": out["id"], "lines": []})[0], 400)
        status, r = call("POST", "/reconciliations", B, {"flight_id": out["id"], "lines": [{"product_id": product, "declared_remaining": 8}]})
        self.assertEqual((status, r["status"]), (200, "PENDING"), r)
        status, done = call("POST", f"/flights/{back['id']}/complete-trip", B)
        self.assertEqual((status, done["step"]), (200, "DONE"), done)
        self.assertEqual(call("GET", f"/flights/{out['id']}/trip-progress", "MGT001")[1]["completed"], True)

    def test_08g_time_bands_and_segments(self):
        """7.22: Morning / Day / Night by departure time, the same flight number
        twice a day kept apart, passenger segments by currency, monthly trend."""
        (m,), product, price = self.trip("ONE_WAY", crew=CREW[:1], days=440)
        (n,), _, _ = self.trip("ONE_WAY", crew=CREW[:1], days=440)
        connection = get_connection()
        connection.execute("UPDATE flights SET flight_number=? WHERE id=?", (m["flight_number"], n["id"]))
        connection.commit()
        connection.close()
        self.assertEqual(call("PUT", f"/flights/{m['id']}/departure-time", "INV001", {"departure_time": "7:30"})[1]["departure_time"], "07:30")
        self.assertEqual(call("PUT", f"/flights/{n['id']}/departure-time", "INV001", {"departure_time": "19:10"})[0], 200)
        self.assertEqual(call("PUT", f"/flights/{n['id']}/departure-time", "INV001", {"departure_time": "25:00"})[0], 400)
        self.assertEqual(call("PUT", f"/flights/{n['id']}/departure-time", CREW[0], {"departure_time": "10:00"})[0], 403)
        for leg in (m, n):
            self.open_leg(leg)
        self.offline_sale(CREW[0], m, product)
        r = self.offline_sale(CREW[0], n, product, qty=2)
        connection = get_connection()
        connection.execute("UPDATE sales SET transaction_currency='AED' WHERE flight_id=?", (n["id"],))
        connection.commit()
        connection.close()
        day = m["flight_date"]
        status, out = call("GET", f"/time-bands?date_from={day}&date_to={day}", "MGT001")
        self.assertEqual(status, 200, out)
        bands = {b["key"]: b for b in out["bands"]}
        rpp = call("GET", "/sales-targets", "MGT001")[1]["default"]["target_rpp"]
        self.assertEqual((bands["MORNING"]["flights"], bands["MORNING"]["passengers"]), (1, 150))
        self.assertAlmostEqual(bands["MORNING"]["actual"], price)
        self.assertAlmostEqual(bands["MORNING"]["target"], 150 * rpp)
        self.assertAlmostEqual(bands["NIGHT"]["variation"], 2 * price - 150 * rpp)
        self.assertEqual(bands["DAY"]["flights"], 0)
        rows = [f for f in out["flights"] if f["flight_number"] == m["flight_number"]]
        self.assertEqual(sorted(f["time"] for f in rows), ["07:30", "19:10"])
        segs = {x["key"]: x for x in out["segments"]}
        self.assertAlmostEqual(segs["GULF"]["revenue"], 2 * price)
        self.assertAlmostEqual(segs["DOMESTIC"]["revenue"], price)
        self.assertAlmostEqual(segs["GULF"]["share"], round(200 / 3, 1))
        month = [t for t in out["trend"] if t["month"] == day[:7]][0]
        self.assertEqual(month["bands"]["NIGHT"]["flights"], 1)
        # One flight number only.
        one = call("GET", f"/time-bands?date_from={day}&date_to={day}&flight_number={m['flight_number']}", "MGT001")[1]
        self.assertEqual(sum(b["flights"] for b in one["bands"]), 2)
        # The comparison carries the same block.
        cmp = call("GET", f"/compare?a_from={day}&a_to={day}&b_from={day}&b_to={day}", "MGT001")[1]
        self.assertEqual({b["key"]: b["flights"] for b in cmp["a"]["time_bands"]["bands"]}["NIGHT"], 1)
        # Names are placeholders: the administrator renames them.
        conf = call("GET", "/time-bands/settings", "MGT001")[1]
        conf["segments"][4]["label"] = "Middle East"
        conf["bands"][0]["start"] = "04:30"
        self.assertEqual(call("PUT", "/time-bands/settings", "MGT001", conf)[0], 403)
        status, saved = call("PUT", "/time-bands/settings", "ADMIN001", conf)
        self.assertEqual(status, 200, saved)
        self.assertEqual(saved["segments"][4]["label"], "Middle East")
        self.assertEqual(saved["bands"][-1]["range"], "18:00\u201304:29")
        bad = json.loads(json.dumps(conf))
        bad["segments"][0]["currencies"] = ["NPR", "AED"]
        self.assertEqual(call("PUT", "/time-bands/settings", "ADMIN001", bad)[0], 400)
        self.assertEqual(call("GET", "/time-bands", "FIN001")[0], 200)
        self.assertEqual(call("GET", "/time-bands", CREW[0])[0], 403)

    def test_08h_edit_stock_on_hand(self):
        """7.22: Inventory and the administrator set the stock to the counted figure, with remarks."""
        items = call("GET", "/main-inventory", "INV001")[1]
        item = items[0]
        pid, before = item["product_id"], item["quantity"]
        body = {"product_id": pid, "quantity": before + 7, "remarks": "Physical count"}
        self.assertEqual(call("PUT", "/main-inventory/stock", "INV001", {**body, "remarks": "  "})[0], 400)
        self.assertEqual(call("PUT", "/main-inventory/stock", CREW[0], body)[0], 403)
        self.assertEqual(call("PUT", "/main-inventory/stock", "FIN001", body)[0], 403)
        status, out = call("PUT", "/main-inventory/stock", "INV001", body)
        self.assertEqual((status, out["balance"], out["change"]), (200, before + 7, 7), out)
        status, out = call("PUT", "/main-inventory/stock", "ADMIN001", {"product_id": pid, "quantity": before, "reorder_level": 33, "remarks": "Recount"})
        self.assertEqual((status, out["balance"], out["reorder_level"]), (200, before, 33), out)
        self.assertEqual(call("PUT", "/main-inventory/stock", "ADMIN001", {"product_id": pid, "quantity": before, "reorder_level": 33, "remarks": "x"})[0], 400)
        moves = call("GET", f"/main-inventory/movements?product_id={pid}&page=1", "INV001")[1]
        rows = moves["items"] if isinstance(moves, dict) else moves
        self.assertTrue(any(m.get("reason") == "STOCK_EDIT" and m.get("change_qty") == 7 for m in rows), rows[:3])

    def test_08i_revenue_planning(self):
        """7.23: budget against targets, product strategy, performance review."""
        year = date.today().year + 3
        (leg,), product, price = self.trip("ONE_WAY", crew=CREW[:1], days=365 * 3)
        self.open_leg(leg)
        self.offline_sale(CREW[0], leg, product, qty=3)
        month = leg["flight_date"][:7]
        body = {"revenue": 1000000, "rpp": 300, "passengers": 4000, "cost_cogs": 300000, "cost_commission": 100000,
                "cost_other": 20000, "other_actual": 5000, "notes": "Peak month"}
        self.assertEqual(call("PUT", f"/planning/budget/{month}", "FIN001", body)[0], 403)
        self.assertEqual(call("PUT", f"/planning/budget/{month}", "INV001", body)[0], 403)
        status, out = call("PUT", f"/planning/budget/{month}", "MGT001", body)
        self.assertEqual(status, 200, out)
        row = [m for m in out["months"] if m["month"] == month][0]
        self.assertEqual((row["budget"]["revenue"], row["budget"]["rpp"], row["budget"]["cost_total"]), (1000000, 300, 420000))
        # The budget is the sales target: the dashboard sees the same figure.
        targets = {t["month"]: t for t in call("GET", "/sales-targets", "MGT001")[1]["months"]}
        self.assertEqual((targets[month]["target_rpp"], targets[month]["target_revenue"]), (300, 1000000))
        self.assertEqual(out["total"]["budget"]["revenue"], 1000000)
        self.assertEqual(call("GET", f"/planning/budget?year={year}", "FIN001")[0], 200)
        # 7.24: forecast of every budget line. A future year: the plan is the budget; no run rate yet.
        fc = {l["key"]: l for l in call("GET", f"/planning/budget?year={year}", "MGT001")[1]["forecast"]["lines"]}
        self.assertEqual((fc["revenue"]["budget_plan"], fc["cost_total"]["budget_plan"], fc["contribution"]["budget_plan"]),
                         (1000000, 420000, 580000))
        self.assertEqual((fc["rpp"]["budget_plan"], fc["revenue"]["run_rate"]), (250, None))
        # Run rate from closed months (synthetic rows).
        from routers.planning import _forecast
        def mk(m, status, rev, pax, cost):
            line = {"revenue": rev, "passengers": pax, "cost_cogs": cost, "cost_commission": 0, "cost_other": 0, "cost_total": cost}
            return {"month": f"2030-{m:02d}", "label": str(m), "status": status, "budget": dict(line, revenue=100, passengers=10, cost_cogs=40, cost_total=40),
                    "actual": line if status != "future" else None}
        f = _forecast([mk(1, "closed", 120, 10, 50), mk(2, "closed", 80, 10, 30), mk(3, "current", 20, 2, 5)] + [mk(m, "future", 0, 0, 0) for m in range(4, 13)])
        by = {l["key"]: l for l in f["lines"]}
        self.assertEqual(by["revenue"]["budget_plan"], 120 + 80 + 100 + 9 * 100)   # current month: the budget is larger
        self.assertEqual(by["revenue"]["run_rate"], 120 + 80 + 100 * 10)           # average 100 a month
        self.assertEqual(by["cost_total"]["run_rate"], 50 + 30 + 40 * 10)
        self.assertEqual(by["contribution"]["run_rate"], 1200 - 480)
        self.assertEqual(call("GET", f"/planning/budget?year={year}", "INV001")[0], 403)
        self.assertEqual(call("PUT", "/planning/budget/2026-13", "MGT001", body)[0], 400)
        # Products: the one sold is there with its revenue, share and an action list.
        status, prod = call("GET", f"/planning/products?date_from={leg['flight_date']}&date_to={leg['flight_date']}", "INV001")
        self.assertEqual(status, 200, prod)
        p = [x for x in prod["products"] if x["product_id"] == product][0]
        self.assertEqual((p["units"], p["loaded"]), (3, 10))
        self.assertAlmostEqual(p["revenue"], 3 * price)
        self.assertEqual(p["share"], 100.0)
        self.assertEqual(p["sell_through"], 30.0)
        self.assertIsInstance(p["actions"], list)
        self.assertEqual(call("GET", "/planning/products", CREW[0])[0], 403)
        # Review of that month, and notes.
        status, rev = call("GET", f"/planning/review?year={year}&month={int(month[5:])}", "MGT001")
        self.assertEqual(status, 200, rev)
        self.assertTrue(rev["findings"])
        self.assertAlmostEqual(rev["revenue"], 3 * price)
        self.assertEqual(call("PUT", f"/planning/review/{month}", "MGT001", {"summary": "Short", "actions": "Promote snacks"})[1]["actions"], "Promote snacks")
        self.assertEqual(call("GET", f"/planning/review?year={year}&month={int(month[5:])}", "FIN001")[1]["notes"]["summary"], "Short")
        self.assertEqual(call("PUT", f"/planning/review/{month}", "FIN001", {"summary": "x"})[0], 403)
        status, xl = call("GET", f"/planning/budget.xlsx?year={year}", "MGT001")
        self.assertEqual(status, 200)
        # Draft next year from this year's actual + 10%.
        status, filled = call("POST", f"/planning/budget/{year + 1}/fill", "MGT001", {"growth_pct": 10, "rpp_growth_pct": 5})
        self.assertEqual(status, 200, filled)
        self.assertIn(f"{year + 1}{month[4:]}", filled["filled"])
        nxt = [m for m in filled["months"] if m["month"] == f"{year + 1}{month[4:]}"][0]
        self.assertAlmostEqual(nxt["budget"]["revenue"], round(3 * price * 1.1, 2))

    def test_08j_two_carts(self):
        """7.24: Cart 1 and Cart 2 loaded separately, sold from separately and
        returned separately; the trip is the two added up."""
        A, B = CREW[0], CREW[1]
        (leg,), product, price = self.trip("ONE_WAY", loaded=0, crew=[A, B], days=450)
        load = lambda cart, q: call("POST", "/inventory/load", "INV001", {"flight_id": leg["id"], "cart": cart,  # noqa: E731
                                                                          "lines": [{"product_id": product, "loaded_quantity": q}]})
        self.assertEqual(load(1, 10)[0], 200)
        status, rows = load(2, 6)
        self.assertEqual(status, 200, rows)
        row = [r for r in rows if r["product_id"] == product][0]
        self.assertEqual((row["loaded_quantity"], row["carts"]["1"]["loaded"], row["carts"]["2"]["loaded"]), (16, 10, 6))
        self.assertEqual(call("POST", "/inventory/load", "INV001", {"flight_id": leg["id"], "lines": [{"product_id": product, "loaded_quantity": 3}]})[0], 400)
        self.open_leg(leg)
        self.offline_sale(A, leg, product, qty=2, cart=1)
        self.offline_sale(B, leg, product, qty=1, cart=2)
        self.offline_sale(B, leg, product, qty=1)          # an older app: counts against Cart 1
        carts = [r for r in call("GET", f"/inventory/{leg['id']}", A)[1] if r["product_id"] == product][0]["carts"]
        self.assertEqual((carts["1"]["remaining"], carts["2"]["remaining"]), (7, 5))
        self.assertEqual(load(2, 0)[0], 400)                # 1 already sold from Cart 2
        for who in (A, B):
            self.assertEqual(call("PUT", f"/flights/{leg['id']}/finish", who)[0], 200)
        pend = [p for p in call("GET", "/reconciliations/pending", A)[1] if p["flight_id"] == leg["id"]][0]
        self.assertEqual((pend["carts"], pend["waiting_for"]), ([1, 2], ["Cart 1", "Cart 2"]))
        self.assertEqual(call("POST", "/reconciliations", A, {"flight_id": leg["id"], "lines": []})[0], 400)
        status, r = call("POST", "/reconciliations", A, {"flight_id": leg["id"], "cart": 1, "lines": [{"product_id": product, "declared_remaining": 7}]})
        self.assertEqual((status, r["status"], r["waiting_for"]), (200, "WAITING", ["Cart 2"]), r)
        # B counted Cart 1 differently on another phone: A's stands, B's is a difference.
        status, r = call("POST", "/reconciliations", B, {"flight_id": leg["id"], "cart": 1, "lines": [{"product_id": product, "declared_remaining": 6}]})
        self.assertEqual((status, r.get("conflict")), (200, True), r)
        status, r = call("POST", "/reconciliations", B, {"flight_id": leg["id"], "cart": 2, "lines": [{"product_id": product, "declared_remaining": 4}]})
        self.assertEqual((status, r["status"]), (200, "PENDING"), r)
        item = [i for i in r["items"] if i["product_id"] == product][0]
        self.assertEqual((item["expected_remaining"], item["declared_remaining"], item["by_device"]), (12, 11, {"CART1": 7, "CART2": 4}))
        self.assertEqual((r["cart_status"]["1"]["by"], r["cart_status"]["2"]["by"]), (A, B))
        self.assertEqual(call("POST", "/reconciliations", A, {"flight_id": leg["id"], "cart": 3, "lines": []})[0], 422)

    def test_08k_admin_corrects_and_removes(self):
        """7.24: the administrator edits a flight, removes a sale, a report and a
        whole trip, always with remarks, and it is all in the audit log."""
        (out, back), product, price = self.trip(crew=CREW[:1], days=460)
        self.open_leg(out)
        sale = self.offline_sale(CREW[0], out, product, qty=2)
        body = {"flight_number": "h9999", "departure_time": "6:15", "passengers": 99, "remarks": "Wrong schedule"}
        self.assertEqual(call("PUT", f"/admin/flights/{out['id']}", "MGT001", body)[0], 403)
        self.assertEqual(call("PUT", f"/admin/flights/{out['id']}", "ADMIN001", {**body, "remarks": " "})[0], 400)
        status, r = call("PUT", f"/admin/flights/{out['id']}", "ADMIN001", body)
        self.assertEqual((status, r["changed"]), (200, {"flight_number": "H9999", "departure_time": "06:15", "passengers": 99}), r)
        inv = lambda: [i for i in call("GET", f"/inventory/{out['id']}", "INV001")[1] if i["product_id"] == product][0]  # noqa: E731
        self.assertEqual(inv()["sold_quantity"], 2)
        status, r = call("POST", f"/admin/sales/{sale['order_ref']}/delete", "ADMIN001", {"remarks": "Test sale"})
        self.assertEqual(status, 200, r)
        self.assertEqual(inv()["sold_quantity"], 0)
        self.assertEqual(call("POST", f"/admin/sales/{sale['order_ref']}/delete", "ADMIN001", {"remarks": "again"})[0], 404)
        t = REPORT_TYPES[0]
        status, rep = call("POST", "/flight-reports", CREW[0], {"flight_id": out["id"], "report_type": t, "payload": {}, "submit": False})
        self.assertEqual(status, 200, rep)
        self.assertEqual(call("POST", f"/admin/flight-reports/{rep['id']}/delete", "INV001", {"remarks": "dup"})[0], 403)
        self.assertEqual(call("POST", f"/admin/flight-reports/{rep['id']}/delete", "ADMIN001", {"remarks": "Duplicate form"})[0], 200)
        stock_before = [p for p in call("GET", "/main-inventory", "INV001")[1] if p["product_id"] == product][0]["quantity"]
        status, r = call("POST", f"/admin/flights/{back['id']}/delete", "ADMIN001", {"remarks": "Cancelled flight"})
        self.assertEqual((status, r["removed"]["flights"], r["restored_units"]), (200, 2, 10), r)
        stock_after = [p for p in call("GET", "/main-inventory", "INV001")[1] if p["product_id"] == product][0]["quantity"]
        self.assertEqual(stock_after - stock_before, 10)
        logs = call("GET", "/logs?page=1&page_size=50", "MGT001")[1]
        text = json.dumps(logs)
        for phrase in ("Wrong schedule", "Test sale", "Duplicate form", "Cancelled flight"):
            self.assertIn(phrase, text)

    def test_08m_rate_limits(self):
        """7.24: sign-in and API requests are rate limited per address / per token."""
        import ratelimit
        saved = (ratelimit.AUTH_PER_MINUTE, ratelimit.API_PER_MINUTE, ratelimit.ANON_PER_MINUTE)
        a, b = login(CREW[0]), login("INV001")
        try:
            ratelimit.reset()
            ratelimit.AUTH_PER_MINUTE, ratelimit.API_PER_MINUTE, ratelimit.ANON_PER_MINUTE = 3, 5, 4
            for _ in range(3):
                self.assertEqual(raw("POST", "/login", body={"employee_id": "NOBODY9", "password": "x"})[0], 401)
            status, out = raw("POST", "/login", body={"employee_id": "NOBODY9", "password": "x"})
            self.assertEqual(status, 429, out)
            self.assertIn("sign-in", out["detail"])
            self.assertEqual(raw("GET", "/health")[0], 200)            # never limited
            for _ in range(5):
                self.assertEqual(raw("GET", "/me", a)[0], 200)
            self.assertEqual(raw("GET", "/me", a)[0], 429)
            self.assertEqual(raw("GET", "/me", b)[0], 200)             # another session is not affected
            # The window slides: a minute later the same key is allowed again.
            self.assertEqual(ratelimit.check("k", 1, now=1000.0), 0)
            self.assertGreater(ratelimit.check("k", 1, now=1030.0), 0)
            self.assertEqual(ratelimit.check("k", 1, now=1061.0), 0)
        finally:
            ratelimit.AUTH_PER_MINUTE, ratelimit.API_PER_MINUTE, ratelimit.ANON_PER_MINUTE = saved
            ratelimit.reset()

    def test_08n_route_targets_and_ceo_view(self):
        """7.24: targets per route / time band; the crew see theirs; the CEO view."""
        (out, back), product, price = self.trip(crew=[CREW[0]], days=520)
        self.open_leg(out)
        self.offline_sale(CREW[0], out, product, qty=2)
        body = {"route": "ktm-dxb", "band": "*", "month": "*", "target_rpp": 500}
        self.assertEqual(call("PUT", "/planning/targets", "INV001", body)[0], 403)
        self.assertEqual(call("PUT", "/planning/targets", "MGT001", {**body, "route": "KTMDXB"})[0], 400)
        self.assertEqual(call("PUT", "/planning/targets", "MGT001", {"route": "*", "target_rpp": None})[0], 400)
        status, listed = call("PUT", "/planning/targets", "MGT001", body)
        self.assertEqual(status, 200, listed)
        self.assertIn("KTM-DXB", [t["route"] for t in listed["targets"]])
        status, t = call("GET", f"/flights/{out['id']}/target", CREW[0])
        self.assertEqual(status, 200, t)
        pax = t["passengers"]
        self.assertEqual((t["target_rpp"], t["target"], t["actual"]), (500, pax * 500, 2 * price))
        self.assertIn("KTM-DXB", t["source"])
        # A more specific row (this month) wins; a revenue target per flight wins over RPP.
        month = out["flight_date"][:7]
        call("PUT", "/planning/targets", "MGT001", {"route": "KTM-DXB", "month": month, "target_revenue": 90000})
        t = call("GET", f"/flights/{out['id']}/target", CREW[0])[1]
        self.assertEqual(t["target"], 90000)
        self.assertEqual(t["to_go"], round(90000 - 2 * price, 2))
        # The return sector (DXB-KTM) still uses the month's RPP target.
        self.assertNotIn("KTM-DXB", call("GET", f"/flights/{back['id']}/target", CREW[0])[1]["source"])
        # Time-band analysis uses the same target.
        import time_bands
        connection = get_connection()
        try:
            st = time_bands.stats(connection, out["flight_date"], out["flight_date"], flight_number=out["flight_number"])
        finally:
            connection.close()
        self.assertEqual(sum(r["target"] for r in st["flights"] if r["sector"] == "KTM-DXB"), 90000)
        for row in listed["targets"]:
            self.assertEqual(call("DELETE", f"/planning/targets/{row['id']}", "MGT001")[0], 200)
        # CEO view.
        self.assertEqual(call("GET", "/executive/summary", "INV001")[0], 403)
        status, ceo = call("GET", "/executive/summary", "MGT001")
        self.assertEqual(status, 200, ceo)
        self.assertEqual(set(ceo["today"]) >= {"revenue", "passengers", "flights", "rpp"}, True)
        self.assertEqual(len(ceo["last_14_days"]), 14)
        self.assertLessEqual(len(ceo["problems"]), 3)
        self.assertGreaterEqual(ceo["problem_count"], len(ceo["problems"]))
        for p in ceo["problems"]:
            self.assertIn(p["page"], ("cash", "warehouse", "planning", "inventory"))
        self.assertIn("forecast", ceo["year"])

    def test_08o_batches_and_load_plans(self):
        """7.24: batches with expiry dates, first expiry first out, expiry alerts; load plans; suggestions."""
        from datetime import date as _d, timedelta as _td
        (out,), _, _ = self.trip("ONE_WAY", loaded=0, crew=[CREW[0]], days=530)
        products = call("GET", "/main-inventory", "INV001")[1]
        pid = min(products, key=lambda p: p["quantity"])["product_id"]
        self.assertEqual(call("PUT", "/main-inventory/stock", "INV001", {"product_id": pid, "quantity": 3, "remarks": "count"})[0], 200)
        soon, later = (_d.today() + _td(days=20)).isoformat(), (_d.today() + _td(days=200)).isoformat()
        rec = lambda q, b, e: call("POST", "/main-inventory/receive", "INV001",  # noqa: E731
                                   {"product_id": pid, "quantity": q, "remarks": "delivery", "batch_no": b, "expiry_date": e})
        self.assertEqual(rec(10, "B-LATE", later)[0], 200)
        self.assertEqual(rec(10, "B-SOON", soon)[0], 200)
        self.assertEqual(rec(1, "X", "2026-13-40")[0], 400)
        item = [p for p in call("GET", "/main-inventory", "INV001")[1] if p["product_id"] == pid][0]
        self.assertEqual([b["batch_no"] for b in item["batches"]], ["B-SOON", "B-LATE"])     # first expiry first
        self.assertEqual((item["quantity"], item["untracked_qty"], item["next_expiry"]), (23, 3, soon))
        # Loading 8: the 3 without a batch go first, then 5 from the batch that expires first.
        load = lambda q: call("POST", "/inventory/load", "INV001", {"flight_id": out["id"], "cart": 1,  # noqa: E731
                                                                    "lines": [{"product_id": pid, "loaded_quantity": q}]})
        self.assertEqual(load(8)[0], 200)
        item = [p for p in call("GET", "/main-inventory", "INV001")[1] if p["product_id"] == pid][0]
        self.assertEqual({b["batch_no"]: b["remaining_qty"] for b in item["batches"]}, {"B-SOON": 5, "B-LATE": 10})
        self.assertEqual(load(5)[0], 200)                                   # 3 back, into the batch they came from
        item = [p for p in call("GET", "/main-inventory", "INV001")[1] if p["product_id"] == pid][0]
        self.assertEqual({b["batch_no"]: b["remaining_qty"] for b in item["batches"]}, {"B-SOON": 8, "B-LATE": 10})
        dash = call("GET", "/warehouse/dashboard", "INV001")[1]
        soon_rows = [b for b in dash["expiring"] if b["product_id"] == pid]
        self.assertEqual([(b["batch_no"], b["status"]) for b in soon_rows], [("B-SOON", "EXPIRING")])
        import batches
        connection = get_connection()
        try:
            first = batches.notify_expiring(connection)
            again = batches.notify_expiring(connection)
            connection.commit()
        finally:
            connection.close()
        self.assertGreaterEqual(first, 1)
        self.assertEqual(again, 0)                                          # once per batch
        notes = call("GET", "/notifications", "INV001")[1]["items"]
        self.assertTrue(any(n["kind"] == "EXPIRY" and "B-SOON" in n["body"] for n in notes))
        # Load plans by route and aircraft, per cart.
        self.assertEqual(call("PUT", "/load-plans", "INV001", {"name": "x", "route": "KTMDXB", "lines": [{"product_id": pid, "quantity": 1}]})[0], 400)
        self.assertEqual(call("PUT", "/load-plans", "INV001", {"name": "x", "lines": []})[0], 400)
        status, plan = call("PUT", "/load-plans", "INV001", {
            "name": "KTM-DXB standard", "route": "KTM-DXB", "aircraft_type": "*",
            "lines": [{"product_id": pid, "cart": 1, "quantity": 6}, {"product_id": pid, "cart": 2, "quantity": 4}]})
        self.assertEqual(status, 200, plan)
        self.assertEqual(plan["units"], {"1": 6, "2": 4})
        call("PUT", "/load-plans", "INV001", {"name": "Any route", "lines": [{"product_id": pid, "cart": 1, "quantity": 2}]})
        status, sp = call("GET", f"/stock-plan/{out['id']}", "INV001")
        self.assertEqual(status, 200, sp)
        self.assertEqual([p["name"] for p in sp["load_plans"]][:1], ["KTM-DXB standard"])   # the route's own plan first
        self.assertIn("basis", sp)
        self.assertIn("per_100_pax", sp["lines"][0])
        self.assertEqual(call("GET", f"/stock-plan/{out['id']}", CREW[0])[0], 403)
        for p in call("GET", "/load-plans", "INV001")[1]:
            self.assertEqual(call("DELETE", f"/load-plans/{p['id']}", "INV001")[0], 200)

    def test_08p_suppliers_orders(self):
        """7.24: suppliers with prices; reorder suggestions; PO PDF/e-mail; damaged + invoice; price history; notices."""
        import mailer
        import suppliers as sup_book
        products = call("GET", "/main-inventory", "INV001")[1]
        prod = sorted(products, key=lambda p: p["product_id"])[-1]
        pid = prod["product_id"]
        body = {"name": "Kathmandu Beverages", "contact_person": "Ram", "email": "orders@example.com", "phone": "01-555"}
        self.assertEqual(call("POST", "/suppliers", CREW[0], body)[0], 403)
        self.assertEqual(call("POST", "/suppliers", "INV001", {**body, "email": "not-an-email"})[0], 400)
        status, sup = call("POST", "/suppliers", "INV001", body)
        self.assertEqual(status, 200, sup)
        self.assertEqual(call("POST", "/suppliers", "INV001", body)[0], 400)            # same name
        status, sup = call("PUT", f"/suppliers/{sup['id']}/products", "INV001",
                           {"products": [{"product_id": pid, "price": 50, "lead_time_days": 5, "preferred": True}]})
        self.assertEqual((status, sup["products"][0]["price"]), (200, 50), sup)
        # Below the reorder level: suggested, with the preferred supplier and its price.
        self.assertEqual(call("PUT", "/main-inventory/stock", "INV001",
                              {"product_id": pid, "quantity": 0, "reorder_level": 10, "remarks": "count"})[0], 200)
        sug = [x for x in call("GET", "/orders/reorder-suggestions", "INV001")[1] if x["product_id"] == pid][0]
        self.assertEqual((sug["supplier_id"], sug["unit_cost"]), (sup["id"], 50))
        self.assertGreaterEqual(sug["suggested"], 20)
        # Order from the supplier; the administrator approves; the requester is told.
        status, order = call("POST", "/orders", "INV001", {"supplier_id": sup["id"],
                             "items": [{"product_id": pid, "quantity": 20, "unit_cost": 52}]})
        self.assertEqual((status, order["supplier_name"]), (200, "Kathmandu Beverages"), order)
        self.assertEqual(call("POST", "/orders", "INV001", {"supplier_id": 99999, "items": [{"product_id": pid, "quantity": 1}]})[0], 400)
        self.assertEqual(call("GET", "/orders/reorder-suggestions", "INV001")[1].__class__, list)
        self.assertFalse([x for x in call("GET", "/orders/reorder-suggestions", "INV001")[1]
                          if x["product_id"] == pid and x["suggested"] >= sug["suggested"]])   # now on order
        status, order = call("PUT", f"/orders/{order['id']}/review", "ADMIN001", {"approve": True, "review_remarks": "ok"})
        self.assertEqual((status, order["status"]), (200, "APPROVED"), order)
        smtp_on = order["email_job"] is not None          # another test module may have set SMTP up
        if smtp_on:
            self.assertEqual(order["emailed_to"], "orders@example.com")
            connection = get_connection()
            connection.execute("UPDATE notification_jobs SET status='CANCELLED' WHERE id=?", (order["email_job"],))
            connection.commit()
            connection.close()
        notes = call("GET", "/notifications", "INV001")[1]["items"]
        self.assertTrue(any(n["kind"] == "ORDER_UPDATE" and order["order_no"] in n["title"] for n in notes))
        status, pdf = call("GET", f"/orders/{order['id']}/pdf", "INV001")
        self.assertEqual(status, 200)
        self.assertTrue(pdf.startswith("%PDF"))
        if not smtp_on:
            self.assertEqual(call("POST", f"/orders/{order['id']}/email", "INV001")[0], 400)      # SMTP is off
        # With e-mail set up, the PO goes out with its PDF attached.
        saved = mailer.load_smtp
        mailer.load_smtp = lambda c: {"enabled": True, "host": "smtp.example.com", "sender_email": "obs@example.com"}
        connection = get_connection()
        try:
            full = connection.execute("SELECT * FROM suppliers WHERE id=?", (sup["id"],)).fetchone()
            from routers.warehouse import _order
            job = sup_book.email_po(connection, _order(connection, order["id"]), dict(full), "TEST")
            connection.commit()
            row = dict(connection.execute("SELECT * FROM notification_jobs WHERE id=?", (job,)).fetchone())
            message = mailer.build_message(row, {"sender_email": "obs@example.com"})
            sup_book.attach(connection, message, job)
        finally:
            mailer.load_smtp = saved
            connection.execute("UPDATE notification_jobs SET status='CANCELLED' WHERE id=?", (job,))
            connection.commit()
            connection.close()
        self.assertEqual(row["recipient_email"], "orders@example.com")
        files = [p.get_filename() for p in message.iter_attachments()]
        self.assertEqual(files, [f"PO-{order['order_no'].replace('/', '-')}.pdf"])
        # Goods received: 15 good + 5 damaged, invoice number; only the good ones go into stock.
        recv = lambda good, bad: call("PUT", f"/orders/{order['id']}/receive", "INV001", {  # noqa: E731
            "received_date": date.today().isoformat(), "received_location": "SGG", "invoice_no": "INV-778",
            "items": [{"product_id": pid, "received_quantity": good, "damaged_quantity": bad}]})
        self.assertEqual(recv(18, 5)[0], 400)
        status, order = recv(15, 5)
        self.assertEqual((status, order["status"], order["total_damaged"], order["invoice_no"]), (200, "RECEIVED", 5, "INV-778"), order)
        stock = [p for p in call("GET", "/main-inventory", "INV001")[1] if p["product_id"] == pid][0]["quantity"]
        self.assertEqual(stock, 15)
        perf = [s for s in call("GET", "/suppliers", "INV001")[1] if s["id"] == sup["id"]][0]["performance"]
        self.assertEqual((perf["orders"], perf["damaged_units"], perf["fill_rate_pct"]), (1, 5, 75.0))
        # Price history: price list 50, PO 52, then a new price list 55.
        call("PUT", f"/suppliers/{sup['id']}/products", "INV001", {"products": [{"product_id": pid, "price": 55}]})
        hist = call("GET", f"/products/{pid}/cost-history", "INV001")[1]
        self.assertEqual([h["price"] for h in hist["history"]], [50, 52, 55])
        self.assertEqual(hist["change_pct"], 10.0)

    def test_08q_seal_check_photos_overdue_monthly_report(self):
        """7.24: seals checked on return, photos, overdue returns, the monthly management report."""
        import os
        import uuid as _uuid
        import mailer
        import monthly_report
        import return_extras
        A = CREW[0]
        (leg,), product, price = self.trip("ONE_WAY", loaded=10, crew=[A], days=540)
        self.assertEqual(call("PUT", f"/seals/{leg['id']}/warehouse", "INV001", {"seals": ["5001", None, "6001"]})[0], 200)
        self.assertEqual(call("PUT", f"/seals/{leg['id']}/crew", A, {"seals": {"3": "777"}})[0], 200)
        self.open_leg(leg)
        self.assertEqual(call("PUT", f"/flights/{leg['id']}/finish", A)[0], 200)
        status, r = call("POST", "/reconciliations", A, {"flight_id": leg["id"], "lines": [{"product_id": product, "declared_remaining": 10}]})
        self.assertEqual(status, 200, r)
        rec = [x for x in call("GET", "/reconciliations", "INV001")[1] if x["flight_id"] == leg["id"]][0]
        self.assertEqual([(i["place"], i["status"]) for i in rec["seal_issues"]], [("FWD", "NOT_RESEALED")])
        # Inventory finds a different pouch seal: flagged, and approval needs remarks.
        status, chk = call("PUT", f"/seals/{leg['id']}/check", "INV001", {"seals": {"3": "778"}})
        self.assertEqual(status, 200, chk)
        self.assertIn("CHANGED", [i["status"] for i in chk["issues"]])
        self.assertEqual(call("PUT", f"/seals/{leg['id']}/check", A, {"seals": {"3": "777"}})[0], 403)
        status, out = call("PUT", f"/reconciliations/{rec['id']}/review", "INV001", {"approve": True})
        self.assertEqual(status, 400, out)
        self.assertIn("seal", out["detail"])
        # Photos: the crew of the trip adds one; text is refused; someone not on the trip cannot see it.
        def upload(who, data, name="p.png"):
            boundary = _uuid.uuid4().hex
            body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"caption\"\r\n\r\nBroken pouch seal\r\n"
                    f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\n"
                    f"Content-Type: image/png\r\n\r\n").encode() + data + f"\r\n--{boundary}--\r\n".encode()
            req = urllib.request.Request(f"{BASE}/returns/{leg['id']}/photos", data=body, method="POST", headers={
                "Authorization": f"Bearer {login(who)}", "Content-Type": f"multipart/form-data; boundary={boundary}"})
            try:
                with urllib.request.urlopen(req) as resp:
                    return resp.status, json.loads(resp.read())
            except urllib.error.HTTPError as exc:
                return exc.code, json.loads(exc.read())
        png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 64
        self.assertEqual(upload(A, b"not an image")[0], 400)
        status, photos = upload(A, png)
        self.assertEqual((status, photos[0]["caption"]), (200, "Broken pouch seal"), photos)
        self.assertEqual(upload("FIN001", png)[0], 403)
        status, raw_png = call("GET", f"/return-photos/{photos[0]['id']}", "INV001")
        self.assertEqual(status, 200)
        self.assertEqual(call("GET", f"/return-photos/{photos[0]['id']}", "FIN001")[0], 403)
        rec = [x for x in call("GET", "/reconciliations", "INV001")[1] if x["flight_id"] == leg["id"]][0]
        self.assertEqual(len(rec["photos"]), 1)
        # Waiting more than 48 hours: flagged, one notice per inventory user.
        connection = get_connection()
        try:
            connection.execute("UPDATE reconciliations SET submitted_at=? WHERE id=?",
                               ((datetime.now(timezone.utc) - timedelta(hours=60)).isoformat(), rec["id"]))
            connection.commit()
            first = return_extras.notify_overdue(connection)
            again = return_extras.notify_overdue(connection)
            connection.commit()
        finally:
            connection.close()
        self.assertGreaterEqual(first, 1)
        self.assertEqual(again, 0)
        rec = [x for x in call("GET", "/reconciliations", "INV001")[1] if x["flight_id"] == leg["id"]][0]
        self.assertTrue(rec["overdue"])
        self.assertEqual(call("PUT", f"/reconciliations/{rec['id']}/review", "INV001",
                              {"approve": True, "review_remarks": "Pouch reseal by OBS team, checked"})[0], 200)
        # Monthly management report.
        month = date.today().isoformat()[:7]
        status, pdf = call("GET", f"/executive/monthly-report.pdf?month={month}", "MGT001")
        self.assertEqual(status, 200)
        self.assertTrue(pdf.startswith("%PDF"))
        self.assertEqual(call("GET", "/executive/monthly-report.pdf?month=2026-13", "MGT001")[0], 400)
        self.assertEqual(call("GET", "/executive/monthly-report.pdf", "INV001")[0], 403)
        saved, env = mailer.load_smtp, os.environ.get("OBS_MONTHLY_REPORT")
        mailer.load_smtp = lambda c: {"enabled": True, "host": "smtp.example.com", "sender_email": "obs@example.com"}
        connection = get_connection()
        try:
            connection.execute("UPDATE users SET email='ceo@example.com' WHERE employee_id='MGT001'")
            connection.execute("DELETE FROM monthly_reports")
            connection.commit()
            self.assertIsNone(monthly_report.send_due(connection))              # off in the tests
            os.environ["OBS_MONTHLY_REPORT"] = "1"
            sent = monthly_report.send_due(connection)
            self.assertIn("ceo@example.com", sent["to"])
            self.assertIsNone(monthly_report.send_due(connection))              # once a month
            jobs = connection.execute(
                """SELECT j.id FROM notification_jobs j JOIN notification_attachments a ON a.job_id=j.id
                   WHERE j.idempotency_key LIKE 'MONTHLY:%' AND j.recipient_email='ceo@example.com'""").fetchall()
            self.assertTrue(jobs)
            connection.execute("UPDATE notification_jobs SET status='CANCELLED' WHERE idempotency_key LIKE 'MONTHLY:%'")
            connection.commit()
        finally:
            mailer.load_smtp = saved
            os.environ["OBS_MONTHLY_REPORT"] = env or "0"
            connection.close()
        status, info = call("GET", "/executive/monthly-report", "MGT001")
        self.assertEqual((status, info["sent"][0]["month"]), (200, monthly_report.previous_month()))

    def test_08r_balance_remarks(self):
        """7.25: optional remarks under each opening and closing balance, saved on their own too."""
        A = CREW[0]
        (out, back), product, price = self.trip(crew=[A], days=550)
        self.open_leg(out)
        uo, ro = f"/cash/flights/{out['id']}/blocks", f"/cash/flights/{out['id']}/remarks"
        # With the balance (no carts on this trip): the remark is kept under that balance.
        self.assertEqual(call("PUT", uo, "INV001", {"section": "float_open", "denominations": {"100": 10},
                                                    "remarks": "Counted with Ram"})[0], 200)
        blk = call("GET", f"/cash/flights/{out['id']}", "MGT001")[1]["blocks"][0]
        self.assertEqual((blk["float_open_remarks"], blk["float_close_remarks"]), ("Counted with Ram", None))
        # On its own, after saving: the crew add a remark to the closing; the figures stay.
        self.assertEqual(call("PUT", uo, A, {"section": "float_close", "denominations": {"100": 9}})[0], 200)
        status, view = call("PUT", ro, A, {"section": "float_close", "remarks": "One 100 note torn"})
        self.assertEqual(status, 200, view)
        blk = view["blocks"][0]
        self.assertEqual((blk["float_close_remarks"], blk["float_close_total"]), ("One 100 note torn", 900))
        self.assertEqual(call("PUT", ro, A, {"section": "float_open", "remarks": "x"})[0], 403)   # Crew 1 opening is Inventory's
        self.assertEqual(call("PUT", ro, A, {"section": "collection", "remarks": "x"})[0], 400)
        self.assertEqual(call("PUT", ro, "FIN001", {"section": "float_close", "remarks": "x"})[0], 403)
        self.assertEqual(call("PUT", ro, A, {"section": "float_close", "remarks": ""})[1]["blocks"][0]["float_close_remarks"], None)
        # The return sector, per cart when the trip has carts: a remark before the cart float is saved.
        self.assertEqual(call("PUT", f"/cash/flights/{back['id']}/remarks", A, {"section": "float_open", "remarks": "Made up from sales cash"})[0], 200)
        blk = call("GET", f"/cash/flights/{back['id']}", A)[1]
        rows = blk["blocks"] + blk["pending_crew"]
        self.assertEqual(rows[0]["float_open_remarks"], "Made up from sales cash")

    def test_08s_late_uploads_are_kept(self):
        """7.25: a phone with no signal uploads after the PAX load is missing on the
        server, after the trip was closed, or sends positions before the names."""
        A, B = CREW[0], CREW[1]
        (leg,), product, price = self.trip("ONE_WAY", loaded=10, crew=[A, B], days=560)
        # Positions before any duty group: the group is started from the roster.
        status, group = call("PUT", f"/flights/{leg['id']}/duty-group/stations", B, {"stations": {}, "sections": {}})
        self.assertEqual(status, 200, group)
        # A queued sale before the PAX load reached the server is kept.
        self.assertEqual(call("PUT", f"/flights/{leg['id']}/start", A)[0] in (200, 400, 404), True)
        out = self.offline_sale(A, leg, product, qty=1)
        self.assertEqual(out["status"], "success", out)
        self.open_leg(leg)
        for who in (A, B):
            call("PUT", f"/flights/{leg['id']}/finish", who)
        call("POST", "/reconciliations", A, {"flight_id": leg["id"], "lines": [{"product_id": product, "declared_remaining": 8}]})
        rec = [x for x in call("GET", "/reconciliations", "INV001")[1] if x["flight_id"] == leg["id"]][0]
        call("POST", "/stock-return-by-other", B, {})
        status, done = call("PUT", f"/reconciliations/{rec['id']}/review", "INV001", {"approve": True, "review_remarks": "ok"})
        self.assertEqual(status, 200, done)
        # B's sale reaches the server only now: kept, flagged, Inventory told.
        out = self.offline_sale(B, leg, product, qty=1, seat="14C")
        self.assertEqual(out["status"], "success", out)
        notes = call("GET", "/notifications", "INV001")[1]["items"]
        self.assertTrue(any(n["kind"] == "LATE_SALE" and leg["flight_number"] in n["title"] for n in notes))
        # Someone not on the trip still cannot add to a closed flight.
        self.assertEqual(self.offline_sale(CREW[3], leg, product)["status"], "rejected")

    def test_08l_float_per_cart(self):
        """7.24: each cart has its own float; the return crew's opening of a cart
        starts from the same cart's closing; foreign currency in a float needs
        remarks; sales, commission and net per cart."""
        A = CREW[0]
        (out, back), product, price = self.trip(loaded=0, crew=[A], days=470)
        for cart, q in ((1, 10), (2, 6)):
            self.assertEqual(call("POST", "/inventory/load", "INV001", {"flight_id": out["id"], "cart": cart,
                                  "lines": [{"product_id": product, "loaded_quantity": q}]})[0], 200)
        self.open_leg(out)
        self.offline_sale(A, out, product, qty=2, cart=1)
        self.offline_sale(A, out, product, qty=1, cart=2)
        uo, ub = f"/cash/flights/{out['id']}/blocks", f"/cash/flights/{back['id']}/blocks"
        # Crew cannot enter the first sector's opening; Inventory can, per cart.
        self.assertEqual(call("PUT", uo, A, {"section": "float_open", "cart": 1, "denominations": {"100": 10}})[0], 403)
        self.assertEqual(call("PUT", uo, "INV001", {"section": "float_open", "cart": 1, "denominations": {"100": 10}})[0], 200)
        sheet = call("GET", f"/cash/flights/{out['id']}", "MGT001")[1]
        blk = (sheet["blocks"] + sheet["pending_crew"])[0]
        self.assertEqual((sheet["carts"], blk["saved"]["float_open"]), ([1, 2], False))   # Cart 2 still to come
        self.assertEqual(call("PUT", uo, "INV001", {"section": "float_open", "cart": 2, "denominations": {"50": 10}})[0], 200)
        blk = call("GET", f"/cash/flights/{out['id']}", "MGT001")[1]["blocks"][0]
        self.assertEqual((blk["saved"]["float_open"], blk["float_open_total"]), (True, 1500))
        crew_view = call("GET", f"/cash/flights/{out['id']}", A)[1]["blocks"][0]
        self.assertFalse(crew_view["cart_floats"]["1"]["float_open"]["editable"])     # crew never edit the first opening
        # Closing with foreign currency: remarks needed.
        fx = [{"currency": "USD", "amount": 2, "rate": 130}]
        self.assertEqual(call("PUT", uo, A, {"section": "float_close", "cart": 1, "denominations": {"100": 8}, "fcy": fx})[0], 400)
        self.assertEqual(call("PUT", uo, A, {"section": "float_close", "cart": 1, "denominations": {"100": 8}, "fcy": fx,
                                             "remarks": "Change given in USD"})[0], 200)
        self.assertEqual(call("PUT", uo, A, {"section": "float_close", "cart": 2, "denominations": {"50": 9}})[0], 200)
        view = call("GET", f"/cash/flights/{out['id']}", A)[1]
        blk = view["blocks"][0]
        self.assertEqual(blk["float_close_total"], 800 + 260 + 450)
        self.assertEqual({c["cart"]: c["sales_npr"] for c in view["by_cart"]}, {1: 2 * price, 2: price})
        # The sector's commission shared out by each cart's sales.
        self.assertAlmostEqual(view["by_cart"][0]["commission"], 2 * price * 0.1, delta=0.05)
        self.assertAlmostEqual(sum(c["commission"] for c in view["by_cart"]), blk["commission"], delta=0.02)
        self.assertAlmostEqual(view["by_cart"][1]["net"], price - view["by_cart"][1]["commission"], places=2)
        usd = [x for x in blk["reconcile"]["by_currency"] if x["currency"] == "USD"][0]
        self.assertEqual(usd["expected"], -2)       # the float holds USD 2 more than it went out with
        # A count with no USD in it still reconciles (USD counted as 0).
        status, counted = call("PUT", uo, A, {"section": "collection", "denominations": {"100": 5}, "remarks": "short"})
        self.assertEqual(status, 200, counted)
        usd = [x for x in counted["blocks"][0]["reconcile"]["by_currency"] if x["currency"] == "USD"][0]
        self.assertEqual((usd["counted"], usd["difference"]), (0, 2))
        # Return sector: Cart 2's opening starts from Cart 2's closing, not Cart 1's.
        rv = call("GET", f"/cash/flights/{back['id']}", A)[1]
        rb = (rv["blocks"] + rv["pending_crew"])[0]
        self.assertEqual(rb["cart_floats"]["2"]["suggest_open"], {"50": 9})
        self.assertEqual(rb["cart_floats"]["2"]["previous_closing_total"], 450)
        self.assertEqual(rb["cart_floats"]["1"]["previous_closing_total"], 1060)
        self.assertTrue(rb["cart_floats"]["1"]["float_open"]["editable"])     # the return crew enter it
        self.assertEqual(call("PUT", ub, A, {"section": "float_open", "cart": 2, "denominations": {"50": 10}})[0], 200)

    def test_08u_cart_float_only_own_cart(self):
        """7.24: a crew member enters only the float of the cart they sell from."""
        A, B = CREW[0], CREW[1]
        (out, back), product, price = self.trip(loaded=0, crew=[A, B], days=474)
        for cart, q in ((1, 10), (2, 10)):
            self.assertEqual(call("POST", "/inventory/load", "INV001", {"flight_id": out["id"], "cart": cart,
                                  "lines": [{"product_id": product, "loaded_quantity": q}]})[0], 200)
        self.open_leg(out)
        self.offline_sale(A, out, product, qty=1, cart=1)
        self.offline_sale(B, out, product, qty=1, cart=2)
        uo, ub = f"/cash/flights/{out['id']}/blocks", f"/cash/flights/{back['id']}/blocks"
        # Closing: each only their own cart.
        status, r = call("PUT", uo, A, {"section": "float_close", "cart": 2, "denominations": {"100": 1}})
        self.assertEqual(status, 403, r)
        self.assertIn("Cart 1", r["detail"])
        self.assertEqual(call("PUT", uo, B, {"section": "float_close", "cart": 1, "denominations": {"100": 1}})[0], 403)
        self.assertEqual(call("PUT", uo, A, {"section": "float_close", "cart": 1, "denominations": {"100": 2}})[0], 200)
        self.assertEqual(call("PUT", uo, B, {"section": "float_close", "cart": 2, "denominations": {"100": 3}})[0], 200)
        # Remarks on the other cart are refused too.
        self.assertEqual(call("PUT", f"/cash/flights/{out['id']}/remarks", A,
                              {"section": "float_close", "cart": 2, "remarks": "x"})[0], 403)
        # The view marks the other cart read-only.
        blk = call("GET", f"/cash/flights/{out['id']}", A)[1]["blocks"][0]
        self.assertEqual(blk["my_carts"], [1])
        self.assertTrue(blk["cart_floats"]["2"]["float_close"]["other_crew"])
        self.assertFalse(blk["cart_floats"]["2"]["float_close"]["remarks_editable"])
        # Return sector opening: same rule (the carts sold from on the way out count).
        rv = call("GET", f"/cash/flights/{back['id']}", B)[1]
        rb = (rv["blocks"] + rv["pending_crew"])[0]
        self.assertFalse(rb["cart_floats"]["1"]["float_open"]["editable"])
        self.assertTrue(rb["cart_floats"]["2"]["float_open"]["editable"])
        self.assertEqual(call("PUT", ub, B, {"section": "float_open", "cart": 1, "denominations": {"100": 1}})[0], 403)
        self.assertEqual(call("PUT", ub, B, {"section": "float_open", "cart": 2, "denominations": {"100": 3}})[0], 200)
        # Inventory sees each cart's sales, commission and net on the cash sheet.
        inv = call("GET", f"/cash/flights/{out['id']}", "INV001")[1]
        self.assertEqual([(c["cart"], c["sales_npr"]) for c in inv["by_cart"]], [(1, price), (2, price)])
        self.assertAlmostEqual(inv["by_cart"][0]["net"], price - inv["by_cart"][0]["commission"], places=2)
        # Inventory and the administrator are not limited.
        self.assertEqual(call("PUT", ub, "ADMIN001", {"section": "float_open", "cart": 1, "denominations": {"100": 2}})[0], 200)

    def test_08w_biometric_sign_in(self):
        """7.26: fingerprint / Face ID sign-in for crew, in the mobile app only."""
        from routers import auth as _auth
        who = CREW[3]
        token = login(who)
        app = {"X-OBS-Client": "android-app"}
        device = "dev-" + "a" * 28
        password = NEW_PASSWORD if raw("POST", "/login", body={"employee_id": who, "password": NEW_PASSWORD})[0] == 200 \
            else DEFAULT_CREW_PASSWORD
        body = {"password": password, "device_id": device, "device_name": "Test phone"}
        self.assertEqual(raw("POST", "/login/biometric/enable", token, body)[0], 400)            # not the app
        self.assertEqual(raw("POST", "/login/biometric/enable", login("INV001"), body, app)[0], 403)  # not crew
        self.assertEqual(raw("POST", "/login/biometric/enable", token, {**body, "password": "wrong"}, app)[0], 400)
        status, out = raw("POST", "/login/biometric/enable", token, body, app)
        self.assertEqual(status, 200, out)
        key = out["key"]
        _auth._ip_failures.clear()
        status, session = raw("POST", "/login/biometric", body={"employee_id": who, "device_id": device, "key": key})
        self.assertEqual(status, 200, session)
        self.assertEqual(raw("GET", "/me", session["token"])[1]["employee_id"], who)
        self.assertEqual(raw("POST", "/login/biometric", body={"employee_id": who, "device_id": device, "key": "x" * 43})[0], 401)
        self.assertEqual(raw("POST", "/login/biometric", body={"employee_id": who, "device_id": "dev-" + "b" * 28, "key": key})[0], 401)
        self.assertTrue(raw("POST", "/login/biometric/status", token, {"device_id": device})[1]["enabled"])
        # Turned off: the key no longer works.
        self.assertEqual(raw("POST", "/login/biometric/disable", token, {"device_id": device})[0], 200)
        self.assertEqual(raw("POST", "/login/biometric", body={"employee_id": who, "device_id": device, "key": key})[0], 401)
        # A password change after the key was made ends it.
        key = raw("POST", "/login/biometric/enable", token, body, app)[1]["key"]
        connection = get_connection()
        connection.execute("UPDATE users SET password_changed_at='2999-01-01T00:00:00Z' WHERE employee_id=?", (who,))
        connection.commit()
        connection.close()
        status, out = raw("POST", "/login/biometric", body={"employee_id": who, "device_id": device, "key": key})
        self.assertEqual(status, 401, out)
        self.assertIn("Sign in with your password", out["detail"])
        self.assertFalse(raw("POST", "/login/biometric/status", token, {"device_id": device})[1]["enabled"])
        connection = get_connection()
        connection.execute("UPDATE users SET password_changed_at='2000-01-01T00:00:00Z' WHERE employee_id=?", (who,))
        connection.commit()
        connection.close()
        _auth._ip_failures.clear()

    def test_09_finance_sees_the_sales_report_only(self):
        year = date.today().year
        self.assertEqual(call("GET", f"/reports/sales-report?year={year}", "FIN001")[0], 200)
        self.assertEqual(call("GET", f"/dashboard?year={year}", "FIN001")[0], 200)
        self.assertEqual(call("GET", f"/crew-ranking?year={year}", "FIN001")[0], 403)
        self.assertEqual(call("GET", "/sales?page=1", "FIN001")[0], 403)
        self.assertEqual(call("GET", "/logs?page=1", "FIN001")[0], 403)
        self.assertEqual(call("GET", f"/reports/sales-report?year={year}", CREW[0])[0], 403)

    def test_stock_plan_search_prefs_export(self):
        # Stock plan: earlier trips to a station give the suggestion; a standard load overrides it.
        legs, product, price = self.trip("ONE_WAY", loaded=10, crew=CREW[:1], days=-2)
        self.open_leg(legs[0])
        self.offline_sale(CREW[0], legs[0], product, qty=4)
        nxt, _, _ = self.trip("ONE_WAY", loaded=1, crew=CREW[:1], days=0)
        status, plan = call("GET", f"/stock-plan/{nxt[0]['id']}", "INV001")
        self.assertEqual(status, 200, plan)
        line = [l for l in plan["lines"] if l["product_id"] == product][0]
        self.assertGreaterEqual(plan["trips_used"], 1, {k: plan[k] for k in ("station", "trips_used", "trip_dates")})
        self.assertGreaterEqual(line["suggested"], 1)
        self.assertEqual(call("GET", f"/stock-plan/{nxt[0]['id']}", CREW[0])[0], 403)
        self.assertEqual(call("PUT", f"/stock-plan/station/{plan['station']}", "INV001",
                              {"lines": [{"product_id": product, "quantity": 17}]})[0], 200)
        line = [l for l in call("GET", f"/stock-plan/{nxt[0]['id']}", "INV001")[1]["lines"] if l["product_id"] == product][0]
        self.assertEqual((line["standard"], line["recommended"]), (17, 17))
        self.assertEqual(call("PUT", "/stock-plan/station/1%3BDROP", "INV001", {"lines": []})[0], 400)
        call("PUT", f"/stock-plan/station/{plan['station']}", "INV001", {"lines": [{"product_id": product, "quantity": None}]})
        # Search: by role.
        found = call("GET", f"/search?q={legs[0]['flight_number']}", "MGT001")[1]["results"]
        self.assertTrue(any(r["type"] == "flight" and r["id"] == legs[0]["id"] for r in found))
        self.assertTrue(any(r["type"] == "crew" for r in call("GET", f"/search?q={CREW[0]}", "MGT001")[1]["results"]))
        self.assertFalse(any(r["type"] == "user" for r in call("GET", "/search?q=ADMIN", "MGT001")[1]["results"]))
        self.assertTrue(any(r["type"] == "user" for r in call("GET", "/search?q=ADMIN", "ADMIN001")[1]["results"]))
        self.assertEqual(call("GET", "/search?q=x", "MGT001")[0], 422)
        # Saved views.
        self.assertEqual(call("PUT", "/me/prefs", "MGT001", {"key": "start_page", "value": "compare"})[1]["start_page"], "compare")
        self.assertEqual(call("PUT", "/me/prefs", "MGT001", {"key": "is_admin", "value": True})[0], 400)
        self.assertNotIn("start_page", call("GET", "/me/prefs", "INV001")[1])
        # Export any table; a cell that looks like a formula is kept as text.
        body = {"title": "Flights", "format": "xlsx", "columns": ["A", "B"], "rows": [["=1+1", 5], ["x", None]]}
        status, xlsx = call("POST", "/export/table", "MGT001", body)
        self.assertEqual(status, 200)
        self.assertTrue(xlsx.startswith("PK"))
        import io as _io
        from openpyxl import load_workbook
        status, data, _h = None, None, None
        req = urllib.request.Request(f"{BASE}/export/table", data=json.dumps(body).encode(), method="POST",
                                     headers={"Content-Type": "application/json", "Authorization": f"Bearer {login('MGT001')}"})
        with urllib.request.urlopen(req, timeout=30) as response:
            wb = load_workbook(_io.BytesIO(response.read()))
        self.assertEqual(wb.active["A5"].value, "'=1+1")
        status, pdf = call("POST", "/export/table", "MGT001", {**body, "format": "pdf"})
        self.assertTrue(pdf.startswith("%PDF"))
        self.assertEqual(call("POST", "/export/table", None, body)[0], 401)
        # Dashboard: the period before, for the comparison line.
        d = date.today()
        self.assertIn("trend_prev", call("GET", f"/dashboard?year={d.year}&month={d.month}", "MGT001")[1])

    def test_menu_loved_it(self):
        connection = get_connection()
        item = connection.execute("SELECT id FROM qr_menu_items WHERE active=1 LIMIT 1").fetchone()
        connection.close()
        if not item:
            self.skipTest("no menu item")
        first = raw("POST", f"/public/menu/like/{item['id']}")[1]["likes"]
        again = raw("POST", f"/public/menu/like/{item['id']}")[1]["likes"]
        self.assertEqual(first, again)                          # once per phone per day
        self.assertEqual(raw("POST", "/public/menu/like/999999")[0], 404)

    def test_admin_removes_test_data(self):
        # Test flights go with everything hanging off them; stock goes back; a backup is kept.
        legs, product, price = self.trip("ROUND_TRIP", loaded=6, crew=CREW[:1], days=-300)
        legs.sort(key=lambda l: 0 if l["direction"] == "OUTBOUND" else 1)
        self.open_leg(legs[0])
        self.offline_sale(CREW[0], legs[0], product, qty=2)
        call("PUT", f"/cash/flights/{legs[0]['id']}/blocks", "INV001",
             {"crew_account": CREW[0], "section": "float_open", "denominations": {"100": 5}})
        call("POST", "/flight-reports", CREW[0], {"flight_id": legs[0]["id"], "report_type": "CABIN_DEFECT",
                                                  "payload": {}, "submit": False})
        stock = lambda: [p for p in call("GET", "/main-inventory", "INV001")[1] if p["product_id"] == product][0]["quantity"]  # noqa: E731
        before = stock()
        day = legs[0]["flight_date"]
        body = {"date_from": day, "date_to": day}
        self.assertEqual(call("POST", "/admin/test-data/preview", "MGT001", body)[0], 403)
        status, preview = call("POST", "/admin/test-data/preview", "ADMIN001", body)
        self.assertEqual(status, 200, preview)
        self.assertGreaterEqual(preview["flights"], 2)            # both legs of the trip
        self.assertGreaterEqual(preview["sales"], 1)
        self.assertEqual(call("POST", "/admin/test-data/delete", "ADMIN001", body)[0], 400)   # no confirmation
        status, out = call("POST", "/admin/test-data/delete", "ADMIN001", {**body, "confirm": "DELETE"})
        self.assertEqual(status, 200, out)
        self.assertEqual(out["orphans"], [])
        self.assertTrue(out["backup"].startswith("obs-before-test-delete-"))
        self.assertEqual(stock(), before + 6)                       # the loaded units are back
        connection = get_connection()
        try:
            for leg in legs:
                self.assertIsNone(connection.execute("SELECT 1 FROM flights WHERE id=?", (leg["id"],)).fetchone())
                self.assertIsNone(connection.execute("SELECT 1 FROM sales WHERE flight_id=?", (leg["id"],)).fetchone())
                self.assertIsNone(connection.execute("SELECT 1 FROM cash_sheets WHERE flight_id=?", (leg["id"],)).fetchone())
            self.assertEqual(connection.execute("PRAGMA foreign_key_check").fetchall(), [])
        finally:
            connection.close()

    def test_targets_compare_and_round_trip_routes(self):
        # Admin sets targets; Management compares two periods; routes group by station.
        legs, product, price = self.trip("ROUND_TRIP", loaded=10, crew=CREW[:1], days=-1)
        legs.sort(key=lambda l: 0 if l["direction"] == "OUTBOUND" else 1)
        self.open_leg(legs[0])
        self.offline_sale(CREW[0], legs[0], product, qty=2)
        day = legs[0]["flight_date"]
        month = day[:7]
        self.assertEqual(call("PUT", "/sales-targets", "MGT001", {"month": month, "target_rpp": 300})[0], 403)
        self.assertEqual(call("PUT", "/sales-targets", "ADMIN001", {"month": "2026-13", "target_rpp": 300})[0], 422)
        status, t = call("PUT", "/sales-targets", "ADMIN001", {"month": month, "target_rpp": 300, "target_revenue": 31000})
        self.assertEqual(status, 200, t)
        y, m = (int(x) for x in month.split("-"))
        dash = call("GET", f"/dashboard?year={y}&month={m}", "MGT001")[1]
        self.assertEqual(dash["target_rpp"], 300)
        doh = [s for s in dash["stations"] if s["station"] == "DXB"][0]
        self.assertEqual(doh["route"], f"{dash['hub']}-DXB-{dash['hub']}")
        self.assertGreaterEqual(doh["out"]["revenue"], price * 2)
        status, cmp = call("GET", f"/compare?a_from={day}&a_to={day}&b_from=2000-01-01&b_to=2000-01-31", "MGT001")
        self.assertEqual(status, 200, cmp)
        self.assertGreaterEqual(cmp["a"]["revenue"], price * 2)
        self.assertEqual(cmp["b"]["revenue"], 0)
        self.assertEqual(cmp["a"]["target_rpp"], 300)
        self.assertTrue(any(c["crew_code"] == CREW[0] for c in cmp["a"]["crew"]))
        self.assertEqual(call("GET", f"/compare?a_from={day}&a_to=2000-01-01&b_from={day}&b_to={day}", "MGT001")[0], 400)
        self.assertEqual(call("GET", f"/compare?a_from={day}&a_to={day}&b_from={day}&b_to={day}", "FIN001")[0], 403)
        self.assertEqual(call("GET", f"/compare?a_from={day}&a_to={day}&b_from={day}&b_to={day}&station=1%3B--", "MGT001")[0], 400)
        call("DELETE", f"/sales-targets/{month}", "ADMIN001")

    def test_app_demo_video_link(self):
        # The administrator sets it; every login can read it; only https links.
        self.assertEqual(call("PUT", "/app-video", CREW[0], {"url": "https://youtu.be/x"})[0], 403)
        self.assertEqual(call("PUT", "/app-video", "MGT001", {"url": "https://youtu.be/x"})[0], 403)
        for bad in ("javascript:alert(1)", "http://example.com/v", "https://", "https://a.b/x\"onerror=1"):
            self.assertEqual(call("PUT", "/app-video", "ADMIN001", {"url": bad})[0], 400, bad)
        status, video = call("PUT", "/app-video", "ADMIN001", {"url": "https://youtu.be/demo123", "title": "How to sell"})
        self.assertEqual((status, video["url"], video["title"]), (200, "https://youtu.be/demo123", "How to sell"))
        self.assertEqual(call("GET", "/app-video", CREW[1])[1]["url"], "https://youtu.be/demo123")
        self.assertEqual(call("PUT", "/app-video", "ADMIN001", {"url": ""})[1]["url"], "")

    def test_detailed_report(self):
        """7.20: the monthly P&L pack, from the system, edited with remarks,
        loaded from the workbook and downloaded with live formulas."""
        from io import BytesIO
        from openpyxl import load_workbook
        from routers.detailed_report import build_workbook, compute
        # A month of its own (in the future), so other tests' trips do not mix in.
        legs, product, price = self.trip("ROUND_TRIP", loaded=10, crew=CREW[:1], days=800)
        self.open_leg(legs[0])
        self.offline_sale(CREW[0], legs[0], product, qty=3)
        y, m = int(legs[0]["flight_date"][:4]), int(legs[0]["flight_date"][5:7])
        url = f"/detailed-reports/{y}/{m}"
        self.assertEqual(call("GET", url, CREW[0])[0], 403)
        self.assertEqual(call("GET", url, "FIN001")[0], 403)          # Sales: Management and admin only
        self.assertEqual(call("GET", url, "INV001")[0], 403)
        status, rep = call("GET", url, "MGT001")
        self.assertEqual(status, 200, rep)
        self.assertFalse(rep["saved"])
        name = [p for p in call("GET", "/products", "INV001")[1] if p["id"] == product][0]["product_name"]
        row = [r for r in rep["computed"]["vc"]["rows"] if r["item"] == name][0]
        self.assertGreaterEqual(row["qty"], 3)
        rate = rep["data"]["rates"]["vc"]
        self.assertAlmostEqual(row["total_cost_usd"], row["cost_price"] * row["qty"] / rate)
        self.assertAlmostEqual(row["cm_usd"], (row["sales_price"] - row["cost_price"]) * row["qty"] / rate)
        sector = [p for p in rep["computed"]["spp"]["pivot"] if p["sector"] == "KTM-DXB-KTM"][0]
        self.assertAlmostEqual(sector["cc"], round(sector["total_sales"] * 0.10, 2))
        self.assertAlmostEqual(sector["net_sales"], sector["total_sales"] - sector["cc"])
        dxb = [s for s in rep["computed"]["spp"]["sectors"] if s["sector"] == "KTM-DXB-KTM"][0]
        self.assertGreaterEqual(dxb["pax"], 150)
        self.assertGreaterEqual(dxb["flights"], 1)
        pl = rep["computed"]["pl"]
        self.assertAlmostEqual(pl["on_board_sales"]["npr"], rep["computed"]["spp"]["summary"]["net_sales"])
        self.assertAlmostEqual(pl["raw_materials"]["npr"], rep["computed"]["vc"]["total"]["total_cost"])
        self.assertAlmostEqual(pl["profit"]["npr"], pl["contribution_margin"]["npr"] - pl["fixed_cost"]["npr"])
        # Edit and save: remarks are required.
        data = rep["data"]
        data["pl"]["electricity"] = 7119.84
        data["fc"]["items"][1]["formula"] = "30000*2*13/12"
        self.assertEqual(call("PUT", url, "FIN001", {"data": data, "remarks": "x" * 5})[0], 403)
        self.assertEqual(call("PUT", url, "MGT001", {"data": data, "remarks": ""})[0], 400)
        bad = json.loads(json.dumps(data))
        bad["fc"]["items"][1]["formula"] = "__import__('os')"
        self.assertEqual(call("PUT", url, "MGT001", {"data": bad, "remarks": "formula"})[0], 400)
        status, saved = call("PUT", url, "MGT001", {"data": data, "remarks": "Electricity bill of the month"})
        self.assertEqual(status, 200, saved)
        self.assertTrue(saved["saved"])
        self.assertEqual(saved["computed"]["pl"]["electricity"]["npr"], 7119.84)
        self.assertEqual(saved["computed"]["fc"]["rows"][1]["npr"], 65000.0)
        self.assertEqual(saved["history"][0]["remarks"], "Electricity bill of the month")
        self.assertTrue(any(c["field"] == "pl.electricity" for c in saved["history"][0]["changes"]))
        # Refresh brings the system's figures and keeps what was typed.
        self.offline_sale(CREW[0], legs[0], product, qty=1)
        status, fresh = call("POST", f"{url}/refresh", "MGT001")
        self.assertEqual(status, 200, fresh)
        self.assertEqual(fresh["data"]["pl"]["electricity"], 7119.84)
        self.assertEqual([r for r in fresh["computed"]["vc"]["rows"] if r["item"] == name][0]["qty"], row["qty"] + 1)
        # The download has the six sheets with formulas.
        req = urllib.request.Request(f"{BASE}{url}/xlsx", headers={"Authorization": f"Bearer {login('MGT001')}"})
        with urllib.request.urlopen(req, timeout=30) as response:
            content = response.read()
        wb = load_workbook(BytesIO(content))
        self.assertEqual([ws.title.split(" ")[0] for ws in wb.worksheets], ["VC", "PL", "FC", "Sales", "COMPARISON", "Graph"])
        self.assertEqual(wb.worksheets[1]["B12"].value, "=B8-B9")
        self.assertEqual(wb.worksheets[0]["K3"].value, "=IF(I3=0,0,(I3-F3)/I3)")
        # Upload a month kept by hand (synthetic figures), in the same layout.
        py, pm = (y - 1, 12) if m == 1 else (y, m - 1)
        sample = {"rates": {"vc": 140, "pl": 140, "fc": 140, "spp": 140},
                  "vc": [{"item": "Test Juice", "cost_price": 50, "qty": 10, "sales_price": 150}],
                  "pl": {"electricity": 1000, "fuel_burn": 2000},
                  "fc": {"items": [{"item": "Rent", "npr": 1400}, {"item": "SALARY", "formula": "1000*2"}], "notes": "n"},
                  "spp": {"sectors": [{"sector": "KTM-DXB-KTM", "pax": 100, "flights": 2}],
                          "pivot": [{"sector": "KTM-DXB-KTM", "total_sales": 14000, "cc": 1400}], "case_amount": 140},
                  "comparison": {"previous": []}}
        out = BytesIO()
        build_workbook(py, pm, sample).save(out)

        def upload(who, body, year, month):
            boundary = "----obspl"
            parts = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"year\"\r\n\r\n{year}\r\n"
                     f"--{boundary}\r\nContent-Disposition: form-data; name=\"month\"\r\n\r\n{month}\r\n"
                     f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"pl.xlsx\"\r\n"
                     f"Content-Type: application/octet-stream\r\n\r\n").encode() + body + f"\r\n--{boundary}--\r\n".encode()
            request = urllib.request.Request(f"{BASE}/detailed-reports/upload", data=parts, method="POST", headers={
                "Content-Type": f"multipart/form-data; boundary={boundary}", "Authorization": f"Bearer {login(who)}"})
            try:
                with urllib.request.urlopen(request, timeout=30) as response:
                    return response.status, json.loads(response.read())
            except urllib.error.HTTPError as exc:
                return exc.code, json.loads(exc.read())
        self.assertEqual(upload("FIN001", out.getvalue(), py, pm)[0], 403)
        status, wrong = upload("MGT001", out.getvalue(), y + 1, m)
        self.assertEqual(status, 400, wrong)
        self.assertIn("not", wrong["detail"])
        status, up = upload("MGT001", out.getvalue(), py, pm)
        self.assertEqual(status, 200, up)
        c = up["computed"]
        self.assertEqual(up["source"], "upload")
        self.assertEqual(c["vc"]["rows"][0]["item"], "Test Juice")
        self.assertAlmostEqual(c["vc"]["rows"][0]["cm_usd"], (1500 - 500) / 140)
        self.assertAlmostEqual(c["pl"]["on_board_sales"]["npr"], 14000 - 1400 + 140)       # net sales + case amount
        self.assertAlmostEqual(c["pl"]["salary"]["npr"], 2000)
        self.assertAlmostEqual(c["pl"]["profit"]["npr"], (12740 - (500 + 1000 + 2000)) - (1400 + 2000))
        dxb = [s for s in c["spp"]["sectors"] if s["sector"] == "KTM-DXB-KTM"][0]
        self.assertAlmostEqual(dxb["spp"], 12600 / 140 / 100)
        self.assertEqual(compute(up["data"])["pl"]["profit"]["npr"], c["pl"]["profit"]["npr"])
        # The administrator can type over any worked-out cell and rename headings;
        # what depends on it uses the typed figure. Management cannot.
        pdata = up["data"]
        pdata["overrides"] = {"vc[Test Juice].total_cost": 600, "pl.fixed_cost.npr": 5000}
        pdata["labels"] = {"pl.line.profit": "Net Profit", "vc.col.item": "Item"}
        self.assertEqual(call("PUT", f"/detailed-reports/{py}/{pm}", "MGT001", {"data": pdata, "remarks": "override"})[0], 403)
        status, ov = call("PUT", f"/detailed-reports/{py}/{pm}", "ADMIN001", {"data": pdata, "remarks": "Agreed with finance"})
        self.assertEqual(status, 200, ov)
        oc = ov["computed"]
        self.assertEqual(oc["vc"]["rows"][0]["total_cost"], 600)
        self.assertAlmostEqual(oc["vc"]["rows"][0]["total_cost_usd"], 600 / 140)          # F follows the typed E
        self.assertAlmostEqual(oc["pl"]["raw_materials"]["npr"], 600)
        self.assertAlmostEqual(oc["pl"]["profit"]["npr"], (12740 - (600 + 1000 + 2000)) - 5000)
        self.assertIn("pl.fixed_cost.npr", oc["overridden"])
        req = urllib.request.Request(f"{BASE}/detailed-reports/{py}/{pm}/xlsx", headers={"Authorization": f"Bearer {login('ADMIN001')}"})
        with urllib.request.urlopen(req, timeout=30) as response:
            wb2 = load_workbook(BytesIO(response.read()))
        self.assertEqual(wb2.worksheets[1]["B9"].value, 5000)                 # typed over: a figure
        self.assertEqual(wb2.worksheets[1]["B12"].value, "=B8-B9")           # still a formula
        self.assertEqual(wb2.worksheets[1]["A12"].value, "Net Profit")
        self.assertEqual(wb2.worksheets[0]["E3"].value, 600)
        self.assertEqual(wb2.worksheets[0]["B2"].value, "Item")
        # Management can still change the typed-in figures (overrides kept as they are).
        pdata["pl"]["electricity"] = 1500
        self.assertEqual(call("PUT", f"/detailed-reports/{py}/{pm}", "MGT001", {"data": pdata, "remarks": "bill"})[0], 200)
        # This month compares against the uploaded month.
        status, now = call("POST", f"{url}/refresh", "MGT001")
        prev = [r for r in now["computed"]["comparison"]["rows"] if r["sector"] == "KTM-DXB-KTM"][0]
        self.assertAlmostEqual(prev["prev_usd"], 12600 / 140)
        self.assertEqual(prev["prev_pax"], 100)

    def test_form_library(self):
        """7.21: the manual's appendices as forms; the administrator switches
        them on or off, makes them optional or needed, replaces the document,
        adds and removes forms."""
        def multipart(path, who, fields, file=None):
            boundary = "----obsform"
            body = b""
            for k, v in fields.items():
                body += f"--{boundary}\r\nContent-Disposition: form-data; name=\"{k}\"\r\n\r\n{v}\r\n".encode()
            if file:
                name, content = file
                body += (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{name}\"\r\n"
                         f"Content-Type: application/pdf\r\n\r\n").encode() + content + b"\r\n"
            body += f"--{boundary}--\r\n".encode()
            request = urllib.request.Request(f"{BASE}{path}", data=body, method="POST", headers={
                "Content-Type": f"multipart/form-data; boundary={boundary}", "Authorization": f"Bearer {login(who)}"})
            try:
                with urllib.request.urlopen(request, timeout=30) as response:
                    return response.status, json.loads(response.read())
            except urllib.error.HTTPError as exc:
                return exc.code, json.loads(exc.read() or b"{}")
        self.assertEqual(call("GET", "/report-forms/library", "MGT001")[0], 403)
        status, lib = call("GET", "/report-forms/library", "ADMIN001")
        self.assertEqual(status, 200, lib)
        by = {f["type"]: f for f in lib["forms"]}
        self.assertGreaterEqual(len([f for f in lib["forms"] if f["type"].startswith("APP")]), 36)
        meal = by["APP17_MEAL_IRREGULARITY"]
        self.assertFalse(meal["enabled"])
        self.assertTrue(meal["has_pdf"])
        # Switched on, optional: the crew see it; it does not hold the sector up.
        legs, product, price = self.trip("ONE_WAY", crew=CREW[:1], days=600)
        self.assertNotIn("APP17_MEAL_IRREGULARITY", [f["type"] for f in call("GET", "/report-forms", CREW[0])[1]])
        self.assertEqual(call("PUT", "/report-forms/library/APP17_MEAL_IRREGULARITY", "MGT001", {"enabled": True})[0], 403)
        status, lib = call("PUT", "/report-forms/library/APP17_MEAL_IRREGULARITY", "ADMIN001", {"enabled": True, "required": False})
        self.assertEqual(status, 200, lib)
        try:
            forms = {f["type"]: f for f in call("GET", "/report-forms", CREW[0])[1]}
            self.assertIn("APP17_MEAL_IRREGULARITY", forms)
            self.assertNotIn("pdf_file", forms["APP17_MEAL_IRREGULARITY"])
            sector = call("GET", f"/flights/{legs[0]['id']}/reports", CREW[0])[1]
            entry = [e for e in sector["reports"] if e["report_type"] == "APP17_MEAL_IRREGULARITY"][0]
            self.assertFalse(entry["required"])
            self.assertNotIn("APP17_MEAL_IRREGULARITY", sector["outstanding"])
            progress = call("GET", f"/flights/{legs[0]['id']}/trip-progress", CREW[0])[1]
            self.assertEqual(progress["legs"][0]["reports_total"], len(REPORT_TYPES))
            # Filling it, with its passengers table, is kept as defined.
            payload = {"flight_no": "H9 1", "passengers": [{"pax_name": "A", "seat_no": "1A"}], "unknown": "x",
                       "were_suffering_passengers_booked_the_same": "Yes"}
            status, rep = call("POST", "/flight-reports", CREW[0], {"flight_id": legs[0]["id"],
                                                                     "report_type": "APP17_MEAL_IRREGULARITY", "payload": payload})
            self.assertEqual(status, 200, rep)
            self.assertNotIn("unknown", rep["payload"])
            self.assertEqual(rep["payload"]["passengers"][0]["pax_name"], "A")
            # Its document opens for the crew while it is switched on.
            req = urllib.request.Request(f"{BASE}/report-forms/APP17_MEAL_IRREGULARITY/pdf", headers={"Authorization": f"Bearer {login(CREW[0])}"})
            with urllib.request.urlopen(req, timeout=30) as response:
                self.assertTrue(response.read().startswith(b"%PDF"))
            # A grid form (SAT/UNSAT per item) and its PDF.
            call("PUT", "/report-forms/library/APP07_ATO_CHECKLIST", "ADMIN001", {"enabled": True})
            grid = {"items_of_inspection": {"0.0": {"sat_unsat": "SAT", "remarks": "ok"}, "9.9": {"sat_unsat": "SAT"}}}
            status, rep = call("POST", "/flight-reports", CREW[0], {"flight_id": legs[0]["id"],
                                                                     "report_type": "APP07_ATO_CHECKLIST", "payload": grid, "submit": True})
            self.assertEqual(status, 200, rep)
            self.assertEqual(rep["payload"]["items_of_inspection"], {"0.0": {"sat_unsat": "SAT", "remarks": "ok"}})
            req = urllib.request.Request(f"{BASE}/flight-reports/{rep['id']}/pdf", headers={"Authorization": f"Bearer {login('MGT001')}"})
            with urllib.request.urlopen(req, timeout=30) as response:
                self.assertTrue(response.read().startswith(b"%PDF"))
            # Needed for every sector: it now counts.
            call("PUT", "/report-forms/library/APP17_MEAL_IRREGULARITY", "ADMIN001", {"required": True})
            progress = call("GET", f"/flights/{legs[0]['id']}/trip-progress", CREW[0])[1]
            self.assertEqual(progress["legs"][0]["reports_total"], len(REPORT_TYPES) + 1)
        finally:
            call("PUT", "/report-forms/library/APP17_MEAL_IRREGULARITY", "ADMIN001", {"enabled": False, "required": False})
            call("PUT", "/report-forms/library/APP07_ATO_CHECKLIST", "ADMIN001", {"enabled": False})
        # A new form from a PDF (a blank one gives a starting field), then its fields edited.
        from reportlab.pdfgen import canvas
        from io import BytesIO
        buf = BytesIO()
        c = canvas.Canvas(buf)
        c.drawString(72, 750, "Galley Check Form")
        c.drawString(72, 720, "Flight No: ________")
        c.drawString(72, 700, "Date: ________")
        c.drawString(72, 680, "Oven condition: ________")
        c.save()
        self.assertEqual(multipart("/report-forms/library", "MGT001", {"title": "Galley Check"}, ("g.pdf", buf.getvalue()))[0], 403)
        self.assertEqual(multipart("/report-forms/library", "ADMIN001", {"title": "Galley Check"}, ("g.pdf", b"not a pdf"))[0], 400)
        status, lib = multipart("/report-forms/library", "ADMIN001", {"title": "Galley Check", "category": "Flight operations"},
                                ("g.pdf", buf.getvalue()))
        self.assertEqual(status, 200, lib)
        new = [f for f in lib["forms"] if f["type"] == lib["added"]][0]
        labels = [x["label"] for sct in new["sections"] for x in sct["fields"]]
        self.assertIn("Flight No", labels)
        self.assertIn("Oven condition", labels)
        self.assertEqual([x["type"] for sct in new["sections"] for x in sct["fields"] if x["label"] == "Date"], ["date"])
        sections = [{"title": "Check", "fields": [{"type": "text", "label": "Flight", "prefill": "flight_number"},
                                                   {"type": "grid", "label": "Equipment", "groups": [{"title": "", "items": ["Oven", "Boiler"]}],
                                                    "columns": [{"label": "OK", "options": ["Yes", "No"]}]},
                                                   {"type": "bogus", "label": "x"}]}]
        self.assertEqual(call("PUT", f"/report-forms/library/{new['type']}", "ADMIN001", {"sections": sections})[0], 400)
        sections[0]["fields"].pop()
        status, lib = call("PUT", f"/report-forms/library/{new['type']}", "ADMIN001", {"sections": sections, "title": "Galley Check (Rev 1)"})
        self.assertEqual(status, 200, lib)
        edited = [f for f in lib["forms"] if f["type"] == new["type"]][0]
        self.assertEqual(edited["title"], "Galley Check (Rev 1)")
        self.assertEqual(edited["sections"][0]["fields"][1]["columns"][0]["key"], "ok")
        # Replace the document; remove (never filed: gone) and a seeded form (kept, restorable).
        status, lib = multipart(f"/report-forms/library/{new['type']}/pdf", "ADMIN001", {"rebuild_fields": "false"}, ("g2.pdf", buf.getvalue()))
        self.assertEqual(status, 200, lib)
        self.assertEqual([f for f in lib["forms"] if f["type"] == new["type"]][0]["pdf_name"], "g2.pdf")
        status, lib = call("DELETE", f"/report-forms/library/{new['type']}", "ADMIN001")
        self.assertNotIn(new["type"], [f["type"] for f in lib["forms"]])
        status, lib = call("DELETE", "/report-forms/library/APP07_ATO_CHECKLIST", "ADMIN001")
        self.assertTrue([f for f in lib["forms"] if f["type"] == "APP07_ATO_CHECKLIST"][0]["archived"])
        self.assertEqual(call("GET", "/report-forms", "MGT001")[0], 200)
        status, lib = call("POST", "/report-forms/library/APP07_ATO_CHECKLIST/restore", "ADMIN001")
        self.assertFalse([f for f in lib["forms"] if f["type"] == "APP07_ATO_CHECKLIST"][0]["archived"])

    def test_app_demo_video_upload(self):
        # 7.18: the administrator can upload the video file itself.
        def upload(who, body, filename="demo.mp4", title="How to sell"):
            boundary = "----obsvideo"
            parts = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"title\"\r\n\r\n{title}\r\n"
                     f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{filename}\"\r\n"
                     f"Content-Type: application/octet-stream\r\n\r\n").encode() + body + f"\r\n--{boundary}--\r\n".encode()
            request = urllib.request.Request(f"{BASE}/app-video/upload", data=parts, method="POST", headers={
                "Content-Type": f"multipart/form-data; boundary={boundary}", "Authorization": f"Bearer {login(who)}"})
            try:
                with urllib.request.urlopen(request, timeout=30) as response:
                    return response.status, json.loads(response.read())
            except urllib.error.HTTPError as exc:
                return exc.code, exc.read()
        mp4 = b"\x00\x00\x00\x18ftypmp42" + b"\x00" * 4000
        self.assertEqual(upload(CREW[0], mp4)[0], 403)
        self.assertEqual(upload("ADMIN001", b"<script>alert(1)</script>", "x.mp4")[0], 400)
        status, video = upload("ADMIN001", mp4)
        self.assertEqual(status, 200, video)
        self.assertTrue(video["uploaded"] and video["url"].startswith("/public/app-video/"), video)
        self.assertEqual(video["title"], "How to sell")
        # Anyone can play it (a video player sends no sign-in), with seeking.
        with urllib.request.urlopen(f"{BASE}{video['url']}", timeout=10) as response:
            self.assertEqual(response.headers["Content-Type"], "video/mp4")
            self.assertEqual(response.read(), mp4)
        ranged = urllib.request.Request(f"{BASE}{video['url']}", headers={"Range": "bytes=0-7"})
        with urllib.request.urlopen(ranged, timeout=10) as response:
            self.assertEqual((response.status, response.read()), (206, mp4[:8]))
        self.assertEqual(raw("GET", "/public/app-video/..%2Fobs.db")[0], 404)
        # Renaming keeps the file; a link replaces it and the old file goes.
        status, renamed = call("PUT", "/app-video", "ADMIN001", {"url": "", "title": "Selling", "keep_file": True})
        self.assertEqual((status, renamed["url"], renamed["title"]), (200, video["url"], "Selling"))
        call("PUT", "/app-video", "ADMIN001", {"url": "https://youtu.be/demo123"})
        self.assertEqual(raw("GET", video["url"])[0], 404)
        self.assertEqual(call("PUT", "/app-video", "ADMIN001", {"url": ""})[1]["url"], "")

    def test_sale_in_aud_is_cash_in_aud(self):
        # A Coke sold in AUD is recorded, and goes to the cash sheet, in AUD.
        (leg,), product, price = self.trip("ONE_WAY", loaded=5, crew=CREW[:2])
        self.open_leg(leg)
        connection = get_connection()
        connection.execute("INSERT INTO exchange_rates(currency_code,unit,rate_to_npr,effective_from,updated_by,active) "
                           "SELECT 'AUD',1,106,'2000-01-01','test',1 WHERE NOT EXISTS "
                           "(SELECT 1 FROM exchange_rates WHERE currency_code='AUD' AND active=1)")
        connection.commit()
        rate = connection.execute("SELECT rate_to_npr/unit FROM exchange_rates WHERE currency_code='AUD' AND active=1 "
                                  "ORDER BY effective_from DESC, id DESC LIMIT 1").fetchone()[0]
        connection.close()
        charge = math.ceil(price / rate - 1e-9)
        status, out = call("POST", "/sales", CREW[0], {
            "order_ref": f"AUD-SALE-{leg['id']:04d}", "flight_id": leg["id"], "seat_number": "3C",
            "lines": [{"product_id": product, "quantity": 1}], "payment_currency": "AUD", "payment_amount": charge,
            "transaction_time": f"{date.today().isoformat()}T10:00:00"})
        self.assertEqual((status, out.get("currency"), out.get("total_currency")), (200, "AUD", charge), out)
        sheet = call("GET", f"/cash/flights/{leg['id']}", "INV001")[1]
        mine = (sheet["blocks"] + sheet["pending_crew"])[0]
        self.assertEqual([(l["currency"], l["amount"]) for l in mine["auto"]["lines"]], [("AUD", charge)])
        # 7.24: the reconcile by currency: AUD should come back as AUD, NPR carries the float.
        by = {x["currency"]: x for x in mine["reconcile"]["by_currency"]}
        self.assertEqual((by["AUD"]["sold"], by["AUD"]["expected"], by["AUD"]["counted"]), (charge, charge, None))
        self.assertEqual(by["NPR"]["sold"], 0)
        self.assertIsNone(mine["reconcile"]["closing"])          # not saved yet: no 0.00
        status, _ = call("PUT", f"/cash/flights/{leg['id']}/blocks", CREW[0],
                         {"section": "collection", "denominations": {}, "fcy": [{"currency": "AUD", "amount": charge - 1, "rate": rate}]})
        self.assertEqual(status, 200)
        mine = (call("GET", f"/cash/flights/{leg['id']}", "MGT001")[1]["blocks"])[0]
        by = {x["currency"]: x for x in mine["reconcile"]["by_currency"]}
        self.assertEqual((by["AUD"]["counted"], by["AUD"]["difference"]), (charge - 1, -1))
        self.assertAlmostEqual(by["AUD"]["difference_npr"], -rate)
        summary = call("GET", f"/sales/flights/{leg['id']}/summary", "MGT001")
        if summary[0] == 200:
            self.assertEqual([c["currency"] for c in summary[1]["by_currency"]], ["AUD"])

    def test_stock_return_counts_every_phone_once_synced(self):
        # 10 loaded; phone A sells 2, phone B sells 1: every phone sees 3 sold, 7 left.
        (leg,), product, price = self.trip("ONE_WAY", loaded=10, crew=CREW[:2])
        self.open_leg(leg)
        a, b = CREW[0], CREW[1]
        self.offline_sale(a, leg, product, qty=2)
        self.assertEqual(call("PUT", f"/flights/{leg['id']}/finish", a)[0], 200)
        mine = [t for t in call("GET", "/reconciliations/pending", a)[1] if t["flight_id"] == leg["id"]][0]
        self.assertEqual((mine["all_synced"], mine["not_synced"]), (False, [b]))
        self.offline_sale(b, leg, product, qty=1, currency="USD")
        self.assertEqual(call("PUT", f"/flights/{leg['id']}/finish", b)[0], 200)
        for who in (a, b):
            trip = [t for t in call("GET", "/reconciliations/pending", who)[1] if t["flight_id"] == leg["id"]][0]
            item = [i for i in trip["items"] if i["product_id"] == product][0]
            self.assertEqual((item["sold_quantity"], item["expected_remaining"]), (3, 7))
            self.assertEqual(item["sold_by_device"], {a: 2, b: 1})
            self.assertTrue(trip["all_synced"])
        # The currency each login actually collected.
        summary = call("GET", f"/sales/flights/{leg['id']}/summary", "MGT001")[1]
        self.assertEqual({(x["device"], x["currency"]) for x in summary["by_device_currency"]}, {(a, "NPR"), (b, "USD")})
        self.assertEqual({c["currency"] for c in summary["by_currency"]}, {"NPR", "USD"})



# ---------------------------------------------------------------------------
# Security sweep
# ---------------------------------------------------------------------------
PUBLIC = {"/", "/permissions", "/health", "/login", "/version", "/public/menu", "/public/menu/media/{name}", "/public/menu/koseli-menu.pdf",
          "/register", "/password-reset/request", "/password-reset/confirm", "/invite/accept", "/invite/{token}",
          "/account/verify-email", "/login/two-factor", "/login/2fa", "/forgot-password", "/reset-password",
          "/accept-invite", "/verify-email", "/openapi.json", "/docs", "/docs/oauth2-redirect", "/redoc"}


class SecuritySweepTests(unittest.TestCase):
    def _routes(self):
        for route in main.app.routes:
            methods = getattr(route, "methods", None) or set()
            for method in methods - {"HEAD", "OPTIONS"}:
                yield method, route.path

    def _fill(self, path):
        out = path
        for name in ("flight_id", "report_id", "sale_id", "user_id", "member_id", "root_id", "conflict_id", "alert_id",
                     "rate_id", "product_id", "bundle_id", "order_id", "recon_id", "upload_id", "id"):
            out = out.replace("{" + name + "}", "1")
        import re
        return re.sub(r"\{[^}]+\}", "1", out)

    def test_no_route_answers_without_a_session(self):
        leaks = []
        for method, path in self._routes():
            if path in PUBLIC or path.startswith("/public/") or path.startswith("/menu"):
                continue
            status, _ = raw(method, self._fill(path), None, {} if method in ("POST", "PUT", "PATCH") else None)
            if status < 400:
                leaks.append((method, path, status))
        self.assertEqual(leaks, [], f"Routes answering without a session: {leaks}")

    def test_a_forged_token_is_refused(self):
        for path in ("/flights", "/sales?page=1", "/cash/alerts", "/users"):
            self.assertEqual(raw("GET", path, "forged-token-" + "a" * 40)[0], 401, path)

    def test_crew_cannot_reach_management_routes(self):
        crew = login(CREW[3])
        for method, path, body in (
                ("GET", "/users", None), ("GET", "/logs?page=1", None), ("GET", "/sales?page=1", None),
                ("GET", "/sales/flights", None), ("POST", "/exchange-rates/month", {"month": "2031-03", "rates": []}),
                ("PUT", "/report-forms/visibility", {"enabled": []}), ("POST", "/cash/alerts/1/fix", {"remarks": "xx"}),
                ("POST", "/cash/flights/1/approve", {}), ("GET", "/crew-ranking", None),
                ("POST", "/inventory/load", {"flight_id": 1, "lines": []}), ("GET", "/reports/sales-report", None),
                ("POST", "/sales-history/upload", None), ("PUT", "/sales/1", {"edit_remarks": "x"}),
                ("POST", "/users", {"employee_id": "X", "name": "X", "role": "admin", "password": "x"})):
            status, _ = raw(method, path, crew, body)
            self.assertIn(status, (401, 403, 422), (method, path, status))
            self.assertNotEqual(status, 200)

    def test_sql_in_parameters_is_data(self):
        token = login("MGT001")
        for path in ("/sales/flights?flight_number=%27%20OR%201%3D1--", "/cash/sheets?flight_number=%27%3BDROP%20TABLE%20users--",
                     "/flight-reports/trips?flight_number=%22%29%20OR%20%281%3D1"):
            status, out = raw("GET", path, token)
            self.assertEqual(status, 200, (path, out))
            self.assertEqual(out if isinstance(out, list) else out.get("items", []), [])
        self.assertEqual(raw("GET", "/users", login("ADMIN001"))[0], 200)   # the table is still there

    def test_crew_cannot_claim_another_crew_members_sale(self):
        # The seller is always the signed-in crew member, whatever the phone sends.
        crew = login(CREW[2])
        connection = get_connection()
        other = connection.execute("SELECT id FROM crew_members WHERE crew_code=?", (CREW[3],)).fetchone()["id"]
        connection.close()
        status, legs = call("POST", "/flights", "INV001", {"flight_number": "H9399", "flight_date": date.today().isoformat(),
                                                          "origin": "KTM", "destination": "BKK", "trip_type": "ONE_WAY"})
        if status != 200:
            self.skipTest(legs)
        leg = legs[0]
        call("POST", f"/trips/{leg['id']}/assign", "INV001", {"crew_accounts": CREW})
        product = max(call("GET", "/main-inventory", "INV001")[1], key=lambda p: p["quantity"])
        call("POST", "/inventory/load", "INV001", {"flight_id": leg["id"], "lines": [{"product_id": product["product_id"], "loaded_quantity": 3}]})
        call("PUT", f"/flights/{leg['id']}/pax-load", CREW[2], {"passengers": 100})
        status, out = raw("POST", "/sales/sync", crew, {"transactions": [{
            "order_ref": f"CLAIM-{leg['id']}-0001", "flight_id": leg["id"], "seat_number": "1A",
            "sold_by_crew_member_id": other, "lines": [{"product_id": product["product_id"], "quantity": 1}],
            "transaction_time": f"{date.today().isoformat()}T10:00:00"}]})
        self.assertEqual(status, 200, out)
        sale = call("GET", f"/sales?flight_id={leg['id']}&page=1", "MGT001")[1]["items"][0]
        self.assertEqual(sale["seller_code"], CREW[2])

    def test_security_headers(self):
        request = urllib.request.Request(f"{BASE}/health")
        with urllib.request.urlopen(request, timeout=10) as response:
            self.assertEqual(response.headers.get("X-Content-Type-Options"), "nosniff")
            self.assertEqual(response.headers.get("X-Frame-Options"), "DENY")


    def test_same_flight_number_twice_on_a_day(self):
        # 7.18: H9 can fly the same number twice on one date; each is its own sector.
        day = (date.today() + timedelta(days=40)).isoformat()
        body = {"flight_number": "H9777", "flight_date": day, "origin": "KTM", "destination": "DXB", "trip_type": "ROUND_TRIP"}
        status, first = call("POST", "/flights", "INV001", body)
        self.assertEqual(status, 200, first)
        status, second = call("POST", "/flights", "INV001", body)
        self.assertEqual(status, 200, second)
        ids = {l["id"] for l in first} | {l["id"] for l in second}
        self.assertEqual(len(ids), 4)
        trips = [t for t in call("GET", "/trips", "INV001")[1] if t["flight_date"] == day and "H9777" in t["flight_numbers"]]
        self.assertEqual(len(trips), 2)

if __name__ == "__main__":
    unittest.main()
