"""Uploaded sales history (7.16).

Years before OBS went live exist only as the monthly "OBS consumption
report" workbook: one sheet per month, each holding one or more blocks headed
" Sales Report / Mon dd-dd, yyyy" with SL.No, product, cost price, quantity
sold, total cost, sales price and (sometimes) total sold amount. An
administrator uploads that workbook here; the figures then appear on the
Revenue Dashboard whenever a year or month with no live OBS data (or
alongside it) is chosen.

Only the administrator uploads. A block that covers a whole month replaces
the half-month blocks of the same sheet, so nothing is counted twice, and
uploading the same period again replaces the earlier figures.
"""

import re
from datetime import date, datetime
from io import BytesIO

from fastapi import APIRouter, Depends, File, HTTPException, UploadFile
from openpyxl import load_workbook

from database import get_connection
from security import current_user, log_action, permissions_for, requires

router = APIRouter()

SCHEMA = """
CREATE TABLE IF NOT EXISTS sales_history_uploads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    filename TEXT NOT NULL,
    uploaded_by TEXT NOT NULL,
    uploaded_at TEXT NOT NULL,
    periods INTEGER NOT NULL DEFAULT 0,
    rows INTEGER NOT NULL DEFAULT 0,
    revenue REAL NOT NULL DEFAULT 0,
    first_period TEXT, last_period TEXT
);
CREATE TABLE IF NOT EXISTS sales_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    upload_id INTEGER NOT NULL REFERENCES sales_history_uploads(id) ON DELETE CASCADE,
    period_start TEXT NOT NULL,
    period_end TEXT NOT NULL,
    year INTEGER NOT NULL,
    month INTEGER NOT NULL,
    sheet TEXT,
    product_name TEXT NOT NULL,
    cost_price REAL,
    quantity INTEGER NOT NULL DEFAULT 0,
    total_cost REAL NOT NULL DEFAULT 0,
    sales_price REAL,
    revenue REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sales_history_period ON sales_history(year, month);
"""

MONTHS = {m: i for i, m in enumerate(
    ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"], start=1)}
TITLE = re.compile(r"sales\s+report\s*\n?\s*([A-Za-z]{3})[A-Za-z]*\.?\s+(\d{1,2})\s*[-–]\s*(\d{1,2})\s*,?\s*(\d{4})", re.I)


def initialize_sales_history(connection):
    connection.executescript(SCHEMA)
    connection.commit()


def _num(value):
    if value is None or value == "":
        return 0.0
    try:
        return float(value)
    except (TypeError, ValueError):
        return 0.0


def _days_in_month(year, month):
    nxt = date(year + 1, 1, 1) if month == 12 else date(year, month + 1, 1)
    return (nxt - date(year, month, 1)).days


def parse_workbook(workbook) -> list[dict]:
    """Every sales block in the workbook as {period_start, period_end, year,
    month, sheet, lines:[...]}, with half-month blocks dropped where the same
    sheet also carries the whole month."""
    blocks = []
    for ws in workbook.worksheets:
        grid = [list(r) for r in ws.iter_rows(values_only=True)]
        found = []
        for r, row in enumerate(grid):
            for c, cell in enumerate(row):
                if not isinstance(cell, str):
                    continue
                m = TITLE.search(cell)
                if not m:
                    continue
                month = MONTHS.get(m.group(1).lower()[:3])
                if not month:
                    continue
                year = int(m.group(4))
                d1, d2 = int(m.group(2)), min(int(m.group(3)), _days_in_month(year, month))
                # The header row sits right under the title; the products follow.
                header_row = r + 1
                if header_row >= len(grid):
                    continue
                header = grid[header_row]
                col = {}
                for k in range(c, min(c + 8, len(header))):
                    h = str(header[k] or "").lower()
                    if not h:
                        continue
                    if "sl" in h and "no" in h:
                        col["sl"] = k
                    elif "name" in h:
                        col["name"] = k
                    elif "cost price" in h:
                        col["cost_price"] = k
                    elif "qty" in h:
                        col["qty"] = k
                    elif "total cost" in h:
                        col["total_cost"] = k
                    elif "sales price" in h:
                        col["sales_price"] = k
                    elif "sold amount" in h or "total sold" in h:
                        col["revenue"] = k
                if "name" not in col or "qty" not in col:
                    continue
                lines = []
                for rr in range(header_row + 1, len(grid)):
                    row2 = grid[rr]
                    name = row2[col["name"]] if col["name"] < len(row2) else None
                    sl = row2[col.get("sl", c)] if col.get("sl", c) < len(row2) else None
                    if name is None or str(name).strip() == "" or str(name).strip().lower() in ("total", "note", "product name", "items name"):
                        if str(sl or "").strip().lower() in ("total", "note") or name is None:
                            break
                    if not isinstance(sl, (int, float)):
                        break
                    qty = int(_num(row2[col["qty"]])) if col["qty"] < len(row2) else 0
                    cost_price = _num(row2[col["cost_price"]]) if "cost_price" in col and col["cost_price"] < len(row2) else None
                    sales_price = _num(row2[col["sales_price"]]) if "sales_price" in col and col["sales_price"] < len(row2) else None
                    total_cost = _num(row2[col["total_cost"]]) if "total_cost" in col and col["total_cost"] < len(row2) else (cost_price or 0) * qty
                    revenue = _num(row2[col["revenue"]]) if "revenue" in col and col["revenue"] < len(row2) else (sales_price or 0) * qty
                    lines.append({
                        "product_name": str(name).strip(), "cost_price": cost_price, "quantity": qty,
                        "total_cost": round(total_cost, 2), "sales_price": sales_price, "revenue": round(revenue, 2),
                    })
                if lines:
                    found.append({
                        "period_start": date(year, month, d1).isoformat(), "period_end": date(year, month, d2).isoformat(),
                        "year": year, "month": month, "sheet": ws.title, "lines": lines,
                        "whole_month": d1 == 1 and d2 >= _days_in_month(year, month),
                    })
        # A whole-month block is the sum of the half-month blocks on the same
        # sheet: keep the whole month only, for each (year, month) it covers.
        whole = {(b["year"], b["month"]) for b in found if b["whole_month"]}
        blocks.extend(b for b in found if b["whole_month"] or (b["year"], b["month"]) not in whole)
    return blocks


# --------------------------------------------------------------------------- #
# Upload (administrator)
# --------------------------------------------------------------------------- #
@router.post("/sales-history/upload")
async def upload_history(file: UploadFile = File(...), user: dict = Depends(requires("users"))):
    """Load a consumption-report workbook. Periods already on file are replaced."""
    if not (file.filename or "").lower().endswith((".xlsx", ".xlsm")):
        raise HTTPException(status_code=400, detail="Upload an .xlsx workbook.")
    try:
        workbook = load_workbook(BytesIO(await file.read()), data_only=True)
    except Exception as exc:  # noqa: BLE001 - surfaced to the user as-is
        raise HTTPException(status_code=400, detail=f"Could not read the workbook: {exc}")
    blocks = parse_workbook(workbook)
    if not blocks:
        raise HTTPException(
            status_code=400,
            detail="No \"Sales Report <Mon dd-dd, yyyy>\" blocks were found. Use the OBS consumption report layout.")

    connection = get_connection()
    try:
        now = datetime.now().replace(microsecond=0).isoformat()
        periods = sorted({(b["period_start"], b["period_end"]) for b in blocks})
        # Same period uploaded again: the new figures replace the old ones.
        for start, end in periods:
            connection.execute("DELETE FROM sales_history WHERE period_start=? AND period_end=?", (start, end))
        # Half-month blocks on file give way to a whole month now uploaded, and vice versa.
        for b in blocks:
            connection.execute("DELETE FROM sales_history WHERE year=? AND month=? AND NOT (period_start=? AND period_end=?) "
                               "AND (period_start<=? AND period_end>=?)",
                               (b["year"], b["month"], b["period_start"], b["period_end"], b["period_end"], b["period_start"]))
        upload_id = connection.execute(
            "INSERT INTO sales_history_uploads(filename,uploaded_by,uploaded_at,periods,rows,revenue,first_period,last_period) "
            "VALUES (?,?,?,?,?,?,?,?)",
            (file.filename, user["employee_id"], now, len(periods), 0, 0, periods[0][0], periods[-1][1])).lastrowid
        rows = 0
        revenue = 0.0
        for b in blocks:
            for line in b["lines"]:
                connection.execute(
                    "INSERT INTO sales_history(upload_id,period_start,period_end,year,month,sheet,product_name,cost_price,quantity,total_cost,sales_price,revenue) "
                    "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
                    (upload_id, b["period_start"], b["period_end"], b["year"], b["month"], b["sheet"],
                     line["product_name"], line["cost_price"], line["quantity"], line["total_cost"], line["sales_price"], line["revenue"]))
                rows += 1
                revenue += line["revenue"]
        connection.execute("UPDATE sales_history_uploads SET rows=?, revenue=? WHERE id=?", (rows, round(revenue, 2), upload_id))
        # Uploads whose every row was replaced are gone from the list.
        connection.execute("DELETE FROM sales_history_uploads WHERE id<>? AND NOT EXISTS (SELECT 1 FROM sales_history h WHERE h.upload_id=sales_history_uploads.id)", (upload_id,))
        connection.commit()
    finally:
        connection.close()
    months = sorted({(b["year"], b["month"]) for b in blocks})
    log_action(user, "DASHBOARD", "UPLOAD_HISTORY",
               f"Uploaded sales history {file.filename}: {len(periods)} period(s), {rows} line(s), NPR {revenue:,.0f} "
               f"({months[0][0]}-{months[0][1]:02d} to {months[-1][0]}-{months[-1][1]:02d}).", "sales_history_upload", upload_id)
    return {"upload_id": upload_id, "periods": len(periods), "rows": rows, "revenue": round(revenue, 2),
            "months": [f"{y}-{m:02d}" for y, m in months],
            "sheets": sorted({b["sheet"] for b in blocks})}


@router.get("/sales-history/uploads")
def list_uploads(user: dict = Depends(requires("dashboard"))):
    connection = get_connection()
    try:
        return [dict(r) for r in connection.execute(
            "SELECT * FROM sales_history_uploads ORDER BY id DESC").fetchall()]
    finally:
        connection.close()


@router.delete("/sales-history/uploads/{upload_id}")
def delete_upload(upload_id: int, user: dict = Depends(requires("users"))):
    connection = get_connection()
    try:
        row = connection.execute("SELECT * FROM sales_history_uploads WHERE id=?", (upload_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Upload not found.")
        connection.execute("DELETE FROM sales_history WHERE upload_id=?", (upload_id,))
        connection.execute("DELETE FROM sales_history_uploads WHERE id=?", (upload_id,))
        connection.commit()
    finally:
        connection.close()
    log_action(user, "DASHBOARD", "DELETE_HISTORY", f"Removed uploaded sales history {row['filename']}.",
               "sales_history_upload", upload_id)
    return {"ok": True}


# --------------------------------------------------------------------------- #
# Reading: the dashboard
# --------------------------------------------------------------------------- #
@router.get("/sales-history/summary")
def history_summary(year: int | None = None, month: int | None = None, user: dict = Depends(current_user)):
    if not permissions_for(user["role"]) & {"dashboard", "logs", "reports"}:
        raise HTTPException(status_code=403, detail="You do not have permission to perform this action.")
    connection = get_connection()
    try:
        years = [r["year"] for r in connection.execute("SELECT DISTINCT year FROM sales_history ORDER BY year DESC")]
        if year is None:
            return {"years": years, "available": False}
        cond, params = ["year=?"], [year]
        if month:
            cond.append("month=?")
            params.append(month)
        where = "WHERE " + " AND ".join(cond)
        totals = connection.execute(
            f"SELECT COALESCE(SUM(revenue),0) revenue, COALESCE(SUM(total_cost),0) cost, COALESCE(SUM(quantity),0) units, "
            f"COUNT(DISTINCT period_start||period_end) periods FROM sales_history {where}", params).fetchone()
        months = [dict(r) for r in connection.execute(
            f"SELECT month, ROUND(SUM(revenue),2) revenue, ROUND(SUM(total_cost),2) cost, SUM(quantity) units, "
            f"COUNT(DISTINCT period_start||period_end) periods, MIN(period_start) first_day, MAX(period_end) last_day "
            f"FROM sales_history {where} GROUP BY month ORDER BY month", params)]
        products = [dict(r) for r in connection.execute(
            f"SELECT product_name, SUM(quantity) units, ROUND(SUM(revenue),2) revenue, ROUND(SUM(total_cost),2) cost, "
            f"ROUND(SUM(revenue)-SUM(total_cost),2) margin, MAX(sales_price) sales_price, MAX(cost_price) cost_price "
            f"FROM sales_history {where} GROUP BY product_name ORDER BY revenue DESC", params)]
        periods = [dict(r) for r in connection.execute(
            f"SELECT period_start, period_end, sheet, ROUND(SUM(revenue),2) revenue, SUM(quantity) units, COUNT(*) lines "
            f"FROM sales_history {where} GROUP BY period_start, period_end, sheet ORDER BY period_start", params)]
        revenue = float(totals["revenue"] or 0)
        cost = float(totals["cost"] or 0)
        return {
            "years": years, "available": bool(periods), "year": year, "month": month,
            "revenue": round(revenue, 2), "cost": round(cost, 2), "margin": round(revenue - cost, 2),
            "margin_pct": round((revenue - cost) / revenue * 100, 1) if revenue else 0.0,
            "units": int(totals["units"] or 0), "periods": periods, "months": months, "products": products,
        }
    finally:
        connection.close()


# --------------------------------------------------------------------------- #
# 7.19: the manual records are part of the sales, not a second dashboard
# --------------------------------------------------------------------------- #
# Before OBS went live, sales were kept by hand in the monthly consumption
# report. From 7.19 those figures are simply the sales of their days: the
# Revenue Dashboard and the comparison add them to the OBS figures. One date,
# the "OBS start date", divides the two so nothing is counted twice: days
# before it come from the manual records, days from it on come from OBS. By
# default it is the day after the last manual period; the administrator can
# move it.
#
# The manual records carry no passenger numbers, so RPP for those periods
# needs PAX: the administrator enters the passengers (and, if known, flights)
# of each manual period. Until then the period's revenue counts, but RPP and
# the RPP target use only the periods whose passengers are known.

import calendar as _cal
import difflib as _difflib
from datetime import timedelta as _td

from pydantic import BaseModel as _BM, Field as _F

PAX_SCHEMA = """
CREATE TABLE IF NOT EXISTS sales_history_pax (
    period_start TEXT NOT NULL,
    period_end TEXT NOT NULL,
    passengers INTEGER,
    flights INTEGER,
    updated_by TEXT,
    updated_at TEXT,
    PRIMARY KEY (period_start, period_end)
);
"""


def initialize_history_pax(connection):
    connection.executescript(PAX_SCHEMA)
    connection.commit()


def _has_history(connection) -> bool:
    try:
        return bool(connection.execute("SELECT 1 FROM sales_history LIMIT 1").fetchone())
    except Exception:  # noqa: BLE001 - table not created yet
        return False


def cutover_info(connection) -> dict:
    """{date, auto, last_manual, first_manual}; date is None without manual records."""
    if not _has_history(connection):
        return {"date": None, "auto": True, "first_manual": None, "last_manual": None}
    row = connection.execute("SELECT MIN(period_start) a, MAX(period_end) b FROM sales_history").fetchone()
    auto = (date.fromisoformat(row["b"]) + _td(days=1)).isoformat()
    setting = connection.execute("SELECT value FROM app_settings WHERE key='history_cutover'").fetchone()
    value = setting["value"] if setting and setting["value"] else None
    return {"date": value or auto, "auto": not value, "auto_date": auto,
            "first_manual": row["a"], "last_manual": row["b"]}


def cutover(connection):
    return cutover_info(connection)["date"]


def live_condition(connection, column="f.flight_date"):
    """SQL fragment keeping OBS sales on and after the start date (or none)."""
    c = cutover(connection)
    return (f"{column}>=?", [c]) if c else (None, [])


def _norm(name):
    # "(500 ml)" is a size and goes; "(Current)" names the product and stays.
    s = re.sub(r"\(\s*([\d.]+\s*[a-z]*)\s*\)", " ", str(name or "").lower())
    s = re.sub(r"\b\d+\s*(ml|gm|gms|g|ltr|l|cl|pcs?)\b", " ", s)
    s = re.sub(r"[^a-z0-9& ]", " ", s)
    s = re.sub(r"\b(can|salted|pack|bottle|pet)\b", " ", s)
    return " ".join(s.split())


def _display(name):
    """'Layers (40 gms)' and 'Layers' are one product: drop the size and tidy."""
    s = re.sub(r"\(\s*[\d.]+\s*[A-Za-z]*\s*\)", " ", str(name or ""))
    return " ".join(s.split()) or str(name or "").strip()


def product_matcher(connection):
    """Manual product name -> the OBS product it is, where it clearly is one."""
    products = [dict(r) for r in connection.execute("SELECT id, product_name, category FROM products")]
    keyed = [(p, _norm(p["product_name"])) for p in products]

    def match(name):
        n = _norm(name)
        if not n:
            return None
        for p, k in keyed:
            if k == n:
                return p
        words = set(n.split())
        for p, k in keyed:
            kw = set(k.split())
            if words and kw and (words <= kw or kw <= words) and len(words & kw) >= 1 and \
                    (len(words) > 1 or len(kw) == 1 or len(n) >= 5):
                return p
        best, score = None, 0.0
        for p, k in keyed:
            r = _difflib.SequenceMatcher(None, n, k).ratio()
            if r > score:
                best, score = p, r
        return best if score >= 0.86 else None
    return match


def history_slice(connection, start=None, end=None):
    """Manual-record sales for the days [start, end] that are before the OBS
    start date. A period only partly inside is counted by its share of days
    (and marked as an estimate)."""
    empty = {"available": False, "revenue": 0.0, "cost": 0.0, "units": 0, "passengers": 0, "flights": 0,
             "pax_revenue": 0.0, "flights_revenue": 0.0, "estimated": False, "periods": [], "pax_missing": [], "products": {},
             "daily": {}, "monthly": {}, "first": None, "last": None}
    if not _has_history(connection):
        return empty
    c = cutover(connection)
    lo = date.fromisoformat(start) if start else date(1900, 1, 1)
    hi = date.fromisoformat(end) if end else date(2999, 12, 31)
    if c:
        hi = min(hi, date.fromisoformat(c) - _td(days=1))
    if hi < lo:
        return empty
    periods = [dict(r) for r in connection.execute(
        """SELECT h.period_start, h.period_end, MIN(h.sheet) sheet, SUM(h.revenue) revenue, SUM(h.total_cost) cost,
                  SUM(h.quantity) units, p.passengers, p.flights
           FROM sales_history h LEFT JOIN sales_history_pax p
             ON p.period_start=h.period_start AND p.period_end=h.period_end
           WHERE h.period_start<=? AND h.period_end>=?
           GROUP BY h.period_start, h.period_end ORDER BY h.period_start""", (hi.isoformat(), lo.isoformat()))]
    if not periods:
        return empty
    out = dict(empty, available=True, periods=[], products={}, daily={}, monthly={}, pax_missing=[])
    match = product_matcher(connection)
    for p in periods:
        ps, pe = date.fromisoformat(p["period_start"]), date.fromisoformat(p["period_end"])
        a, b = max(ps, lo), min(pe, hi)
        used = (b - a).days + 1
        total_days = (pe - ps).days + 1
        f = used / total_days
        rev, cost = float(p["revenue"] or 0) * f, float(p["cost"] or 0) * f
        units = int(p["units"] or 0) * f
        pax = p["passengers"]
        entry = {"period_start": p["period_start"], "period_end": p["period_end"], "sheet": p["sheet"],
                 "from": a.isoformat(), "to": b.isoformat(), "share": round(f, 4), "estimated": f < 0.9999,
                 "revenue": round(rev, 2), "cost": round(cost, 2), "units": round(units),
                 "passengers": round(pax * f) if pax is not None else None,
                 "flights": round(p["flights"] * f) if p["flights"] is not None else None}
        out["periods"].append(entry)
        out["revenue"] += rev
        out["cost"] += cost
        out["units"] += units
        out["estimated"] = out["estimated"] or entry["estimated"]
        if pax is not None:
            out["passengers"] += pax * f
            out["pax_revenue"] += rev
        else:
            out["pax_missing"].append(f"{p['period_start']} to {p['period_end']}")
        if p["flights"] is not None:
            out["flights"] += p["flights"] * f
            out["flights_revenue"] += rev
        # Spread over its days: exact per month, an even average per day.
        per_day = float(p["revenue"] or 0) / total_days
        pax_day = (pax / total_days) if pax is not None else None
        d = a
        while d <= b:
            key = d.isoformat()
            out["daily"][key] = out["daily"].get(key, 0.0) + per_day
            m = out["monthly"].setdefault(key[:7], {"revenue": 0.0, "cost": 0.0, "units": 0.0, "passengers": 0.0,
                                                    "pax_revenue": 0.0, "flights": 0.0, "days": 0, "pax_known": True})
            m["revenue"] += per_day
            m["cost"] += float(p["cost"] or 0) / total_days
            m["units"] += int(p["units"] or 0) / total_days
            m["days"] += 1
            if pax_day is not None:
                m["passengers"] += pax_day
                m["pax_revenue"] += per_day
            else:
                m["pax_known"] = False
            if p["flights"] is not None:
                m["flights"] += p["flights"] / total_days
            d += _td(days=1)
        for line in connection.execute(
                "SELECT product_name, SUM(quantity) q, SUM(revenue) r, SUM(total_cost) c FROM sales_history "
                "WHERE period_start=? AND period_end=? GROUP BY product_name", (p["period_start"], p["period_end"])):
            hit = match(line["product_name"])
            key = hit["product_name"] if hit else _display(line["product_name"])
            prod = out["products"].setdefault(key, {"product_name": key, "product_id": hit["id"] if hit else None,
                                                    "category": hit["category"] if hit else "Manual record",
                                                    "units": 0.0, "revenue": 0.0, "cost": 0.0,
                                                    "names": set()})
            prod["units"] += (line["q"] or 0) * f
            prod["revenue"] += float(line["r"] or 0) * f
            prod["cost"] += float(line["c"] or 0) * f
            prod["names"].add(line["product_name"].strip())
    out["first"], out["last"] = out["periods"][0]["from"], out["periods"][-1]["to"]
    for k in ("revenue", "cost", "pax_revenue", "flights_revenue"):
        out[k] = round(out[k], 2)
    out["units"] = round(out["units"])
    out["passengers"] = round(out["passengers"])
    out["flights"] = round(out["flights"])
    for prod in out["products"].values():
        prod["units"] = round(prod["units"])
        prod["revenue"] = round(prod["revenue"], 2)
        prod["cost"] = round(prod["cost"], 2)
        prod["names"] = sorted(prod["names"])
    return out


def merge_products(live, hist_products):
    """Add the manual-record product sales to the OBS product list."""
    by_id = {p.get("product_id"): p for p in live if p.get("product_id") is not None}
    by_name = {str(p.get("product_name")).lower(): p for p in live}
    out = [dict(p, manual_revenue=0.0, manual_units=0) for p in live]
    index = {id(p): i for i, p in enumerate(live)}
    for h in hist_products.values():
        target = by_id.get(h["product_id"]) if h["product_id"] is not None else by_name.get(h["product_name"].lower())
        if target is not None:
            row = out[index[id(target)]]
            row["units"] = int(row.get("units") or 0) + h["units"]
            row["revenue"] = round(float(row.get("revenue") or 0) + h["revenue"], 2)
            row["margin"] = round(float(row.get("margin") or 0) + h["revenue"] - h["cost"], 2)
            row["manual_revenue"] = round(row["manual_revenue"] + h["revenue"], 2)
            row["manual_units"] += h["units"]
        else:
            out.append({"product_id": None, "product_name": h["product_name"], "category": h["category"],
                        "units": h["units"], "revenue": h["revenue"], "margin": round(h["revenue"] - h["cost"], 2),
                        "manual_revenue": h["revenue"], "manual_units": h["units"]})
    return sorted(out, key=lambda p: -float(p.get("revenue") or 0))


# ------------------------- administrator: settings ------------------------- #
class CutoverIn(_BM):
    date: str | None = _F(default=None, pattern=r"^\d{4}-\d{2}-\d{2}$")


@router.get("/sales-history/setup")
def history_setup(user: dict = Depends(requires("dashboard"))):
    """The manual periods with their passengers, and the OBS start date."""
    connection = get_connection()
    try:
        periods = [dict(r) for r in connection.execute(
            """SELECT h.period_start, h.period_end, MIN(h.sheet) sheet, ROUND(SUM(h.revenue),2) revenue,
                      ROUND(SUM(h.total_cost),2) cost, SUM(h.quantity) units, COUNT(*) lines,
                      p.passengers, p.flights, p.updated_by, p.updated_at
               FROM sales_history h LEFT JOIN sales_history_pax p
                 ON p.period_start=h.period_start AND p.period_end=h.period_end
               GROUP BY h.period_start, h.period_end ORDER BY h.period_start""")]
        info = cutover_info(connection)
    finally:
        connection.close()
    for p in periods:
        p["rpp"] = round(p["revenue"] / p["passengers"], 2) if p["passengers"] else None
    return {"cutover": info, "periods": periods}


@router.put("/sales-history/cutover")
def set_cutover(data: CutoverIn, user: dict = Depends(requires("users"))):
    if data.date:
        try:
            date.fromisoformat(data.date)
        except ValueError:
            raise HTTPException(status_code=400, detail="Enter a valid date.")
    connection = get_connection()
    try:
        connection.execute(
            """INSERT INTO app_settings(key,value,updated_by,updated_at) VALUES ('history_cutover',?,?,?)
               ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
            (data.date or "", user["employee_id"], datetime.now().replace(microsecond=0).isoformat()))
        connection.commit()
        info = cutover_info(connection)
    finally:
        connection.close()
    log_action(user, "DASHBOARD", "HISTORY_CUTOVER",
               f"OBS start date set to {info['date']}" + (" (automatic)" if info["auto"] else "") + ".", "app_settings", None)
    return info


class PaxIn(_BM):
    period_start: str = _F(pattern=r"^\d{4}-\d{2}-\d{2}$")
    period_end: str = _F(pattern=r"^\d{4}-\d{2}-\d{2}$")
    passengers: int | None = _F(default=None, ge=0, le=10_000_000)
    flights: int | None = _F(default=None, ge=0, le=100_000)


@router.put("/sales-history/pax")
def set_history_pax(data: PaxIn, user: dict = Depends(requires("users"))):
    connection = get_connection()
    try:
        if not connection.execute("SELECT 1 FROM sales_history WHERE period_start=? AND period_end=?",
                                  (data.period_start, data.period_end)).fetchone():
            raise HTTPException(status_code=404, detail="No manual records for that period.")
        if data.passengers is None and data.flights is None:
            connection.execute("DELETE FROM sales_history_pax WHERE period_start=? AND period_end=?",
                               (data.period_start, data.period_end))
        else:
            connection.execute(
                """INSERT INTO sales_history_pax(period_start,period_end,passengers,flights,updated_by,updated_at)
                   VALUES (?,?,?,?,?,?) ON CONFLICT(period_start,period_end) DO UPDATE SET
                   passengers=excluded.passengers, flights=excluded.flights, updated_by=excluded.updated_by,
                   updated_at=excluded.updated_at""",
                (data.period_start, data.period_end, data.passengers, data.flights, user["employee_id"],
                 datetime.now().replace(microsecond=0).isoformat()))
        connection.commit()
    finally:
        connection.close()
    log_action(user, "DASHBOARD", "HISTORY_PAX",
               f"Manual period {data.period_start} to {data.period_end}: passengers {data.passengers}, flights {data.flights}.",
               "sales_history_pax", None)
    return {"ok": True}
