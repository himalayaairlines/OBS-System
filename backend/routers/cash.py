"""Cash (7.18): the floating cash and the cash sales collection of a sector.

The paper "Floating Cash Balance / Cash Sales Collection" sheet, one per
sector, with a block per crew member who carried cash:

  floating cash   opening balance by denomination (Inventory hands it out)
                  and closing balance (what came back)
  collection      NPR by denomination, plus foreign currency lines
                  (currency, amount, exchange rate, NPR value)
  totals          total collected, the crew member's commission, net cash,
                  and the grand total for the sector

Who may do what
  * any role with "cash" (crew, Inventory, Management, Admin) fills a part
    that has not been saved yet; finance only reads ("cash_view");
  * a crew member reaches only the sectors they are rostered on;
  * once a part is saved only the administrator may change it, with
    remarks; once the sheet is approved (Inventory, Management or Admin)
    the same applies to the whole sheet;
  * every save, change, approval and fix is in the sheet's history and in
    the audit log.

Reconciliation
  The sales recorded on the crew members' phones say what each of them
  should have collected, per currency. When every rostered crew member has
  uploaded (finished the sector) the saved collection is compared with that;
  a difference raises a notice everyone sees at the top of the app until it
  is corrected, or until the administrator marks it fixed (a system mistake).
  The notice stays in the sheet's history either way.
"""

import html
import json
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import HTMLResponse
from pydantic import BaseModel, Field

from database import COMMISSION_RATE, CREW_ROLES, get_connection
from paging import PageParam, PageSizeParam, paginate_list
from security import current_user, log_action, permissions_for, requires, validate_date

router = APIRouter(tags=["cash"])

DENOMINATIONS = (1000, 500, 100, 50, 20, 10, 5)
SECTIONS = ("float_open", "float_close", "collection")
SECTION_LABELS = {"float_open": "opening floating cash", "float_close": "closing floating cash",
                  "collection": "cash sales collection"}
TOLERANCE = 0.5          # NPR / currency units: anything above is a difference
# 7.19: one block per sector (not per crew member): one opening and one
# closing float for the whole crew, and one collection for every sale on the
# sector, whoever's phone recorded it. On a round trip the outbound sector is
# "Crew 1" and the return sector "Crew 2".
SECTOR = "SECTOR"

SCHEMA = """
CREATE TABLE IF NOT EXISTS cash_sheets (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    flight_id INTEGER NOT NULL UNIQUE REFERENCES flights(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'OPEN',
    approved_by TEXT, approved_at TEXT, approval_remarks TEXT,
    created_by TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS cash_sheet_crew (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sheet_id INTEGER NOT NULL REFERENCES cash_sheets(id) ON DELETE CASCADE,
    crew_account TEXT NOT NULL,
    crew_name TEXT NOT NULL,
    staff_no TEXT,
    float_open TEXT, float_open_by TEXT, float_open_at TEXT,
    float_close TEXT, float_close_by TEXT, float_close_at TEXT,
    npr_collect TEXT, fcy_collect TEXT, collection_by TEXT, collection_at TEXT,
    remarks TEXT,
    UNIQUE(sheet_id, crew_account)
);
CREATE TABLE IF NOT EXISTS cash_sheet_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sheet_id INTEGER NOT NULL REFERENCES cash_sheets(id) ON DELETE CASCADE,
    at TEXT NOT NULL, by TEXT NOT NULL, action TEXT NOT NULL,
    crew_account TEXT, detail TEXT, remarks TEXT
);
CREATE TABLE IF NOT EXISTS cash_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sheet_id INTEGER NOT NULL REFERENCES cash_sheets(id) ON DELETE CASCADE,
    flight_id INTEGER NOT NULL,
    crew_account TEXT NOT NULL,
    message TEXT NOT NULL,
    created_at TEXT NOT NULL,
    closed_at TEXT, closed_by TEXT, close_reason TEXT, close_remarks TEXT
);
CREATE INDEX IF NOT EXISTS idx_cash_alerts_open ON cash_alerts(closed_at);
-- 7.21: every crew member counts the cash of their own sales on their own
-- phone (also offline); the sector's collection is the sum of these counts.
CREATE TABLE IF NOT EXISTS cash_collections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sheet_id INTEGER NOT NULL REFERENCES cash_sheets(id) ON DELETE CASCADE,
    crew_account TEXT NOT NULL,
    crew_name TEXT,
    npr_collect TEXT, fcy_collect TEXT,
    saved_by TEXT, saved_at TEXT, remarks TEXT,
    UNIQUE(sheet_id, crew_account)
);
"""


def initialize_cash(connection):
    connection.executescript(SCHEMA)
    # 7.21: the notes given out as change, per denomination, on the closing count.
    cols = {r[1] for r in connection.execute("PRAGMA table_info(cash_sheet_crew)")}
    if "float_close_used" not in cols:
        connection.execute("ALTER TABLE cash_sheet_crew ADD COLUMN float_close_used TEXT")
    # 7.24: foreign currency kept in the float bag, and a float per cart.
    # 7.25: a remark under each opening and closing balance.
    for col in ("float_open_fcy", "float_close_fcy", "float_open_remarks", "float_close_remarks"):
        if col not in cols:
            connection.execute(f"ALTER TABLE cash_sheet_crew ADD COLUMN {col} TEXT")
    connection.execute(
        """CREATE TABLE IF NOT EXISTS cash_cart_floats (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               sheet_id INTEGER NOT NULL REFERENCES cash_sheets(id) ON DELETE CASCADE,
               cart INTEGER NOT NULL, section TEXT NOT NULL,
               denominations TEXT, fcy TEXT, used TEXT, remarks TEXT,
               saved_by TEXT, saved_at TEXT,
               UNIQUE(sheet_id, cart, section))""")
    connection.commit()


def _now():
    return datetime.now(timezone.utc).replace(microsecond=0).isoformat()


def _is_admin(user):
    return "users" in permissions_for(user["role"])


def _may_view(user):
    return bool(permissions_for(user["role"]) & {"cash", "cash_view"})


FLOAT_SECTIONS = ("float_open", "float_close")


def _may_float(user):
    """Inventory and the administrator enter the floating cash."""
    return "cash_float" in permissions_for(user["role"])


def _crew_fills(user):
    return _is_admin(user) or (user["role"] in CREW_ROLES and _may_fill(user))


def _may_section(user, section, flight=None):
    """7.19: Inventory enters the opening balance of the first sector before
    departure; the crew enter the closing balance after each sector. On the
    return sector the opening balance is what the crew have left from the
    first sector, so the crew enter it (Inventory may too). The administrator
    can do everything."""
    returning = bool(flight is not None and flight["direction"] == "RETURN")
    if section == "float_open":
        return _may_float(user) or (returning and _crew_fills(user))
    if section == "float_close":
        return _crew_fills(user)
    return _may_fill(user)


def _sees_float(user):
    """Everyone with the cash page sees the floating cash, except Finance."""
    return _may_fill(user)


def _may_fill(user):
    return "cash" in permissions_for(user["role"])


# --------------------------------------------------------------------------- #
# Reading
# --------------------------------------------------------------------------- #
def _flight(connection, flight_id):
    row = connection.execute("SELECT * FROM flights WHERE id=?", (flight_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Flight not found.")
    return row


def _rostered(connection, flight_id):
    return [r["crew_account"] for r in connection.execute(
        "SELECT crew_account FROM flight_assignments WHERE flight_id=? ORDER BY id", (flight_id,))]


def _assert_access(connection, flight, user, write=False):
    if not _may_view(user):
        raise HTTPException(status_code=403, detail="You do not have permission to perform this action.")
    if write and not _may_fill(user):
        raise HTTPException(status_code=403, detail="Finance reads the cash sheets but does not fill them.")
    if user["role"] in CREW_ROLES and user["employee_id"] not in _rostered(connection, flight["id"]):
        raise HTTPException(status_code=403, detail="You are not rostered on that sector.")


def _crew_list(connection, flight_id):
    """The crew on the sector: the duty group entered on board, else the roster."""
    rows = connection.execute(
        """SELECT m.name, m.crew_code FROM duty_groups d JOIN duty_group_members dm ON dm.duty_group_id=d.id
           JOIN crew_members m ON m.id=dm.crew_member_id WHERE d.flight_id=? ORDER BY m.name""", (flight_id,)).fetchall()
    if not rows:
        rows = connection.execute(
            """SELECT COALESCE(u.name, a.crew_account) AS name, COALESCE(m.crew_code, a.crew_account) AS crew_code
               FROM flight_assignments a LEFT JOIN users u ON u.employee_id=a.crew_account
               LEFT JOIN crew_members m ON m.id=u.crew_member_id WHERE a.flight_id=? ORDER BY a.id""", (flight_id,)).fetchall()
    return [{"name": r["name"], "crew_code": r["crew_code"]} for r in rows]


def _sector_label(flight):
    return f"{flight['flight_number']} {flight['origin']}-{flight['destination']}"


def _sheet(connection, flight_id, create_by=None):
    row = connection.execute("SELECT * FROM cash_sheets WHERE flight_id=?", (flight_id,)).fetchone()
    if row or not create_by:
        return row
    connection.execute("INSERT OR IGNORE INTO cash_sheets(flight_id,status,created_by,created_at) VALUES (?,?,?,?)",
                       (flight_id, "OPEN", create_by, _now()))
    return connection.execute("SELECT * FROM cash_sheets WHERE flight_id=?", (flight_id,)).fetchone()


def _loads(text, default):
    try:
        return json.loads(text) if text else default
    except ValueError:
        return default


def _deno_total(values: dict) -> float:
    return float(sum(int(k) * int(v or 0) for k, v in (values or {}).items() if str(k).isdigit()))


def _fcy_npr(lines) -> float:
    return round(sum(float(x.get("amount") or 0) * float(x.get("rate") or 0) for x in (lines or [])), 2)


def _float_total(row, section) -> float:
    """NPR notes plus any foreign currency in the float bag, in NPR (7.24)."""
    fcy_col = f"{section}_fcy"
    fcy = _loads(row[fcy_col], []) if fcy_col in row.keys() else []
    return round(_deno_total(_loads(row[section], {})) + _fcy_npr(fcy), 2)


def _trip_carts(connection, flight):
    """The carts loaded on this sector's trip ([] = one float for the sector)."""
    import carts as cart_book
    root = flight["linked_flight_id"] if flight["direction"] == "RETURN" and flight["linked_flight_id"] else flight["id"]
    return cart_book.loaded_carts(connection, root)


def _my_carts(connection, flight, user):
    """The carts this crew member sold from on the trip (7.24). Empty = not known yet (no sales).

    A crew member enters only the float of the cart they sell from; the other
    cart's opening and closing are the other crew member's. Inventory and the
    administrators are not limited.
    """
    if user["role"] not in CREW_ROLES or _is_admin(user):
        return set()
    root = flight["linked_flight_id"] if flight["direction"] == "RETURN" and flight["linked_flight_id"] else flight["id"]
    legs = [root] + [r[0] for r in connection.execute("SELECT id FROM flights WHERE linked_flight_id=?", (root,))]
    marks = ",".join("?" * len(legs))
    return {int(r[0]) for r in connection.execute(
        f"SELECT DISTINCT COALESCE(cart,1) FROM sales WHERE crew_id=? AND flight_id IN ({marks})",
        (user["employee_id"], *legs))}


def _check_my_cart(connection, flight, user, cart):
    mine = _my_carts(connection, flight, user)
    if mine and cart not in mine:
        own = " and ".join(f"Cart {c}" for c in sorted(mine))
        raise HTTPException(status_code=403,
                            detail=f"You sell from {own}. Cart {cart} is entered by the crew member using it.")


def _cart_floats(connection, sheet_id):
    out = {}
    if not sheet_id:
        return out
    for r in connection.execute("SELECT * FROM cash_cart_floats WHERE sheet_id=?", (sheet_id,)):
        den = _loads(r["denominations"], {})
        fcy = _loads(r["fcy"], [])
        out.setdefault(str(r["cart"]), {})[r["section"]] = {
            "denominations": den, "fcy": fcy, "used": _loads(r["used"], {}),
            "total": round(_deno_total(den) + _fcy_npr(fcy), 2), "npr_total": _deno_total(den), "fcy_npr": _fcy_npr(fcy),
            "saved": bool(r["saved_at"]), "by": r["saved_by"], "at": r["saved_at"], "remarks": r["remarks"]}
    return out


def _system_collection(connection, flight_id):
    """What the phones recorded, per crew login and currency (normal sales)."""
    out = {}
    for r in connection.execute(
            """SELECT 'SECTOR' AS crew_id, transaction_currency AS currency,
                      ROUND(SUM(transaction_currency_amount), 2) AS amount,
                      ROUND(SUM(npr_amount), 2) AS npr, COUNT(DISTINCT order_ref) AS transactions,
                      MAX(exchange_rate_to_npr) AS rate
               FROM sales WHERE flight_id=? AND sale_type='NORMAL'
               GROUP BY transaction_currency""", (flight_id,)):
        crew = out.setdefault(r["crew_id"], {"currencies": {}, "npr_value": 0.0, "transactions": 0})
        crew["currencies"][r["currency"] or "NPR"] = {
            "amount": float(r["amount"] or 0), "npr": float(r["npr"] or 0), "rate": float(r["rate"] or 1),
            "transactions": int(r["transactions"] or 0)}
        crew["npr_value"] += float(r["npr"] or 0)
        crew["transactions"] += int(r["transactions"] or 0)
    return out


def _auto_collection(connection, flight_id):
    """7.18: the cash each crew login took, built automatically from its sales
    and growing with every sale that syncs: per currency and exchange rate,
    the amount in that currency and its NPR value (amount x rate, as on the
    paper sheet). Normal sales only; complementary items take no money."""
    out = {}
    for r in connection.execute(
            """SELECT 'SECTOR' AS crew_id, COALESCE(transaction_currency, 'NPR') AS currency,
                      ROUND(COALESCE(exchange_rate_to_npr, 1), 6) AS rate,
                      ROUND(SUM(transaction_currency_amount), 2) AS amount,
                      COUNT(DISTINCT order_ref) AS transactions
               FROM sales WHERE flight_id=? AND sale_type='NORMAL'
               GROUP BY currency, rate
               ORDER BY CASE currency WHEN 'NPR' THEN 0 ELSE 1 END, currency""", (flight_id,)):
        crew = out.setdefault(r["crew_id"], {"lines": [], "total_npr": 0.0, "transactions": 0})
        rate = 1.0 if r["currency"] == "NPR" else float(r["rate"] or 1)
        amount = float(r["amount"] or 0)
        npr_value = round(amount * rate, 2)
        crew["lines"].append({"currency": r["currency"], "amount": amount, "rate": rate, "npr": npr_value,
                              "transactions": int(r["transactions"] or 0)})
        crew["total_npr"] = round(crew["total_npr"] + npr_value, 2)
        crew["transactions"] += int(r["transactions"] or 0)
    return out


EMPTY_AUTO = {"lines": [], "total_npr": 0.0, "transactions": 0}


def _auto_by_crew(connection, flight_id):
    """7.21: the cash each crew login took on the sector, from its own sales."""
    out = {}
    for r in connection.execute(
            """SELECT crew_id, COALESCE(transaction_currency, 'NPR') AS currency,
                      ROUND(COALESCE(exchange_rate_to_npr, 1), 6) AS rate,
                      ROUND(SUM(transaction_currency_amount), 2) AS amount,
                      COUNT(DISTINCT order_ref) AS transactions
               FROM sales WHERE flight_id=? AND sale_type='NORMAL'
               GROUP BY crew_id, currency, rate
               ORDER BY crew_id, CASE currency WHEN 'NPR' THEN 0 ELSE 1 END, currency""", (flight_id,)):
        crew = out.setdefault(r["crew_id"], {"lines": [], "total_npr": 0.0, "transactions": 0})
        rate = 1.0 if r["currency"] == "NPR" else float(r["rate"] or 1)
        amount = float(r["amount"] or 0)
        crew["lines"].append({"currency": r["currency"], "amount": amount, "rate": rate, "npr": round(amount * rate, 2),
                              "transactions": int(r["transactions"] or 0)})
        crew["total_npr"] = round(crew["total_npr"] + amount * rate, 2)
        crew["transactions"] += int(r["transactions"] or 0)
    return out


def _counted(npr_text, fcy_text):
    npr = _loads(npr_text, {})
    fcy = _loads(fcy_text, [])
    npr_total = _deno_total(npr)
    fcy_npr = round(sum(float(x.get("amount") or 0) * float(x.get("rate") or 0) for x in fcy), 2)
    return npr, fcy, npr_total, fcy_npr


def _collection_state(connection, sheet, flight_id):
    """The crew's counts, who sold on the sector, and whether every one who
    sold has counted (only then is the sector's cash compared with the sales)."""
    rows = [dict(r) for r in connection.execute(
        "SELECT * FROM cash_collections WHERE sheet_id=? ORDER BY id", (sheet["id"],))] if sheet else []
    sellers = [r["crew_id"] for r in connection.execute(
        "SELECT DISTINCT crew_id FROM sales WHERE flight_id=? AND sale_type='NORMAL' ORDER BY crew_id", (flight_id,))]
    counted = {r["crew_account"] for r in rows}
    waiting = [a for a in sellers if a not in counted]
    return rows, sellers, waiting, bool(rows) and not waiting


def _names(connection, accounts):
    if not accounts:
        return {}
    marks = ",".join("?" * len(accounts))
    return {r["employee_id"]: r["name"] for r in connection.execute(
        f"SELECT employee_id, name FROM users WHERE employee_id IN ({marks})", list(accounts))}


def _aggregate(connection, sheet, flight):
    """The sector's collection = the sum of every crew member's count."""
    rows = [dict(r) for r in connection.execute("SELECT * FROM cash_collections WHERE sheet_id=? ORDER BY id", (sheet["id"],))]
    notes, fcy = {}, {}
    for r in rows:
        for d, q in _loads(r["npr_collect"], {}).items():
            notes[d] = notes.get(d, 0) + int(q or 0)
        for x in _loads(r["fcy_collect"], []):
            key = (x.get("currency"), round(float(x.get("rate") or 0), 6))
            line = fcy.setdefault(key, {"currency": key[0], "deno": None, "qty": None, "amount": 0.0, "rate": key[1], "npr": 0.0})
            line["amount"] = round(line["amount"] + float(x.get("amount") or 0), 2)
            line["npr"] = round(line["amount"] * key[1], 2)
    latest = max((r["saved_at"] or "" for r in rows), default=None) or None
    by = ", ".join(dict.fromkeys(r["crew_account"] for r in rows)) or None
    row = connection.execute("SELECT id FROM cash_sheet_crew WHERE sheet_id=? AND crew_account=?", (sheet["id"], SECTOR)).fetchone()
    if not row:
        connection.execute("INSERT INTO cash_sheet_crew(sheet_id,crew_account,crew_name,staff_no) VALUES (?,?,?,?)",
                           (sheet["id"], SECTOR, _sector_label(flight)[:80], SECTOR))
    connection.execute(
        "UPDATE cash_sheet_crew SET npr_collect=?, fcy_collect=?, collection_by=?, collection_at=? WHERE sheet_id=? AND crew_account=?",
        (json.dumps(notes) if rows else None, json.dumps(list(fcy.values())) if rows else None, by, latest if rows else None,
         sheet["id"], SECTOR))


def _commission_by_account(connection, flight_id):
    """7.19: the sector's commission (pool + combos), under the one SECTOR block."""
    from routers.analytics import sector_commission
    data = sector_commission(connection, flight_id)
    return {SECTOR: round(float(data["total_commission_npr"] or 0), 2)}, data


def _commission_by_login(connection, flight_id):  # kept for reference (7.18)
    from routers.analytics import sector_commission
    data = sector_commission(connection, flight_id)
    by_member = {m["crew_member_id"]: m["total_npr"] for m in data["members"]}
    out = {}
    for r in connection.execute(
            "SELECT employee_id, crew_member_id FROM users WHERE crew_member_id IS NOT NULL"):
        if r["crew_member_id"] in by_member:
            out[r["employee_id"]] = by_member[r["crew_member_id"]]
    return out, data


def _all_uploaded(connection, flight):
    """Every rostered crew member has finished the sector on the server (their
    finish arrives after their sales), or the sector is closed."""
    if flight["status"] != "OPEN":
        return True
    rostered = _rostered(connection, flight["id"])
    if not rostered:
        return False
    done = {r["device"] for r in connection.execute(
        "SELECT device FROM trip_device_state WHERE flight_id=? AND finished_at IS NOT NULL", (flight["id"],))}
    return all(a in done for a in rostered)


def _block(row, system, commission, flight_status, sheet_status, user, flight=None):
    float_open = _loads(row["float_open"], {})
    float_close = _loads(row["float_close"], {})
    npr = _loads(row["npr_collect"], {})
    fcy = _loads(row["fcy_collect"], [])
    fcy_npr = round(sum(float(x.get("amount") or 0) * float(x.get("rate") or 0) for x in fcy), 2)
    collected = round(_deno_total(npr) + fcy_npr, 2)
    sys_crew = system.get(row["crew_account"], {"currencies": {}, "npr_value": 0.0, "transactions": 0})
    comm = round(float(commission.get(row["crew_account"], 0.0)), 2)
    saved = {"float_open": bool(row["float_open_at"]), "float_close": bool(row["float_close_at"]),
             "collection": bool(row["collection_at"])}
    admin = _is_admin(user)
    approved = sheet_status == "APPROVED"
    editable = {s: (admin or (not saved[s] and not approved)) and _may_fill(user) for s in SECTIONS}
    # Opening balance: Inventory; closing balance: the crew (7.19).
    for s in FLOAT_SECTIONS:
        editable[s] = editable[s] and _may_section(user, s, flight)
    # 7.25: who may write the remark under a balance (also once it is saved).
    remarks_editable = {s: bool((admin or not approved) and _may_fill(user) and _may_section(user, s, flight))
                        for s in FLOAT_SECTIONS}
    return {
        "remarks_editable": remarks_editable,
        "id": row["id"], "crew_account": row["crew_account"], "crew_name": row["crew_name"],
        "staff_no": row["staff_no"], "remarks": row["remarks"],
        "float_open": float_open, "float_open_total": _float_total(row, "float_open"),
        "float_open_fcy": _loads(row["float_open_fcy"] if "float_open_fcy" in row.keys() else None, []),
        "float_close_fcy": _loads(row["float_close_fcy"] if "float_close_fcy" in row.keys() else None, []),
        "float_open_by": row["float_open_by"], "float_open_at": row["float_open_at"],
        "float_close": float_close, "float_close_total": _float_total(row, "float_close"),
        "float_close_used": _loads(row["float_close_used"] if "float_close_used" in row.keys() else None, {}),
        "float_close_by": row["float_close_by"], "float_close_at": row["float_close_at"],
        "float_open_remarks": row["float_open_remarks"] if "float_open_remarks" in row.keys() else None,
        "float_close_remarks": row["float_close_remarks"] if "float_close_remarks" in row.keys() else None,
        "npr_collect": npr, "npr_total": _deno_total(npr), "fcy_collect": fcy, "fcy_npr_total": fcy_npr,
        "collection_by": row["collection_by"], "collection_at": row["collection_at"],
        "total_collected": collected, "commission": comm, "net_cash": round(collected - comm, 2),
        "saved": saved, "editable": editable,
        "system": sys_crew,
        "system_suggestion": {
            "fcy": [{"currency": c, "amount": v["amount"], "rate": v["rate"]}
                    for c, v in sys_crew["currencies"].items() if c != "NPR"],
            "npr_total": sys_crew["currencies"].get("NPR", {}).get("amount", 0.0),
        },
    }


def _differences(block):
    """Saved collection against the phones' record, currency by currency."""
    if not block["saved"]["collection"]:
        return []
    entered = {"NPR": block["npr_total"]}
    for x in block["fcy_collect"]:
        code = str(x.get("currency") or "").upper()
        entered[code] = entered.get(code, 0.0) + float(x.get("amount") or 0)
    system = {c: v["amount"] for c, v in block["system"]["currencies"].items()}
    out = []
    for code in sorted(set(entered) | set(system)):
        a, b = round(entered.get(code, 0.0), 2), round(system.get(code, 0.0), 2)
        if abs(a - b) > TOLERANCE:
            out.append({"currency": code, "entered": a, "system": b, "difference": round(a - b, 2)})
    return out


def _reconcile(b) -> dict:
    """Cash reconcile of one sector, as an accountant's cash statement (7.21):

        Opening float (O)
      - Closing float (F)                 = float paid out as change
      + Sales (S, NPR value of every currency taken)
      - Moved to the next sector's float (T = next opening - this closing)
      = Expected cash sales collection (E)
        Cash sales collection counted (K);  K - E = over (+) / short (-)

    The cash on hand at the end is O + S. It ends up in three places: the
    float bag (F), the sales cash (K) and, on a round trip, the notes taken
    from the sales cash to make the return crew's float up again (T).
    Over the whole trip T cancels out: Inventory's float out (O1) - float
    back (F2) + all sales = all cash collected."""
    opening = float(b.get("float_open_total") or 0)
    closing = float(b.get("float_close_total") or 0)
    float_difference = round(opening - closing, 2)
    sales_npr = round(float((b.get("auto") or {}).get("total_npr") or 0), 2)
    transfer = b.get("transfer_out")
    transfer_out = round(float(transfer or 0), 2)
    expected = round(float_difference + sales_npr - transfer_out, 2)
    collected = round(float(b.get("total_collected") or 0), 2)
    difference = round(collected - expected, 2)
    saved = b.get("saved") or {}
    counted = bool(saved.get("collection"))
    floats = bool(saved.get("float_open")) and bool(saved.get("float_close"))
    if not counted and b.get("waiting_count_from"):
        status, reason = "pending", ("Waiting for the cash count of: "
                                     + ", ".join(w["crew_name"] for w in b["waiting_count_from"]) + ".")
    elif not counted:
        status, reason = "pending", "The cash sales collection has not been counted and saved yet."
    elif not floats:
        status, reason = "pending", "The opening and closing floating cash are not both saved yet."
    elif b.get("has_next_leg") and transfer is None:
        status, reason = "pending", "Waiting for Crew 2's opening balance (the float handed over for the return sector)."
    elif abs(difference) <= TOLERANCE:
        status, reason = "match", "Matches."
    else:
        status = "mismatch"
        reason = (f"The cash collected is NPR {abs(difference):,.2f} "
                  f"{'more' if difference > 0 else 'less'} than expected.")
    # 7.24: the same statement, currency by currency. NPR carries the float;
    # each foreign currency should come back exactly as it was taken (AED 100
    # sold -> AED 100 handed in), whatever its NPR value.
    sold, rates = {}, {}
    for line in (b.get("auto") or {}).get("lines") or []:
        cur = line.get("currency") or "NPR"
        sold[cur] = sold.get(cur, 0.0) + float(line.get("amount") or 0)
        rates.setdefault(cur, float(line.get("rate") or 1))
    counted_cur = {"NPR": float(b.get("npr_total") if b.get("npr_total") is not None else _deno_total(b.get("npr_collect") or {}))} if counted else {}
    if counted:
        for x in b.get("fcy_collect") or []:
            cur = (x.get("currency") or "").upper()
            if cur:
                counted_cur[cur] = counted_cur.get(cur, 0.0) + float(x.get("amount") or 0)
                rates.setdefault(cur, float(x.get("rate") or 0))
    # Foreign currency kept in the float bag is that currency's, not NPR's.
    float_fcy = {}
    for sign, key in ((1, "float_open_fcy"), (-1, "float_close_fcy")):
        for x in b.get(key) or []:
            cur = (x.get("currency") or "").upper()
            if cur:
                float_fcy[cur] = float_fcy.get(cur, 0.0) + sign * float(x.get("amount") or 0)
                rates.setdefault(cur, float(x.get("rate") or 0))
    float_fcy_npr = sum(v * rates.get(c, 0.0) for c, v in float_fcy.items())
    by_currency = []
    for cur in ["NPR"] + sorted(c for c in set(sold) | set(counted_cur) | set(float_fcy) if c != "NPR"):
        s_amt = round(sold.get(cur, 0.0), 2)
        exp = (round(float_difference - float_fcy_npr + s_amt - transfer_out, 2) if cur == "NPR"
               else round(s_amt + float_fcy.get(cur, 0.0), 2))
        got = round(counted_cur.get(cur, 0.0), 2) if counted else None
        diff = round(got - exp, 2) if got is not None else None
        rate = 1.0 if cur == "NPR" else rates.get(cur, 0.0)
        by_currency.append({"currency": cur, "sold": s_amt, "expected": exp, "counted": got, "difference": diff,
                            "rate": rate, "difference_npr": round(diff * rate, 2) if diff is not None else None})
    return {"opening": opening if saved.get("float_open") else None,
            "closing": closing if saved.get("float_close") else None,
            "float_difference": float_difference if floats else None, "sales_npr": sales_npr,
            "transfer_out": transfer_out if transfer is not None else None, "expected": expected,
            "collected": collected, "difference": difference, "status": status, "reason": reason,
            "by_currency": by_currency}


def _render(connection, flight, user):
    sheet = _sheet(connection, flight["id"])
    system = _system_collection(connection, flight["id"])
    commission, comm_data = _commission_by_account(connection, flight["id"])
    rows = connection.execute("SELECT * FROM cash_sheet_crew WHERE sheet_id=? AND crew_account=? ORDER BY id",
                              (sheet["id"], SECTOR)).fetchall() if sheet else []
    status = sheet["status"] if sheet else "OPEN"
    blocks = [_block(r, system, commission, flight["status"], status, user, flight) for r in rows]
    # 7.19: one block for the sector; until something is saved it is offered empty.
    have = {b["crew_account"] for b in blocks}
    crew = _crew_list(connection, flight["id"])
    crew_text = ", ".join(f"{c['name']} ({c['crew_code']})" for c in crew) or "crew not entered yet"
    pending = [] if have else [{"crew_account": SECTOR, "crew_name": _sector_label(flight), "staff_no": SECTOR}]
    for b in blocks + pending:
        b["crew_name"] = _sector_label(flight)
        b["crew_list"] = crew
        b["crew_text"] = crew_text
        b["sector"] = {"flight_id": flight["id"], "direction": flight["direction"], "origin": flight["origin"],
                       "destination": flight["destination"]}
    # 7.21: every crew member's own count; the sector adds them up.
    contrib_rows, sellers, waiting, complete = _collection_state(connection, sheet, flight["id"])
    by_crew = _auto_by_crew(connection, flight["id"])
    names = _names(connection, set(sellers) | {r["crew_account"] for r in contrib_rows} | set(_rostered(connection, flight["id"])))
    contributions = []
    for r in contrib_rows:
        npr, fcy, npr_total, fcy_npr = _counted(r["npr_collect"], r["fcy_collect"])
        mine_auto = by_crew.get(r["crew_account"], EMPTY_AUTO)
        contributions.append({
            "crew_account": r["crew_account"], "crew_name": r["crew_name"] or names.get(r["crew_account"]) or r["crew_account"],
            "npr_collect": npr, "npr_total": npr_total, "fcy_collect": fcy, "fcy_npr_total": fcy_npr,
            "total": round(npr_total + fcy_npr, 2), "auto": mine_auto,
            "difference": round(npr_total + fcy_npr - mine_auto["total_npr"], 2),
            "saved_by": r["saved_by"], "saved_at": r["saved_at"], "remarks": r["remarks"],
        })
    approved_sheet = status == "APPROVED"
    me = user["employee_id"]
    crew_view = user["role"] in CREW_ROLES
    expected = []
    for a in dict.fromkeys(list(sellers) + [c["crew_account"] for c in contributions]
                           + ([me] if crew_view else [])):
        expected.append({"crew_account": a, "crew_name": names.get(a) or a, "auto": by_crew.get(a, EMPTY_AUTO),
                         "counted": any(c["crew_account"] == a for c in contributions)})
    for b in blocks + pending:
        b["contributions"] = contributions
        b["expected_counts"] = expected
        b["waiting_count_from"] = [{"crew_account": a, "crew_name": names.get(a) or a} for a in waiting]
        b["collection_complete"] = complete
        b["my_count"] = next((c for c in contributions if c["crew_account"] == me), None)
        b["may_count"] = bool(_may_section(user, "collection", flight)) and (not approved_sheet or _is_admin(user))
    uploaded = _all_uploaded(connection, flight)
    auto = _auto_collection(connection, flight["id"])
    for b in blocks:
        b["auto"] = auto.get(b["crew_account"], EMPTY_AUTO)
        # Until every crew member who sold has counted, the sector is not compared.
        if not complete:
            b["saved"] = {**b["saved"], "collection": False}
        b["differences"] = _differences(b) if uploaded and complete else []
        # Until the cash is counted and saved, the collection is what the
        # sales say, and it keeps growing as the phones sync.
        b["collected_from"] = "counted" if b["saved"]["collection"] else "sales"
        if not b["saved"]["collection"]:
            b["total_collected"] = b["auto"]["total_npr"]
            b["net_cash"] = round(b["total_collected"] - b["commission"], 2)
    for p in pending:
        p["auto"] = auto.get(p["crew_account"], EMPTY_AUTO)
        p["commission"] = round(float(commission.get(p["crew_account"], 0.0)), 2)
        p["total_collected"] = p["auto"]["total_npr"]
        p["net_cash"] = round(p["total_collected"] - p["commission"], 2)
        p["collected_from"] = "sales"
    # 7.21: the float handed from Crew 1 (outbound) to Crew 2 (return): the
    # return crew's opening = Crew 1's closing + notes taken from the sales cash.
    next_leg = None
    if flight["direction"] != "RETURN":
        next_leg = connection.execute(
            "SELECT id FROM flights WHERE linked_flight_id=? AND direction='RETURN' ORDER BY id LIMIT 1", (flight["id"],)).fetchone()
    next_open = None
    if next_leg:
        r2 = connection.execute(
            """SELECT b.* FROM cash_sheets c JOIN cash_sheet_crew b ON b.sheet_id=c.id
               WHERE c.flight_id=? AND b.crew_account=?""", (next_leg["id"], SECTOR)).fetchone()
        if r2 and r2["float_open_at"]:
            next_open = _float_total(r2, "float_open")
    prev_open = prev_close = None
    if flight["direction"] == "RETURN" and flight["linked_flight_id"]:
        r1 = connection.execute(
            """SELECT b.* FROM cash_sheets c
               JOIN cash_sheet_crew b ON b.sheet_id=c.id WHERE c.flight_id=? AND b.crew_account=?""",
            (flight["linked_flight_id"], SECTOR)).fetchone()
        if r1 and r1["float_open_at"]:
            prev_open = _float_total(r1, "float_open")
        if r1 and r1["float_close_at"]:
            prev_close = _float_total(r1, "float_close")
    for b in blocks + pending:
        b["has_next_leg"] = bool(next_leg)
        closing_saved = bool((b.get("saved") or {}).get("float_close"))
        b["transfer_out"] = (round(next_open - float(b.get("float_close_total") or 0), 2)
                             if next_leg and next_open is not None and closing_saved else None)
        b["previous_opening_total"] = prev_open
        b["previous_closing_total"] = prev_close
        b["transfer_in"] = (round(float(b.get("float_open_total") or 0) - prev_close, 2)
                            if prev_close is not None and (b.get("saved") or {}).get("float_open") else None)
    # 7.24: one float per cart, and the sales, commission and net of each cart.
    carts = _trip_carts(connection, flight)
    cart_floats = _cart_floats(connection, sheet["id"] if sheet else None)
    prev_cart_floats = {}
    if flight["direction"] == "RETURN" and flight["linked_flight_id"]:
        prev_sheet = connection.execute("SELECT id FROM cash_sheets WHERE flight_id=?", (flight["linked_flight_id"],)).fetchone()
        prev_cart_floats = _cart_floats(connection, prev_sheet["id"] if prev_sheet else None)
    admin = _is_admin(user)
    mine = _my_carts(connection, flight, user)
    for b in blocks + pending:
        b["carts"] = carts
        b["my_carts"] = sorted(mine)
        b["cart_floats"] = {}
        for c in carts:
            per = {}
            for sec in FLOAT_SECTIONS:
                cell = (cart_floats.get(str(c)) or {}).get(sec) or {
                    "denominations": {}, "fcy": [], "used": {}, "total": 0.0, "npr_total": 0.0, "fcy_npr": 0.0,
                    "saved": False, "by": None, "at": None, "remarks": None}
                cell = dict(cell)
                cell["editable"] = bool((admin or (not cell["saved"] and status != "APPROVED"))
                                        and _may_fill(user) and _may_section(user, sec, flight))
                cell["remarks_editable"] = bool((admin or status != "APPROVED") and _may_fill(user) and _may_section(user, sec, flight))
                if mine and c not in mine:
                    cell["editable"] = cell["remarks_editable"] = False
                    cell["other_crew"] = True
                per[sec] = cell
            prev = (prev_cart_floats.get(str(c)) or {})
            per["previous_opening_total"] = (prev.get("float_open") or {}).get("total") if (prev.get("float_open") or {}).get("saved") else None
            per["previous_closing_total"] = (prev.get("float_close") or {}).get("total") if (prev.get("float_close") or {}).get("saved") else None
            per["suggest_open"] = (prev.get("float_close") or {}).get("denominations") if (prev.get("float_close") or {}).get("saved") else None
            b["cart_floats"][str(c)] = per
    by_cart = []
    # The sector's commission (pool + combos) shared out by each cart's sales.
    sector_comm = float(commission.get(SECTOR, 0.0))
    sector_rev = float(connection.execute(
        "SELECT COALESCE(SUM(npr_amount),0) FROM sales WHERE flight_id=? AND sale_type='NORMAL'", (flight["id"],)).fetchone()[0] or 0)
    for r in connection.execute(
            """SELECT COALESCE(cart, 1) AS cart, ROUND(SUM(npr_amount), 2) AS revenue, COUNT(DISTINCT order_ref) AS tx
               FROM sales WHERE flight_id=? AND sale_type='NORMAL' GROUP BY COALESCE(cart, 1) ORDER BY 1""", (flight["id"],)):
        rev = float(r["revenue"] or 0)
        by_cart.append({"cart": int(r["cart"]), "sales_npr": round(rev, 2), "transactions": int(r["tx"] or 0),
                        "commission": round(sector_comm * rev / sector_rev, 2) if sector_rev else 0.0})
        by_cart[-1]["net"] = round(rev - by_cart[-1]["commission"], 2)
    for c in carts:
        if not any(x["cart"] == c for x in by_cart):
            by_cart.append({"cart": c, "sales_npr": 0.0, "transactions": 0, "commission": 0.0, "net": 0.0})
    by_cart.sort(key=lambda x: x["cart"])
    used_carts = connection.execute(
        "SELECT 1 FROM sales WHERE flight_id=? AND cart IS NOT NULL LIMIT 1", (flight["id"],)).fetchone() is not None
    # 7.19: cash reconcile, per crew. (Opening - closing floating cash) is the
    # float paid out as change; add the sales (every currency at the finance
    # rate, in NPR) and the result must equal the cash sales collection.
    for b in blocks + pending:
        b["reconcile"] = _reconcile(b)
    # Crew who sold but have no block are part of the reconciliation too.
    unblocked = [{"crew_account": a, **v} for a, v in system.items() if a not in have]
    recs = [b["reconcile"] for b in blocks + pending]
    reconcile_total = {
        "float_difference": round(sum(r["float_difference"] or 0 for r in recs), 2),
        "sales_npr": round(sum(r["sales_npr"] for r in recs), 2),
        "transfer_out": round(sum(r["transfer_out"] or 0 for r in recs), 2),
        "expected": round(sum(r["expected"] for r in recs), 2),
        "collected": round(sum(r["collected"] for r in recs), 2),
    }
    reconcile_total["difference"] = round(reconcile_total["collected"] - reconcile_total["expected"], 2)
    reconcile_total["status"] = ("pending" if any(r["status"] == "pending" for r in recs) or not recs
                                 else "match" if abs(reconcile_total["difference"]) <= TOLERANCE and
                                 all(r["status"] == "match" for r in recs) else "mismatch")
    totals = {
        "reconcile": reconcile_total,
        "float_open": sum(b["float_open_total"] for b in blocks),
        "float_close": sum(b["float_close_total"] for b in blocks),
        "collected": round(sum(b["total_collected"] for b in blocks + pending), 2),
        "commission": round(sum(b["commission"] for b in blocks + pending), 2),
        "net_cash": round(sum(b["net_cash"] for b in blocks + pending), 2),
        "system_npr_value": round(sum(v["npr_value"] for v in system.values()), 2),
        "sector_commission": comm_data["total_commission_npr"],
    }
    events = [dict(r) for r in connection.execute(
        "SELECT * FROM cash_sheet_events WHERE sheet_id=? ORDER BY id DESC", (sheet["id"],))] if sheet else []
    sees_float = _sees_float(user)
    if not sees_float:
        # Finance sees the collection, not the floating cash.
        for b in blocks:
            for key in ("float_open", "float_close"):
                b[key], b[f"{key}_total"], b[f"{key}_by"], b[f"{key}_at"] = {}, 0, None, None
            b["saved"] = {**b["saved"], "float_open": False, "float_close": False}
            # Finance sees whether the cash reconciles, not the float behind it.
            b["reconcile"] = {**b["reconcile"], "opening": None, "closing": None, "float_difference": None, "expected": None,
                              "difference": None, "transfer_out": None}
            for key in ("transfer_out", "transfer_in", "previous_opening_total", "previous_closing_total", "float_close_used"):
                b[key] = None
            b["cart_floats"] = {}
        for p in pending:
            p["reconcile"] = {**p["reconcile"], "opening": None, "closing": None, "float_difference": None, "expected": None,
                              "difference": None, "transfer_out": None}
            for key in ("transfer_out", "transfer_in", "previous_opening_total", "previous_closing_total"):
                p[key] = None
        totals["float_open"] = totals["float_close"] = 0
        totals["reconcile"] = {**totals["reconcile"], "float_difference": None, "expected": None, "difference": None,
                               "transfer_out": None}
        events = [e for e in events if not any(f'"section": "{s}"' in (e.get("detail") or "") for s in FLOAT_SECTIONS)]
    alerts = [dict(r) for r in connection.execute(
        "SELECT * FROM cash_alerts WHERE sheet_id=? ORDER BY id DESC", (sheet["id"],))] if sheet else []
    # 7.19: the return sector opens with what was left after the first one.
    opening_from_previous = None
    if flight["direction"] == "RETURN" and flight["linked_flight_id"] and sees_float:
        prev = connection.execute(
            """SELECT b.float_close, b.float_close_at FROM cash_sheets c JOIN cash_sheet_crew b ON b.sheet_id=c.id
               WHERE c.flight_id=? AND b.crew_account=?""", (flight["linked_flight_id"], SECTOR)).fetchone()
        if prev and prev["float_close_at"]:
            opening_from_previous = _loads(prev["float_close"], {})
    perms = permissions_for(user["role"])
    # 7.19: a return trip is one cash sheet on screen: Crew 1 = outbound leg,
    # Crew 2 = return leg. Each leg keeps its own record.
    root = flight["linked_flight_id"] if flight["direction"] == "RETURN" and flight["linked_flight_id"] else flight["id"]
    trip_legs = [dict(r) for r in connection.execute(
        "SELECT id, flight_number, flight_date, origin, destination, direction FROM flights "
        "WHERE id=? OR (linked_flight_id=? AND direction='RETURN') "
        "ORDER BY CASE direction WHEN 'RETURN' THEN 1 ELSE 0 END, id", (root, root))]
    return {
        "trip_legs": trip_legs,
        "flight": {k: flight[k] for k in ("id", "flight_number", "flight_date", "origin", "destination", "direction",
                                          "trip_type", "status")},
        "sheet_id": sheet["id"] if sheet else None, "sn": sheet["id"] if sheet else None,
        "status": status,
        "approved_by": sheet["approved_by"] if sheet else None, "approved_at": sheet["approved_at"] if sheet else None,
        "approval_remarks": sheet["approval_remarks"] if sheet else None,
        "denominations": list(DENOMINATIONS), "commission_rate": COMMISSION_RATE,
        "blocks": blocks, "pending_crew": pending, "unblocked_sales": unblocked,
        "all_uploaded": uploaded, "waiting_for": [] if uploaded else [
            a for a in _rostered(connection, flight["id"]) if a not in {r["device"] for r in connection.execute(
                "SELECT device FROM trip_device_state WHERE flight_id=? AND finished_at IS NOT NULL", (flight["id"],))}],
        "totals": totals, "events": events, "alerts": alerts,
        "may_fill": _may_fill(user), "may_float": _may_float(user),
        "may_section": {x: _may_section(user, x, flight) for x in SECTIONS},
        "opening_from_previous": opening_from_previous, "sees_float": sees_float,
        "may_approve": "cash_approve" in perms and status != "APPROVED",
        # 7.25: per cart whenever the trip used carts, by its loads or by its sales.
        "carts": carts, "by_cart": by_cart if (carts or used_carts) else [],
        "is_admin": _is_admin(user),
    }


def reconcile(connection, flight, by="system"):
    """Open or close the difference notices of a sector. Commits."""
    sheet = _sheet(connection, flight["id"])
    if not sheet or not _all_uploaded(connection, flight):
        return
    system = _system_collection(connection, flight["id"])
    commission, _ = _commission_by_account(connection, flight["id"])
    fake_user = {"role": "admin", "employee_id": by}
    complete = _collection_state(connection, sheet, flight["id"])[3]
    for row in connection.execute("SELECT * FROM cash_sheet_crew WHERE sheet_id=? AND crew_account=?",
                                  (sheet["id"], SECTOR)).fetchall():
        block = _block(row, system, commission, flight["status"], sheet["status"], fake_user)
        diffs = _differences(block) if complete else []
        open_alert = connection.execute(
            "SELECT * FROM cash_alerts WHERE sheet_id=? AND crew_account=? AND closed_at IS NULL",
            (sheet["id"], row["crew_account"])).fetchone()
        if diffs:
            parts = "; ".join(f"{d['currency']} entered {d['entered']:g}, phones recorded {d['system']:g}"
                              for d in diffs)
            message = (f"Cash for {flight['flight_number']} {flight['origin']}-{flight['destination']} "
                       f"{flight['flight_date']} does not match the sales: {parts}.")
            if open_alert:
                if open_alert["message"] != message:
                    connection.execute("UPDATE cash_alerts SET message=? WHERE id=?", (message, open_alert["id"]))
            else:
                # A notice the administrator already marked fixed is not raised
                # again for the very same figures.
                fixed = connection.execute(
                    "SELECT 1 FROM cash_alerts WHERE sheet_id=? AND crew_account=? AND message=? "
                    "AND close_reason='FIXED'", (sheet["id"], row["crew_account"], message)).fetchone()
                if not fixed:
                    connection.execute(
                        "INSERT INTO cash_alerts(sheet_id,flight_id,crew_account,message,created_at) VALUES (?,?,?,?,?)",
                        (sheet["id"], flight["id"], row["crew_account"], message, _now()))
                    _event(connection, sheet["id"], "system", "MISMATCH", row["crew_account"], {"differences": diffs})
        elif open_alert:
            connection.execute(
                "UPDATE cash_alerts SET closed_at=?, closed_by='system', close_reason='MATCHED' WHERE id=?",
                (_now(), open_alert["id"]))
            _event(connection, sheet["id"], "system", "MATCHED", row["crew_account"], None)
    connection.commit()


def _event(connection, sheet_id, by, action, crew_account=None, detail=None, remarks=None):
    connection.execute(
        "INSERT INTO cash_sheet_events(sheet_id,at,by,action,crew_account,detail,remarks) VALUES (?,?,?,?,?,?,?)",
        (sheet_id, _now(), by, action, crew_account,
         json.dumps(detail, ensure_ascii=False) if detail is not None else None, remarks))


@router.get("/cash/sheets")
def list_sheets(date: str | None = None, date_to: str | None = None, flight_number: str | None = None,
                status: str | None = None, page: int | None = PageParam, page_size: int = PageSizeParam,
                user: dict = Depends(current_user)):
    """Sectors with their cash sheet state, newest first. Crew: their own sectors."""
    if not _may_view(user):
        raise HTTPException(status_code=403, detail="You do not have permission to perform this action.")
    conditions, params = [], []
    if date:
        conditions.append("f.flight_date >= ?" if date_to else "f.flight_date = ?")
        params.append(validate_date(date, "date"))
    if date_to:
        conditions.append("f.flight_date <= ?")
        params.append(validate_date(date_to, "date"))
    if flight_number:
        conditions.append("f.flight_number LIKE ?")
        params.append(f"%{flight_number.strip().upper()[:12]}%")
    if user["role"] in CREW_ROLES:
        conditions.append("f.id IN (SELECT flight_id FROM flight_assignments WHERE crew_account=?)")
        params.append(user["employee_id"])
    where = ("WHERE " + " AND ".join(conditions)) if conditions else ""
    connection = get_connection()
    try:
        rows = connection.execute(
            f"""SELECT f.id, f.flight_number, f.flight_date, f.origin, f.destination, f.direction, f.status,
                       c.id AS sheet_id, COALESCE(c.status, 'NONE') AS sheet_status, c.approved_by,
                       1 AS blocks,
                       (SELECT COUNT(*) FROM cash_sheet_crew b WHERE b.sheet_id=c.id AND b.crew_account='SECTOR' AND b.collection_at IS NOT NULL) AS collections,
                       (SELECT COUNT(*) FROM cash_alerts a WHERE a.sheet_id=c.id AND a.closed_at IS NULL) AS open_alerts,
                       (SELECT COUNT(*) FROM cash_alerts a WHERE a.sheet_id=c.id) AS all_alerts,
                       (SELECT ROUND(COALESCE(SUM(s.npr_amount),0),2) FROM sales s
                         WHERE s.flight_id=f.id AND s.sale_type='NORMAL') AS sales_npr
                FROM flights f LEFT JOIN cash_sheets c ON c.flight_id=f.id
                {where} ORDER BY f.flight_date DESC, f.flight_number, f.direction""", params).fetchall()
    finally:
        connection.close()
    items = [dict(r) for r in rows]
    if status:
        wanted = status.strip().upper()
        items = [i for i in items if i["sheet_status"] == wanted
                 or (wanted == "MISMATCH" and i["open_alerts"])]
    if page:
        return paginate_list(items, page, page_size)
    return items


@router.get("/cash/flights/{flight_id}")
def get_sheet(flight_id: int, user: dict = Depends(current_user)):
    connection = get_connection()
    try:
        flight = _flight(connection, flight_id)
        _assert_access(connection, flight, user)
        reconcile(connection, flight)
        return _render(connection, flight, user)
    finally:
        connection.close()


class Denominations(BaseModel):
    values: dict[str, int] = {}


class FcyLine(BaseModel):
    currency: str = Field(min_length=3, max_length=3)
    amount: float = Field(ge=0, le=10_000_000)
    rate: float = Field(gt=0, le=100_000)
    deno: float | None = Field(default=None, gt=0, le=100_000)
    qty: int | None = Field(default=None, gt=0, le=100_000)


class BlockIn(BaseModel):
    # 7.21: on the closing balance, the notes of each denomination used as change.
    used: dict[str, int] = {}
    crew_account: str = Field(default="SECTOR", min_length=1, max_length=40)
    crew_name: str | None = Field(default=None, max_length=80)
    staff_no: str | None = Field(default=None, max_length=20)
    section: str
    denominations: dict[str, int] = {}
    fcy: list[FcyLine] = []
    remarks: str | None = Field(default=None, max_length=500)
    # 7.24: the float of one cart (1 or 2); the sector's float is the carts added up.
    cart: int | None = Field(default=None, ge=1, le=2)


def _clean_fcy(lines):
    out = []
    for line in lines or []:
        code = line.currency.strip().upper()
        if not code.isalpha() or code == "NPR":
            raise HTTPException(status_code=400, detail="Foreign currency lines take a foreign currency code.")
        amount = line.amount or ((line.deno or 0) * (line.qty or 0))
        if amount:
            out.append({"currency": code, "deno": line.deno, "qty": line.qty, "amount": round(amount, 2),
                        "rate": round(line.rate, 6), "npr": round(amount * line.rate, 2)})
    return out


def _clean_denominations(values: dict) -> dict:
    out = {}
    for key, qty in (values or {}).items():
        if not str(key).isdigit() or int(key) not in DENOMINATIONS:
            raise HTTPException(status_code=400, detail=f"{key} is not an NPR note on the sheet.")
        qty = int(qty or 0)
        if qty < 0 or qty > 100_000:
            raise HTTPException(status_code=400, detail="A note count must be between 0 and 100,000.")
        if qty:
            out[str(int(key))] = qty
    return out


@router.put("/cash/flights/{flight_id}/blocks")
def save_block(flight_id: int, data: BlockIn, user: dict = Depends(current_user)):
    """Save one part of a crew member's block (opening float, closing float or
    the collection). The first save is open to anyone who fills cash sheets;
    after that only the administrator may change it, with remarks."""
    section = data.section.strip().lower()
    if section not in SECTIONS:
        raise HTTPException(status_code=400, detail="Unknown part of the cash sheet.")
    # 7.19: one block per sector, whatever account the client names.
    account = SECTOR
    remarks = (data.remarks or "").strip() or None
    connection = get_connection()
    try:
        flight = _flight(connection, flight_id)
        if not _may_section(user, section, flight):
            raise HTTPException(status_code=403, detail=(
                "The opening balance of the first sector is entered by Inventory." if section == "float_open"
                else "The closing balance is entered by the crew on the sector." if section == "float_close"
                else "You cannot fill this cash sheet."))
        _assert_access(connection, flight, user, write=True)
        sheet = _sheet(connection, flight_id, create_by=user["employee_id"])
        if sheet["status"] == "APPROVED" and not _is_admin(user):
            raise HTTPException(status_code=400, detail="This cash sheet is approved. Only the administrator can change it.")
        row = connection.execute("SELECT * FROM cash_sheet_crew WHERE sheet_id=? AND crew_account=?",
                                 (sheet["id"], account)).fetchone()
        if not row:
            connection.execute(
                "INSERT INTO cash_sheet_crew(sheet_id,crew_account,crew_name,staff_no) VALUES (?,?,?,?)",
                (sheet["id"], account, _sector_label(flight)[:80], SECTOR))
            row = connection.execute("SELECT * FROM cash_sheet_crew WHERE sheet_id=? AND crew_account=?",
                                     (sheet["id"], account)).fetchone()
        # 7.21: the collection is counted by each crew member for their own
        # sales; the sector's figure is the sum. The crew count their own;
        # the office may enter (or the administrator correct) anyone's.
        contributor = None
        contrib = None
        if section == "collection":
            if user["role"] in CREW_ROLES:
                contributor = user["employee_id"]
            else:
                contributor = (data.crew_account or "").strip()[:40]
                if not contributor or contributor == SECTOR:
                    contributor = "OFFICE"
            # A collection saved for the whole sector before 7.21 becomes one count.
            if row["collection_at"] and not connection.execute(
                    "SELECT 1 FROM cash_collections WHERE sheet_id=?", (sheet["id"],)).fetchone():
                connection.execute(
                    "INSERT OR IGNORE INTO cash_collections(sheet_id,crew_account,crew_name,npr_collect,fcy_collect,saved_by,saved_at,remarks) "
                    "VALUES (?,?,?,?,?,?,?,?)",
                    (sheet["id"], row["collection_by"] or "OFFICE", None, row["npr_collect"], row["fcy_collect"],
                     row["collection_by"], row["collection_at"], "Counted for the whole sector"))
            contrib = connection.execute("SELECT * FROM cash_collections WHERE sheet_id=? AND crew_account=?",
                                         (sheet["id"], contributor)).fetchone()
        cart_row = None
        if data.cart is not None and section in FLOAT_SECTIONS:
            if data.cart not in (_trip_carts(connection, flight) or [1, 2]):
                raise HTTPException(status_code=400, detail=f"Cart {data.cart} was not loaded on this trip.")
            _check_my_cart(connection, flight, user, data.cart)
            cart_row = connection.execute("SELECT * FROM cash_cart_floats WHERE sheet_id=? AND cart=? AND section=?",
                                          (sheet["id"], data.cart, section)).fetchone()
        saved_at = {"float_open": row["float_open_at"], "float_close": row["float_close_at"],
                    "collection": contrib["saved_at"] if contrib else None}[section]
        if data.cart is not None and section in FLOAT_SECTIONS:
            saved_at = cart_row["saved_at"] if cart_row else None
        # 7.24: foreign currency in the float bag needs a word of explanation.
        if section in FLOAT_SECTIONS and _clean_fcy(data.fcy) and not remarks:
            raise HTTPException(status_code=400, detail="Remarks are required when the float holds foreign currency.")
        correcting = bool(saved_at) or sheet["status"] == "APPROVED"
        # The same count sent again (a phone replaying its offline queue) is not a change.
        if section == "collection" and contrib and not remarks:
            same_notes = _loads(contrib["npr_collect"], {}) == _clean_denominations(data.denominations)
            same_fcy = [(x.get("currency"), round(float(x.get("amount") or 0), 2), round(float(x.get("rate") or 0), 6))
                        for x in _loads(contrib["fcy_collect"], [])] == [
                (l.currency.strip().upper(), round(l.amount or (l.deno or 0) * (l.qty or 0), 2), round(l.rate, 6))
                for l in data.fcy if (l.amount or (l.deno or 0) * (l.qty or 0))]
            if same_notes and same_fcy:
                return _render(connection, flight, user)
        if correcting:
            if not _is_admin(user):
                raise HTTPException(status_code=400,
                                    detail="This part has been saved. Only the administrator can change it now.")
            if not remarks:
                raise HTTPException(status_code=400, detail="Remarks are mandatory when changing a saved part.")
        now = _now()
        before = {"float_open": row["float_open"], "float_close": row["float_close"],
                  "npr_collect": contrib["npr_collect"] if contrib else None,
                  "fcy_collect": contrib["fcy_collect"] if contrib else None}
        if section in ("float_open", "float_close") and data.cart is not None:
            values = _clean_denominations(data.denominations)
            fcy = _clean_fcy(data.fcy)
            used = {k: int(v) for k, v in _clean_denominations(data.used or {}).items()} if section == "float_close" else {}
            connection.execute(
                """INSERT INTO cash_cart_floats(sheet_id,cart,section,denominations,fcy,used,remarks,saved_by,saved_at)
                   VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(sheet_id,cart,section) DO UPDATE SET
                   denominations=excluded.denominations, fcy=excluded.fcy, used=excluded.used,
                   remarks=COALESCE(excluded.remarks, cash_cart_floats.remarks), saved_by=excluded.saved_by, saved_at=excluded.saved_at""",
                (sheet["id"], data.cart, section, json.dumps(values), json.dumps(fcy), json.dumps(used) if used else None,
                 remarks, user["employee_id"], now))
            # The sector's float is the carts added up; it counts as saved once every cart is in.
            carts = _trip_carts(connection, flight) or [data.cart]
            merged, merged_fcy, merged_used, saved_all = {}, [], {}, True
            for c in carts:
                r = connection.execute("SELECT * FROM cash_cart_floats WHERE sheet_id=? AND cart=? AND section=?",
                                       (sheet["id"], c, section)).fetchone()
                if not r or not r["saved_at"]:
                    saved_all = False
                    continue
                for k, v in _loads(r["denominations"], {}).items():
                    merged[k] = merged.get(k, 0) + int(v)
                merged_fcy += _loads(r["fcy"], [])
                for k, v in _loads(r["used"], {}).items():
                    merged_used[k] = merged_used.get(k, 0) + int(v)
            connection.execute(
                f"UPDATE cash_sheet_crew SET {section}=?, {section}_fcy=?, {section}_by=?, {section}_at=? WHERE id=?",
                (json.dumps(merged), json.dumps(merged_fcy), user["employee_id"], now if saved_all else None, row["id"]))
            if section == "float_close":
                connection.execute("UPDATE cash_sheet_crew SET float_close_used=? WHERE id=?",
                                   (json.dumps(merged_used) if merged_used else None, row["id"]))
            detail = {"cart": data.cart, "values": values, "fcy": fcy, "total": round(_deno_total(values) + _fcy_npr(fcy), 2)}
            if used:
                detail["used"] = used
        elif section in ("float_open", "float_close"):
            values = _clean_denominations(data.denominations)
            fcy = _clean_fcy(data.fcy)
            connection.execute(
                f"UPDATE cash_sheet_crew SET {section}=?, {section}_fcy=?, {section}_by=?, {section}_at=? WHERE id=?",
                (json.dumps(values), json.dumps(fcy), user["employee_id"], now, row["id"]))
            if remarks:
                connection.execute(f"UPDATE cash_sheet_crew SET {section}_remarks=? WHERE id=?", (remarks, row["id"]))
            detail = {"values": values, "fcy": fcy, "total": round(_deno_total(values) + _fcy_npr(fcy), 2)}
            if section == "float_close":
                used = {k: int(v) for k, v in _clean_denominations(data.used or {}).items()}
                connection.execute("UPDATE cash_sheet_crew SET float_close_used=? WHERE id=?",
                                   (json.dumps(used) if used else None, row["id"]))
                if used:
                    detail["used"] = used
        else:
            values = _clean_denominations(data.denominations)
            fcy = []
            for line in data.fcy:
                code = line.currency.strip().upper()
                if not code.isalpha() or code == "NPR":
                    raise HTTPException(status_code=400, detail="Foreign currency lines take a foreign currency code.")
                amount = line.amount or ((line.deno or 0) * (line.qty or 0))
                if amount:
                    fcy.append({"currency": code, "deno": line.deno, "qty": line.qty,
                                "amount": round(amount, 2), "rate": round(line.rate, 6),
                                "npr": round(amount * line.rate, 2)})
            name = _names(connection, [contributor]).get(contributor)
            connection.execute(
                """INSERT INTO cash_collections(sheet_id,crew_account,crew_name,npr_collect,fcy_collect,saved_by,saved_at,remarks)
                   VALUES (?,?,?,?,?,?,?,?)
                   ON CONFLICT(sheet_id,crew_account) DO UPDATE SET npr_collect=excluded.npr_collect,
                     fcy_collect=excluded.fcy_collect, saved_by=excluded.saved_by, saved_at=excluded.saved_at,
                     remarks=COALESCE(excluded.remarks, cash_collections.remarks)""",
                (sheet["id"], contributor, name, json.dumps(values), json.dumps(fcy), user["employee_id"], now, remarks))
            _aggregate(connection, sheet, flight)
            detail = {"npr": values, "npr_total": _deno_total(values), "fcy": fcy, "counted_for": contributor}
        if remarks and section != "collection" and data.cart is None:
            connection.execute("UPDATE cash_sheet_crew SET remarks=? WHERE id=?", (remarks, row["id"]))
        if correcting:
            detail["before"] = before
        _event(connection, sheet["id"], user["employee_id"], "CORRECTED" if correcting else "SAVED", contributor or account,
               {"section": section, **detail}, remarks)
        connection.commit()
        reconcile(connection, flight, by=user["employee_id"])
        result = _render(connection, flight, user)
    finally:
        connection.close()
    log_action(user, "CASH", "CORRECT" if correcting else "SAVE",
               f"{'Corrected' if correcting else 'Saved'} the {SECTION_LABELS[section]}{f' of Cart {data.cart}' if data.cart else ''} of "
               f"{flight['flight_number']} {flight['flight_date']}" + (f". Remarks: {remarks}" if remarks else "."),
               "flight", flight_id, metadata={"section": section, "crew_account": account})
    return result


class SectionRemarksIn(BaseModel):
    section: str
    cart: int | None = Field(default=None, ge=1, le=2)
    remarks: str | None = Field(default=None, max_length=500)


@router.put("/cash/flights/{flight_id}/remarks")
def save_section_remarks(flight_id: int, data: SectionRemarksIn, user: dict = Depends(current_user)):
    """7.25: a remark under an opening or closing balance (optional), saved on its own,
    also after the balance itself is saved. The figures are not touched."""
    section = data.section.strip().lower()
    if section not in FLOAT_SECTIONS:
        raise HTTPException(status_code=400, detail="Remarks here are for the opening or closing balance.")
    remarks = (data.remarks or "").strip() or None
    connection = get_connection()
    try:
        flight = _flight(connection, flight_id)
        if not _may_fill(user) or not _may_section(user, section, flight):
            raise HTTPException(status_code=403, detail="You cannot write remarks on this balance.")
        _assert_access(connection, flight, user, write=True)
        sheet = _sheet(connection, flight_id, create_by=user["employee_id"])
        if sheet["status"] == "APPROVED" and not _is_admin(user):
            raise HTTPException(status_code=400, detail="This cash sheet is approved. Only the administrator can change it.")
        row = connection.execute("SELECT * FROM cash_sheet_crew WHERE sheet_id=? AND crew_account=?",
                                 (sheet["id"], SECTOR)).fetchone()
        if not row:
            connection.execute("INSERT INTO cash_sheet_crew(sheet_id,crew_account,crew_name,staff_no) VALUES (?,?,?,?)",
                               (sheet["id"], SECTOR, _sector_label(flight)[:80], SECTOR))
            row = connection.execute("SELECT * FROM cash_sheet_crew WHERE sheet_id=? AND crew_account=?",
                                     (sheet["id"], SECTOR)).fetchone()
        if data.cart is not None:
            if data.cart not in (_trip_carts(connection, flight) or [1, 2]):
                raise HTTPException(status_code=400, detail=f"Cart {data.cart} was not loaded on this trip.")
            _check_my_cart(connection, flight, user, data.cart)
            # A cart float not saved yet keeps its remark until it is.
            connection.execute(
                """INSERT INTO cash_cart_floats(sheet_id,cart,section,remarks) VALUES (?,?,?,?)
                   ON CONFLICT(sheet_id,cart,section) DO UPDATE SET remarks=excluded.remarks""",
                (sheet["id"], data.cart, section, remarks))
        else:
            connection.execute(f"UPDATE cash_sheet_crew SET {section}_remarks=? WHERE id=?", (remarks, row["id"]))
        _event(connection, sheet["id"], user["employee_id"], "REMARKS", SECTOR,
               {"section": section, **({"cart": data.cart} if data.cart else {})}, remarks)
        connection.commit()
        result = _render(connection, flight, user)
    finally:
        connection.close()
    log_action(user, "CASH", "REMARKS",
               f"Remarks on the {SECTION_LABELS[section]}{f' of Cart {data.cart}' if data.cart else ''} of "
               f"{flight['flight_number']} {flight['flight_date']}: {remarks or '(cleared)'}", "flight", flight_id)
    return result


class ApproveIn(BaseModel):
    remarks: str | None = Field(default=None, max_length=500)


@router.post("/cash/flights/{flight_id}/approve")
def approve_sheet(flight_id: int, data: ApproveIn, user: dict = Depends(requires("cash_approve"))):
    connection = get_connection()
    try:
        flight = _flight(connection, flight_id)
        sheet = _sheet(connection, flight_id)
        if not sheet:
            raise HTTPException(status_code=400, detail="Nothing has been entered on this cash sheet yet.")
        if sheet["status"] == "APPROVED":
            raise HTTPException(status_code=400, detail="This cash sheet is already approved.")
        _rows, _sellers, waiting, complete = _collection_state(connection, sheet, flight_id)
        if not complete:
            who = ", ".join(waiting) if waiting else "nobody yet"
            raise HTTPException(status_code=400, detail=f"The cash sales collection is not complete: still to count: {who}.")
        open_alerts = connection.execute(
            "SELECT COUNT(*) c FROM cash_alerts WHERE sheet_id=? AND closed_at IS NULL", (sheet["id"],)).fetchone()["c"]
        remarks = (data.remarks or "").strip() or None
        if open_alerts and not remarks:
            raise HTTPException(status_code=400,
                                detail="The cash does not match the sales. Explain the difference in the remarks to approve.")
        now = _now()
        connection.execute("UPDATE cash_sheets SET status='APPROVED', approved_by=?, approved_at=?, approval_remarks=? "
                           "WHERE id=?", (user["employee_id"], now, remarks, sheet["id"]))
        _event(connection, sheet["id"], user["employee_id"], "APPROVED", None, {"open_differences": open_alerts}, remarks)
        connection.commit()
        result = _render(connection, flight, user)
    finally:
        connection.close()
    log_action(user, "CASH", "APPROVE", f"Approved the cash sheet of {flight['flight_number']} {flight['flight_date']}"
               + (f". Remarks: {remarks}" if remarks else "."), "flight", flight_id)
    return result


@router.get("/cash/alerts")
def open_alerts(user: dict = Depends(current_user)):
    """The notices shown at the top of the app: cash that does not match."""
    if not _may_view(user):
        return []
    connection = get_connection()
    try:
        sql = """SELECT a.*, f.flight_number, f.flight_date, f.origin, f.destination
                 FROM cash_alerts a JOIN flights f ON f.id=a.flight_id WHERE a.closed_at IS NULL"""
        params = []
        if user["role"] in CREW_ROLES:
            sql += " AND a.flight_id IN (SELECT flight_id FROM flight_assignments WHERE crew_account=?)"
            params.append(user["employee_id"])
        return [dict(r) for r in connection.execute(sql + " ORDER BY a.id DESC LIMIT 20", params)]
    finally:
        connection.close()


class FixIn(BaseModel):
    remarks: str = Field(min_length=2, max_length=500)


@router.post("/cash/alerts/{alert_id}/fix")
def fix_alert(alert_id: int, data: FixIn, user: dict = Depends(requires("users"))):
    """Administrator: the difference is a system mistake. The notice goes; the
    record stays in the sheet's history."""
    connection = get_connection()
    try:
        alert = connection.execute("SELECT * FROM cash_alerts WHERE id=?", (alert_id,)).fetchone()
        if not alert:
            raise HTTPException(status_code=404, detail="Notice not found.")
        if alert["closed_at"]:
            raise HTTPException(status_code=400, detail="This notice is already closed.")
        connection.execute(
            "UPDATE cash_alerts SET closed_at=?, closed_by=?, close_reason='FIXED', close_remarks=? WHERE id=?",
            (_now(), user["employee_id"], data.remarks.strip(), alert_id))
        _event(connection, alert["sheet_id"], user["employee_id"], "FIXED", alert["crew_account"],
               {"message": alert["message"]}, data.remarks.strip())
        connection.commit()
    finally:
        connection.close()
    log_action(user, "CASH", "FIX_NOTICE", f"Marked fixed: {alert['message']} Remarks: {data.remarks.strip()}",
               "flight", alert["flight_id"])
    return {"ok": True}


@router.get("/cash/flights/{flight_id}/print", response_class=HTMLResponse)
def print_sheet(flight_id: int, user: dict = Depends(current_user)):
    """The sheet laid out like the paper form, for printing."""
    connection = get_connection()
    try:
        flight = _flight(connection, flight_id)
        _assert_access(connection, flight, user)
        data = _render(connection, flight, user)
    finally:
        connection.close()
    e = lambda v: html.escape("" if v is None else str(v))  # noqa: E731
    money = lambda v: f"{float(v or 0):,.2f}"  # noqa: E731

    def deno_table(title, values, total):
        rows = "".join(f"<tr><td>{d}</td><td>{e(values.get(str(d), '') or '')}</td>"
                       f"<td>{money(d * int(values.get(str(d), 0) or 0)) if values.get(str(d)) else ''}</td></tr>"
                       for d in DENOMINATIONS)
        return (f"<table><caption>{e(title)}</caption><tr><th>Deno</th><th>Qty</th><th>Amount</th></tr>{rows}"
                f"<tr class='t'><td colspan=2>Total</td><td>{money(total)}</td></tr></table>")

    def staff(b):
        return f"<p class=sig>Name/Staff No. <b>{e(b['crew_name'])}</b> ({e(b['staff_no'])}) &nbsp; Signature: ____________</p>"

    # Laid out as the paper form: the floating cash of every crew side by
    # side, then each crew's NPR and FCY collection side by side.
    # Rostered crew who have nothing saved yet still appear, with their sales.
    empty = {"float_open": {}, "float_close": {}, "float_open_total": 0, "float_close_total": 0, "npr_collect": {},
             "npr_total": 0, "fcy_collect": [], "fcy_npr_total": 0, "differences": [], "collection_by": None,
             "collection_at": None}
    data["blocks"] = data["blocks"] + [{**empty, **p} for p in data["pending_crew"]]

    def auto_table(b):
        auto = b.get("auto") or {"lines": [], "total_npr": 0}
        rows = "".join(f"<tr><td class=l>{e(x['currency'])}</td><td>{money(x['amount'])}</td>"
                       f"<td>{'' if x['currency'] == 'NPR' else e(x['rate'])}</td><td>{money(x['npr'])}</td></tr>"
                       for x in auto["lines"]) or "<tr><td class=l colspan=4>No sale synced</td></tr>"
        return (f"<table><caption>Recorded from sales</caption><tr><th>Currency</th><th>Amount</th>"
                f"<th>Exchange Rate</th><th>NPR Value</th></tr>{rows}"
                f"<tr class='t'><td colspan=3>Total</td><td>{money(auto['total_npr'])}</td></tr></table>")

    floats = "".join(f"""<div class=crew><h3>Crew {i}</h3><div class=row>
        {deno_table('Opening Balance', b['float_open'], b['float_open_total'])}
        {deno_table('Closing Balance', b['float_close'], b['float_close_total'])}</div>{staff(b)}</div>"""
                     for i, b in enumerate(data["blocks"], start=1))
    blocks = []
    for i, b in enumerate(data["blocks"], start=1):
        fcy = "".join(f"<tr><td class=l>{e(x['currency'])}</td><td>{e(x.get('deno') or '')}</td><td>{e(x.get('qty') or '')}</td>"
                      f"<td>{money(x['amount'])}</td><td>{e(x['rate'])}</td>"
                      f"<td>{money(x['amount'] * x['rate'])}</td></tr>" for x in b["fcy_collect"])
        fcy += "<tr><td>&nbsp;</td><td></td><td></td><td></td><td></td><td></td></tr>" * max(0, 3 - len(b["fcy_collect"]))
        diffs = "".join(f"<li>{e(d['currency'])}: entered {d['entered']:g}, phones recorded {d['system']:g}</li>"
                        for d in b["differences"])
        blocks.append(f"""
        <div class=crew><h3>Crew {i}</h3><div class=row>
        {auto_table(b)}
        {deno_table('Currency: NPR', b['npr_collect'], b['npr_total'])}
        <div><table><caption>Currency (FCY)</caption><tr><th>Currency</th><th>Deno</th><th>Qty</th><th>Amount</th>
        <th>Exchange Rate</th><th>NPR Currency</th></tr>
        {fcy}<tr class='t'><td colspan=5>Total</td><td>{money(b['fcy_npr_total'])}</td></tr></table>
        <table class=sum><tr><td class=l>Total Cash Collected (NPR)</td><td><b>{money(b['total_collected'])}</b></td></tr>
        <tr><td class=l>Crew Commission (10%)</td><td>{money(b['commission'])}</td></tr>
        <tr><td class=l>Net Cash</td><td><b>{money(b['net_cash'])}</b></td></tr></table></div></div>
        {staff(b)}
        {f"<ul class=diff>{diffs}</ul>" if diffs else ''}</div>""")
    f = data["flight"]
    t = data["totals"]
    flag = {"match": ("#0a7d3b", "&#10004; Matches"), "mismatch": ("#b00020", "&#10008; Does not match"),
            "pending": ("#8a6d00", "Waiting")}
    hide = not data["sees_float"]
    rec_rows = ""
    for i, b in enumerate(data["blocks"], start=1):
        r = b.get("reconcile") or {}
        color, label = flag.get(r.get("status"), flag["pending"])
        rec_rows += (f"<tr><td class=l>Crew {i} &middot; {e(b['crew_name'])}</td>"
                     f"<td>{'&mdash;' if hide else money(r.get('float_difference'))}</td><td>{money(r.get('sales_npr'))}</td>"
                     f"<td>{'&mdash;' if hide else money(r.get('expected'))}</td><td>{money(r.get('collected'))}</td>"
                     f"<td style='color:{color};font-weight:bold'>{label}"
                     f"{'' if hide or r.get('status') != 'mismatch' else ' (' + ('+' if r['difference'] > 0 else '') + money(r['difference']) + ')'}</td></tr>")
    rt = t.get("reconcile") or {}
    tcolor, tlabel = flag.get(rt.get("status"), flag["pending"])
    reconcile_html = (
        "<table><tr><th class=l>Crew</th><th>(1) Opening &minus; Closing</th><th>(2) Sales in NPR (finance rate)</th>"
        "<th>(3) = (1) + (2)</th><th>Cash Sales Collection (NPR)</th><th>Result</th></tr>"
        f"{rec_rows or '<tr><td class=l colspan=6>No crew entered yet.</td></tr>'}"
        f"<tr class='t'><td class=l>Total</td><td>{'&mdash;' if hide else money(rt.get('float_difference'))}</td>"
        f"<td>{money(rt.get('sales_npr'))}</td><td>{'&mdash;' if hide else money(rt.get('expected'))}</td>"
        f"<td>{money(rt.get('collected'))}</td><td style='color:{tcolor}'>{tlabel}</td></tr></table>")
    page = f"""<!doctype html><html><head><meta charset=utf-8><title>Cash sheet {e(f['flight_number'])} {e(f['flight_date'])}</title>
<style>body{{font-family:Arial,sans-serif;font-size:12px;margin:18px;color:#111}}h1{{font-size:18px;margin:0}}
h2{{font-size:14px;margin:14px 0 6px}}small{{font-weight:normal;color:#555}}.row{{display:flex;gap:10px;flex-wrap:wrap}}
table{{border-collapse:collapse;margin-bottom:6px}}caption{{font-weight:bold;text-align:left;padding:2px 0}}
td,th{{border:1px solid #333;padding:3px 7px;text-align:right;min-width:42px}}th{{background:#eee}}
tr.t td{{font-weight:bold}}.tot{{margin:4px 0}}.diff{{color:#b00}}.sig{{color:#555}}section{{page-break-inside:avoid;border-top:1px solid #999;padding-top:6px}}
.head{{display:flex;justify-content:space-between}}h3{{font-size:13px;margin:8px 0 4px}}
.crew{{margin-right:18px}}td.l{{text-align:left}}table.sum td{{border:none;padding:2px 7px}}</style></head><body>
<div class=head><div><h1>Cash Sheet</h1>
<div>{e(f['flight_number'])} &middot; {e(f['origin'])}-{e(f['destination'])} &middot; {e(f['flight_date'])}</div></div>
<div>S.N {e(data['sn'] or '-')}<br>Status: {e(data['status'])}{(' by ' + e(data['approved_by'])) if data['approved_by'] else ''}</div></div>
{f"<section><h2>FLOATING CASH BALANCE (NPR)</h2><div class=row>{floats or '<p>No crew entered yet.</p>'}</div></section>" if data['sees_float'] else ''}
<section><h2>CASH SALES COLLECTION</h2>{''.join(blocks) or '<p>No crew entered yet.</p>'}</section>
<section><h2>CASH RECONCILE</h2>{reconcile_html}</section>
<section><h2>Grand Total ({' + '.join(f'Crew {i}' for i in range(1, len(data['blocks']) + 1)) or 'all crew'})</h2><p class=tot>Total cash collected (net cash, NPR): <b>{money(t['collected'])}</b> &nbsp;
Sales recorded on the phones (NPR value): <b>{money(t['system_npr_value'])}</b></p>
<p>Finance staff: ______________________ &nbsp; Signature: ______________________</p></section>
<script>window.onload=function(){{window.print()}}</script></body></html>"""
    return HTMLResponse(page, headers={"Cache-Control": "no-store"})
