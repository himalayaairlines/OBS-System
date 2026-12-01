"""Detailed report (7.20): the monthly OBS P&L pack, in the same layout and
with the same formulas as the finance workbook "OBS_PL_REPORT_<Mon>_<yyyy>":

  1. VC report        item by item: cost price incl. VAT x sold qty, sales price
                      x sold qty, both in USD at the month's rate, contribution
                      margin in USD and in %.
  2. PL Report        On Board Sales - variable cost (raw materials, electricity,
                      fuel burn of the carts) = contribution margin; - fixed cost
                      (rent, salary) = profit. NPR and USD.
  3. FC to OBS        the estimated fixed cost (rent, salary) with remarks.
  4. Sales Per Pax    sector by sector (grouped by region): net sales (total
                      sales - 10% crew commission), USD, pax, sales per pax,
                      flights; the sales summary by sector ("pivot"), the case
                      amount, and the flight frequency / uplift pax table.
  5. COMPARISON       previous month against this month per sector.
  6. Graph            item-wise contribution margin in USD (Pareto).

The figures come from the system (sales, products, flights, passengers,
aircraft, the finance USD rate). A month can also be loaded from an uploaded
workbook in that layout (months before OBS). Every figure can be edited; each
save needs remarks and is kept in the report's history.

The report is stored as its inputs only (the cells that are typed in the
workbook). Every derived figure is recalculated here with the workbook's
formulas, and the Excel download writes those formulas, not values.
"""

import copy
import json
import math
import re
from datetime import date, datetime
from io import BytesIO

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from fastapi.responses import Response
from openpyxl import Workbook, load_workbook
from openpyxl.chart import BarChart, LineChart, Reference
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter
from pydantic import BaseModel, Field

from database import COMMISSION_RATE, get_connection
from security import log_action, requires_role

router = APIRouter(tags=["detailed-report"])

# 7.20: part of the Sales section, which only Management and the administrator have.
SALES_ROLES = requires_role("management", "admin")

SCHEMA = """
CREATE TABLE IF NOT EXISTS detailed_reports (
    year INTEGER NOT NULL,
    month INTEGER NOT NULL,
    data TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'system',
    filename TEXT,
    created_by TEXT, created_at TEXT,
    updated_by TEXT, updated_at TEXT,
    PRIMARY KEY (year, month)
);
CREATE TABLE IF NOT EXISTS detailed_report_changes (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    year INTEGER NOT NULL,
    month INTEGER NOT NULL,
    at TEXT NOT NULL,
    by TEXT NOT NULL,
    action TEXT NOT NULL,
    remarks TEXT,
    changes TEXT
);
CREATE INDEX IF NOT EXISTS idx_detailed_report_changes ON detailed_report_changes(year, month);
"""

MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
MONTHS_UPPER = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"]

# Regions and the order of the sectors, as on "Sales Per Pax".
REGIONS = [
    ("China Sectors", ["CKG", "PVG", "LXA", "TAO", "PEK", "PKX", "TSN", "CAN", "CTU", "KMG", "SZX"]),
    ("Middle East", ["DMM", "DOH", "KWI", "DXB", "RUH", "JED", "BAH", "MCT", "AUH", "SHJ"]),
    ("South Asia", ["DAC", "DEL", "BOM", "CMB", "BLR", "MAA", "CCU", "ISB", "KHI", "LHE"]),
    ("South East", ["KUL", "BKK", "SIN", "CGK", "DMK", "HKT", "MNL"]),
]
DEFAULT_STATIONS = ["CKG", "PVG", "LXA", "TAO", "DMM", "DOH", "KWI", "DXB", "RUH", "DAC", "KUL"]
DEFAULT_FC = [
    {"item": "Rent", "npr": 54993.048, "formula": None, "remark": "1 Rooms of SGG"},
    {"item": "SALARY", "npr": 65000.0, "formula": "30000*2*13/12", "remark": "2 OBS Staff"},
]
DEFAULT_FC_NOTES = "Note:The Actual rate of Vault is=80919 NPR and\nChiller=400000 NPR"


def initialize_detailed_reports(connection):
    connection.executescript(SCHEMA)
    connection.commit()


def _now():
    return datetime.now().replace(microsecond=0).isoformat()


def _label(year, month):
    return f"{MONTHS[month - 1]} {year}"


def _prev(year, month):
    return (year - 1, 12) if month == 1 else (year, month - 1)


def _num(value, default=0.0):
    try:
        if value is None or value == "":
            return default
        out = float(value)
        return out if math.isfinite(out) else default
    except (TypeError, ValueError):
        return default


def _opt(value):
    """A typed-in override, or None (= the linked figure)."""
    if value is None or value == "":
        return None
    return _num(value)


def _div(a, b):
    """Excel's a/b where the workbook puts 0 for an empty row."""
    return a / b if b else 0.0


SAFE_FORMULA = re.compile(r"^[\d\s.+\-*/()]+$")


def eval_formula(text):
    """FC to OBS keeps simple arithmetic such as 30000*2*13/12."""
    text = str(text or "").strip().lstrip("=")
    if not text or not SAFE_FORMULA.match(text) or len(text) > 60:
        return None
    try:
        value = eval(text, {"__builtins__": {}}, {})  # noqa: S307 - digits and + - * / ( ) only
        return float(value) if math.isfinite(float(value)) else None
    except Exception:  # noqa: BLE001
        return None


def region_of(sector):
    parts = sector.split("-")
    station = parts[1] if len(parts) == 3 else None
    for name, codes in REGIONS:
        if station in codes:
            return name
    return "Other"


def _sector_sort_key(sector):
    region = region_of(sector)
    order = [r for r, _ in REGIONS] + ["Other"]
    parts = sector.split("-")
    station = parts[1] if len(parts) == 3 else sector
    codes = dict(REGIONS).get(region, [])
    return (order.index(region), codes.index(station) if station in codes else 99, sector)


# --------------------------------------------------------------------------- #
# Calculation: the workbook's formulas
# --------------------------------------------------------------------------- #
def compute(data: dict) -> dict:
    """Every derived cell, with the workbook's formula. A cell the
    administrator typed over (data["overrides"][path]) takes the typed figure,
    and everything that depends on it uses that figure, as in Excel."""
    ovr = data.get("overrides") or {}
    used = set()

    def o(path, value):
        if path in ovr and ovr[path] not in (None, ""):
            used.add(path)
            return _num(ovr[path])
        return value

    rates = data.get("rates") or {}
    r_vc = _num(rates.get("vc"), 0) or 1
    r_pl = _num(rates.get("pl"), 0) or 1
    r_fc = _num(rates.get("fc"), 0) or 1
    r_spp = _num(rates.get("spp"), 0) or 1

    # 1. VC report: E=C*D, F=E/rate, H=G*D, I=H/rate, J=I-F, K=(I-F)/I.
    vc_rows = []
    for i, row in enumerate(data.get("vc") or []):
        name = row.get("item") or ""
        key = f"vc[{name}]"
        c, d, g = _num(row.get("cost_price")), _num(row.get("qty")), _num(row.get("sales_price"))
        e = o(f"{key}.total_cost", c * d)
        f = o(f"{key}.total_cost_usd", e / r_vc)
        h = o(f"{key}.total_sales", g * d)
        i_ = o(f"{key}.total_sales_usd", h / r_vc)
        j = o(f"{key}.cm_usd", i_ - f)
        k = o(f"{key}.cm_pct", (i_ - f) / i_ if i_ else 0.0)
        vc_rows.append({"sl": i + 1, "item": name, "cost_price": c, "qty": d, "total_cost": e,
                        "total_cost_usd": f, "sales_price": g, "total_sales": h, "total_sales_usd": i_,
                        "cm_usd": j, "cm_pct": k})
    vc_total = {k: o(f"vc.total.{k}", sum(r[k] for r in vc_rows))
                for k in ("qty", "total_cost", "total_cost_usd", "total_sales", "total_sales_usd", "cm_usd")}
    vc_total["cm_pct"] = o("vc.total.cm_pct", _div(vc_total["cm_usd"], vc_total["total_sales_usd"]))

    # 4. Sales per pax: the sales summary by sector first.
    spp = data.get("spp") or {}
    pivot = []
    for row in spp.get("pivot") or []:
        sector = row.get("sector") or ""
        total = _num(row.get("total_sales"))
        cc = _num(row.get("cc")) if row.get("cc") not in (None, "") else round(total * COMMISSION_RATE, 2)
        pivot.append({"sector": sector, "total_sales": total, "cc": cc,
                      "net_sales": o(f"pivot[{sector}].net_sales", total - cc)})
    pivot_total = {k: o(f"pivot.total.{k}", sum(r[k] for r in pivot)) for k in ("total_sales", "cc", "net_sales")}
    case_amount = _num(spp.get("case_amount"))
    by_sector = {r["sector"]: r for r in pivot}
    sectors = []
    for row in spp.get("sectors") or []:
        sector = row.get("sector") or ""
        key = f"spp[{sector}]"
        override = _opt(row.get("net_sales"))
        c = override if override is not None else (by_sector[sector]["net_sales"] if sector in by_sector else 0.0)
        e = _num(row.get("pax"))
        # A row may use its own rate, as the workbook sometimes does (139.3, 143).
        d = o(f"{key}.usd", c / (_num(row.get("rate"), 0) or r_spp))
        sectors.append({"region": row.get("region") or region_of(sector), "sector": sector, "net_sales": c,
                        "net_sales_linked": override is None, "usd": d, "pax": e,
                        "spp": o(f"{key}.spp", _div(d, e)), "flights": _num(row.get("flights"))})
    spp_total = {k: o(f"spp.total.{k}", sum(r[k] for r in sectors)) for k in ("net_sales", "usd", "pax", "spp", "flights")}
    summary = {"total_sales": o("spp.summary.total_sales", pivot_total["total_sales"]),
               "cc": o("spp.summary.cc", pivot_total["cc"]),
               "net_sales": o("spp.summary.net_sales", pivot_total["net_sales"]),
               "case_amount": case_amount, "no_of_case": _num(spp.get("no_of_case"))}
    # F24 = GETPIVOTDATA("Sum of Net Sales") + Case amount
    summary["on_board_sales"] = o("spp.summary.on_board_sales", summary["net_sales"] + case_amount)
    frequency = [{"sector": r.get("sector") or "", "frequency": _num(r.get("frequency")),
                  "uplift_pax": _num(r.get("uplift_pax"))} for r in spp.get("frequency") or []]
    frequency_total = {k: o(f"frequency.total.{k}", sum(r[k] for r in frequency)) for k in ("frequency", "uplift_pax")}
    fleet = []
    for r in spp.get("fleet") or []:
        sector = r.get("sector") or ""
        a320, a319 = _num(r.get("a320")), _num(r.get("a319"))
        fleet.append({"sector": sector, "permission": r.get("permission") or "Schedule", "a320": a320, "a319": a319,
                      "total": o(f"fleet[{sector}].total", a320 + a319), "type": r.get("type") or "Pax flight"})
    fleet_total = {k: o(f"fleet.total.{k}", sum(r[k] for r in fleet)) for k in ("total", "a320", "a319")}

    # 3. FC to OBS.
    fc_rows = []
    for i, row in enumerate((data.get("fc") or {}).get("items") or []):
        value = eval_formula(row.get("formula")) if row.get("formula") else None
        npr = value if value is not None else _num(row.get("npr"))
        name = row.get("item") or ""
        fc_rows.append({"sn": i + 1, "item": name, "npr": npr, "usd": o(f"fc[{name}].usd", npr / r_fc),
                        "formula": row.get("formula") or None, "remark": row.get("remark") or ""})
    fc_total = {k: o(f"fc.total.{k}", sum(r[k] for r in fc_rows)) for k in ("npr", "usd")}

    def fc_item(prefix):
        for r in fc_rows:
            if r["item"].strip().lower().startswith(prefix):
                return r["npr"]
        return 0.0

    # 2. PL Report.
    pl_in = data.get("pl") or {}
    b3 = _opt(pl_in.get("on_board_sales"))
    b5 = _opt(pl_in.get("raw_materials"))
    b10 = _opt(pl_in.get("rent"))
    b11 = _opt(pl_in.get("salary"))
    lines = {
        "on_board_sales": b3 if b3 is not None else summary["on_board_sales"],
        "raw_materials": b5 if b5 is not None else vc_total["total_cost"],
        "electricity": _num(pl_in.get("electricity")),
        "fuel_burn": _num(pl_in.get("fuel_burn")),
        "rent": b10 if b10 is not None else fc_item("rent"),
        "salary": b11 if b11 is not None else fc_item("salary"),
    }
    lines["variable_cost"] = o("pl.variable_cost.npr", lines["raw_materials"] + lines["electricity"] + lines["fuel_burn"])  # B4=B5+B6+B7
    lines["contribution_margin"] = o("pl.contribution_margin.npr", lines["on_board_sales"] - lines["variable_cost"])        # B8=B3-B4
    lines["fixed_cost"] = o("pl.fixed_cost.npr", lines["rent"] + lines["salary"])                                            # B9=B10+B11
    lines["profit"] = o("pl.profit.npr", lines["contribution_margin"] - lines["fixed_cost"])                                  # B12=B8-B9
    pl = {k: {"npr": v, "usd": o(f"pl.{k}.usd", v / r_pl)} for k, v in lines.items()}
    pl["linked"] = {"on_board_sales": b3 is None, "raw_materials": b5 is None, "rent": b10 is None, "salary": b11 is None}

    # 5. COMPARISON: previous month against this month, sector by sector.
    comp_in = data.get("comparison") or {}
    previous = {r.get("sector"): r for r in comp_in.get("previous") or []}
    comp_rows = []
    for s in sectors:
        key = f"cmp[{s['sector']}]"
        p = previous.get(s["sector"]) or {}
        c, d, f = _num(p.get("usd")), _num(p.get("pax")), _num(p.get("flights"))
        e = o(f"{key}.prev_spp", _div(c, d))
        g = o(f"{key}.usd", s["usd"])
        h = o(f"{key}.pax", s["pax"])
        j = o(f"{key}.flights", s["flights"])
        i_ = o(f"{key}.spp", _div(g, h))
        comp_rows.append({"region": s["region"], "sector": s["sector"],
                          "prev_usd": c, "prev_pax": d, "prev_spp": e, "prev_flights": f,
                          "usd": g, "pax": h, "spp": i_, "flights": j,
                          "change_flights": o(f"{key}.change_flights", _div(j - f, j)),   # K=(J-F)/J
                          "change_pax": o(f"{key}.change_pax", _div(h - d, h)),           # L=(H-D)/H
                          "change_spp": o(f"{key}.change_spp", i_ - e)})                  # M=I-E
    comp_total = {k: o(f"cmp.total.{k}", sum(r[k] for r in comp_rows))
                  for k in ("prev_usd", "prev_pax", "prev_spp", "prev_flights", "usd", "pax", "spp", "flights")}

    # 6. Graph: item-wise contribution margin in USD, Pareto order.
    ranked = sorted(({"item": r["item"], "cm_usd": r["cm_usd"]} for r in vc_rows), key=lambda r: -r["cm_usd"])
    positive = sum(r["cm_usd"] for r in ranked if r["cm_usd"] > 0)
    running = 0.0
    for r in ranked:
        running += max(r["cm_usd"], 0)
        r["cumulative_pct"] = _div(running, positive)

    return {
        "vc": {"rows": vc_rows, "total": vc_total},
        "pl": pl,
        "fc": {"rows": fc_rows, "total": fc_total},
        "spp": {"sectors": sectors, "total": spp_total, "pivot": pivot, "pivot_total": pivot_total,
                "summary": summary, "frequency": frequency, "frequency_total": frequency_total,
                "fleet": fleet, "fleet_total": fleet_total},
        "comparison": {"rows": comp_rows, "total": comp_total},
        "graph": {"items": [{"item": r["item"], "cm_usd": r["cm_usd"]} for r in vc_rows], "pareto": ranked},
        "overridden": sorted(used),
    }


# --------------------------------------------------------------------------- #
# Building a month from the system
# --------------------------------------------------------------------------- #
def _bounds(year, month):
    start = date(year, month, 1)
    end = date(year + (month == 12), month % 12 + 1, 1)
    return start.isoformat(), (end.fromordinal(end.toordinal() - 1)).isoformat()


def usd_rate(connection, year, month):
    """The finance USD rate in force on the 1st of the month (else the latest
    before the month ends), NPR per 1 USD."""
    start, end = _bounds(year, month)
    for on in (start, end):
        row = connection.execute(
            """SELECT rate_to_npr, unit FROM exchange_rates WHERE currency_code='USD' AND active=1
               AND effective_from <= ? AND (effective_to IS NULL OR effective_to >= ?)
               ORDER BY effective_from DESC, id DESC LIMIT 1""", (on, on)).fetchone()
        if row:
            return round(float(row["rate_to_npr"]) / (float(row["unit"] or 1) or 1), 4)
    row = connection.execute(
        "SELECT rate_to_npr, unit FROM exchange_rates WHERE currency_code='USD' AND effective_from <= ? "
        "ORDER BY effective_from DESC, id DESC LIMIT 1", (end,)).fetchone()
    return round(float(row["rate_to_npr"]) / (float(row["unit"] or 1) or 1), 4) if row else None


def _stored(connection, year, month):
    row = connection.execute("SELECT * FROM detailed_reports WHERE year=? AND month=?", (year, month)).fetchone()
    return dict(row) if row else None


def system_figures(connection, year, month):
    """What the system knows about the month: sold quantities, the sales by
    sector, passengers, flights and aircraft."""
    from routers.analytics import hub_of, station_of
    start, end = _bounds(year, month)
    flights = [dict(r) for r in connection.execute(
        """SELECT f.id, f.origin, f.destination, f.direction, f.linked_flight_id, f.passengers, f.aircraft_type,
                  COALESCE((SELECT SUM(s.npr_amount) FROM sales s WHERE s.flight_id=f.id AND s.sale_type='NORMAL'),0) AS revenue
           FROM flights f WHERE f.flight_date BETWEEN ? AND ?""", (start, end))]
    hub = hub_of(flights) if flights else "KTM"
    sectors = {}
    for f in flights:
        station, _leg = station_of(f, hub)
        key = f"{hub}-{station}-{hub}" if "-" not in station else station
        s = sectors.setdefault(key, {"sector": key, "total_sales": 0.0, "pax": 0, "flights": 0, "a320": 0, "a319": 0})
        s["total_sales"] += float(f["revenue"] or 0)
        s["pax"] += int(f["passengers"] or 0)
        # A round trip is one flight on the report (frequency); one-way legs count once each.
        if f["direction"] != "RETURN" or not f["linked_flight_id"]:
            s["flights"] += 1
            kind = (f["aircraft_type"] or "").upper()
            if "319" in kind:
                s["a319"] += 1
            elif "320" in kind or "321" in kind:
                s["a320"] += 1
    ids = [f["id"] for f in flights]
    sold = {}
    if ids:
        marks = ",".join("?" * len(ids))
        for r in connection.execute(
                f"""SELECT product_id, SUM(quantity) q FROM sales WHERE sale_type='NORMAL' AND product_id IS NOT NULL
                    AND flight_id IN ({marks}) GROUP BY product_id""", ids):
            sold[r["product_id"]] = sold.get(r["product_id"], 0) + int(r["q"] or 0)
        # A combo sells its items: each item is counted in the item's sold quantity.
        for r in connection.execute(
                f"""SELECT bi.product_id, SUM(s.quantity * bi.quantity) q FROM sales s
                    JOIN bundle_items bi ON bi.bundle_id=s.bundle_id
                    WHERE s.sale_type='NORMAL' AND s.bundle_id IS NOT NULL AND s.flight_id IN ({marks})
                    GROUP BY bi.product_id""", ids):
            sold[r["product_id"]] = sold.get(r["product_id"], 0) + int(r["q"] or 0)
    products = [dict(r) for r in connection.execute(
        "SELECT id, product_name, cost, selling_price, active FROM products ORDER BY id")]
    items = [{"item": p["product_name"], "cost_price": round(float(p["cost"] or 0), 4), "qty": sold.get(p["id"], 0),
              "sales_price": round(float(p["selling_price"] or 0), 4), "product_id": p["id"]}
             for p in products if p["active"] or sold.get(p["id"])]
    live = bool(ids) and any(f["revenue"] for f in flights)
    # Before OBS: the manual consumption records of the month, if uploaded.
    if not live:
        try:
            hist = [dict(r) for r in connection.execute(
                """SELECT product_name, MAX(cost_price) cost, SUM(quantity) q, MAX(sales_price) price
                   FROM sales_history WHERE year=? AND month=? GROUP BY product_name ORDER BY MIN(rowid)""",
                (year, month))]
        except Exception:  # noqa: BLE001 - table not there yet
            hist = []
        if hist:
            items = [{"item": h["product_name"], "cost_price": _num(h["cost"]), "qty": int(h["q"] or 0),
                      "sales_price": _num(h["price"]), "product_id": None} for h in hist]
    return {"hub": hub, "sectors": sectors, "items": items, "live": live, "flights": len(flights)}


def generate(connection, year, month, keep: dict | None = None) -> dict:
    """The month as the system has it. `keep` is a saved report whose typed-in
    figures (costs, rent, notes, overrides...) are carried over."""
    fig = system_figures(connection, year, month)
    rate = usd_rate(connection, year, month)
    py, pm = _prev(year, month)
    prev_saved = _stored(connection, py, pm)
    prev_data = json.loads(prev_saved["data"]) if prev_saved else None
    if not rate:
        rate = (prev_data or {}).get("rates", {}).get("vc") or 140
    base = copy.deepcopy(keep) if keep else {}

    # VC: keep the saved order of the items; new items are added at the end.
    order = [r.get("item") for r in (base.get("vc") or (prev_data or {}).get("vc") or [])]
    by_name = {i["item"]: i for i in fig["items"]}
    vc = [by_name.pop(n) for n in order if n in by_name]
    vc += list(by_name.values())
    if keep:
        # Typed-in cost / sales prices stay as they were edited.
        kept = {r.get("item"): r for r in keep.get("vc") or []}
        for r in vc:
            k = kept.get(r["item"])
            if k and k.get("edited"):
                r.update({"cost_price": k.get("cost_price"), "qty": k.get("qty"), "sales_price": k.get("sales_price"), "edited": True})
        vc += [r for r in keep.get("vc") or [] if r.get("item") not in {x["item"] for x in vc}]

    names = sorted(set(fig["sectors"]) | {f"{fig['hub']}-{s}-{fig['hub']}" for s in DEFAULT_STATIONS}, key=_sector_sort_key)
    kept_sectors = {r.get("sector"): r for r in ((base.get("spp") or {}).get("sectors") or [])}
    sectors = []
    for name in names:
        s = fig["sectors"].get(name, {})
        k = kept_sectors.get(name) or {}
        row = {"region": region_of(name), "sector": name,
               "net_sales": k.get("net_sales") if k.get("net_sales") not in (None, "") else None,
               "pax": s.get("pax", 0), "flights": s.get("flights", 0)}
        if k.get("rate"):
            row["rate"] = k["rate"]
        sectors.append(row)
    pivot = [{"sector": n, "total_sales": round(s["total_sales"], 2), "cc": round(s["total_sales"] * COMMISSION_RATE, 2)}
             for n, s in sorted(fig["sectors"].items()) if s["total_sales"]]
    frequency = [{"sector": n, "frequency": fig["sectors"].get(n, {}).get("flights", 0),
                  "uplift_pax": fig["sectors"].get(n, {}).get("pax", 0)} for n in names]
    fleet = [{"sector": n, "permission": "Schedule", "a320": s["a320"], "a319": s["a319"], "type": "Pax flight"}
             for n, s in sorted(fig["sectors"].items(), key=lambda kv: _sector_sort_key(kv[0])) if s["flights"]]

    prev_rows = []
    if prev_data:
        pc = compute(prev_data)
        prev_rows = [{"sector": r["sector"], "usd": r["usd"], "pax": r["pax"], "flights": r["flights"]}
                     for r in pc["spp"]["sectors"]]
    elif keep:
        prev_rows = ((keep.get("comparison") or {}).get("previous")) or []
    else:
        # The previous month straight from the system, when nothing is saved for it.
        pfig = system_figures(connection, py, pm)
        prate = usd_rate(connection, py, pm) or rate
        for n, s in pfig["sectors"].items():
            net = s["total_sales"] * (1 - COMMISSION_RATE)
            prev_rows.append({"sector": n, "usd": net / prate, "pax": s["pax"], "flights": s["flights"]})

    old_spp = base.get("spp") or {}
    old_pl = base.get("pl") or {}
    data = {
        "version": 1,
        "period": {"year": year, "month": month},
        "rates": base.get("rates") or {"vc": rate, "pl": rate, "fc": rate, "spp": rate},
        "vc": vc,
        "pl": {"on_board_sales": old_pl.get("on_board_sales"), "raw_materials": old_pl.get("raw_materials"),
               "electricity": old_pl.get("electricity", 0), "fuel_burn": old_pl.get("fuel_burn", 0),
               "rent": old_pl.get("rent"), "salary": old_pl.get("salary")},
        "fc": base.get("fc") or (prev_data or {}).get("fc") or {"items": copy.deepcopy(DEFAULT_FC), "notes": DEFAULT_FC_NOTES},
        "spp": {"sectors": sectors, "pivot": pivot,
                "case_amount": old_spp.get("case_amount", 0), "no_of_case": old_spp.get("no_of_case", 0),
                "note": old_spp.get("note", ""), "frequency": frequency, "fleet": fleet},
        "comparison": {"previous": prev_rows, "previous_label": f"{MONTHS_UPPER[pm - 1]} {py}"},
        "system": {"live": fig["live"], "flights": fig["flights"], "rate_from_finance": bool(usd_rate(connection, year, month))},
        # The administrator's typed-over formula cells and renamed headings stay.
        "overrides": base.get("overrides") or {},
        "labels": base.get("labels") or {},
    }
    return data


# --------------------------------------------------------------------------- #
# Reading an uploaded workbook in the same layout
# --------------------------------------------------------------------------- #
MONTH_RE = re.compile(r"\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?\s*'?(\d{2,4})", re.I)
SECTOR_RE = re.compile(r"^[A-Z]{3}(-[A-Z]{3}){1,2}$")


def _find_sheet(wb, *prefixes):
    for ws in wb.worksheets:
        t = ws.title.strip().lower()
        if any(t.startswith(p) for p in prefixes):
            return ws
    return None


def _divisor(formula):
    m = re.search(r"/\s*([\d.]+)\s*$", str(formula or ""))
    return float(m.group(1)) if m else None


def detect_month(wb):
    for ws, cell in ((_find_sheet(wb, "pl report"), "A1"), (_find_sheet(wb, "vc report"), "A1"),
                     (_find_sheet(wb, "sales per pax"), "A1")):
        if ws is None:
            continue
        m = MONTH_RE.search(str(ws[cell].value or "")) or MONTH_RE.search(ws.title)
        if m:
            y = int(m.group(2))
            return (2000 + y if y < 100 else y), [x.lower() for x in MONTHS].index(m.group(1)[:3].lower()) + 1
    return None


def parse_upload(content: bytes, year: int, month: int) -> dict:
    try:
        wb_v = load_workbook(BytesIO(content), data_only=True)
        wb_f = load_workbook(BytesIO(content), data_only=False)
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=f"Could not read the workbook: {exc}")
    vc_v, vc_f = _find_sheet(wb_v, "vc report"), _find_sheet(wb_f, "vc report")
    if vc_v is None:
        raise HTTPException(status_code=400, detail='No "VC report" sheet. Upload the OBS P&L report workbook.')
    data = {"version": 1, "period": {"year": year, "month": month}, "rates": {}, "vc": [], "pl": {},
            "fc": {"items": [], "notes": ""}, "spp": {"sectors": [], "pivot": [], "frequency": [], "fleet": [],
                                                      "case_amount": 0, "no_of_case": 0, "note": ""},
            "comparison": {"previous": [], "previous_label": ""}}

    # VC report
    head = None
    for r in range(1, min(vc_v.max_row, 10) + 1):
        if str(vc_v.cell(r, 2).value or "").strip().lower().startswith("items name"):
            head = r
            break
    head = head or 2
    for r in range(head + 1, vc_v.max_row + 1):
        name = vc_v.cell(r, 2).value
        if not name or not str(name).strip() or not isinstance(vc_v.cell(r, 1).value, (int, float)):
            continue        # item rows carry an SL.No; the total row does not
        data["vc"].append({"item": str(name).strip(), "cost_price": _num(vc_v.cell(r, 3).value),
                           "qty": _num(vc_v.cell(r, 4).value), "sales_price": _num(vc_v.cell(r, 7).value),
                           "product_id": None})
        if "vc" not in data["rates"]:
            d = _divisor(vc_f.cell(r, 6).value) or _divisor(vc_f.cell(r, 9).value)
            if d:
                data["rates"]["vc"] = d

    # PL Report
    pl_v, pl_f = _find_sheet(wb_v, "pl report"), _find_sheet(wb_f, "pl report")
    if pl_v is not None:
        keys = [("on board sales", "on_board_sales"), ("raw material", "raw_materials"), ("electric", "electricity"),
                ("fuel", "fuel_burn"), ("rent", "rent"), ("salary", "salary")]
        for r in range(1, pl_v.max_row + 1):
            label = str(pl_v.cell(r, 1).value or "").strip().lower()
            for prefix, key in keys:
                if label.startswith(prefix) and key not in data["pl"]:
                    value = pl_v.cell(r, 2).value
                    # A formula never calculated (file not opened in Excel) stays linked.
                    data["pl"][key] = None if value is None and str(pl_f.cell(r, 2).value or "").startswith("=") else _num(value)
                    d = _divisor(pl_f.cell(r, 3).value)
                    if d and "pl" not in data["rates"]:
                        data["rates"]["pl"] = d
    # Typed-in figures that equal their linked formula are kept linked below.

    # FC to OBS
    fc_v, fc_f = _find_sheet(wb_v, "fc to obs"), _find_sheet(wb_f, "fc to obs")
    if fc_v is not None:
        notes = []
        for r in range(1, fc_v.max_row + 1):
            sn = fc_v.cell(r, 1).value
            item = fc_v.cell(r, 2).value
            if isinstance(sn, (int, float)) and item:
                formula = str(fc_f.cell(r, 3).value or "")
                data["fc"]["items"].append({
                    "item": str(item).strip(), "npr": _num(fc_v.cell(r, 3).value),
                    "formula": formula.lstrip("=") if formula.startswith("=") and eval_formula(formula) is not None else None,
                    "remark": str(fc_v.cell(r, 5).value or "").strip()})
                d = _divisor(fc_f.cell(r, 4).value)
                if d and "fc" not in data["rates"]:
                    data["rates"]["fc"] = d
            elif isinstance(sn, str) and sn.strip().lower().startswith(("note", "chiller")) or (
                    isinstance(sn, str) and r > 5 and sn.strip()):
                notes.append(sn.strip())
        data["fc"]["notes"] = "\n".join(notes)
    if not data["fc"]["items"]:
        data["fc"] = {"items": copy.deepcopy(DEFAULT_FC), "notes": DEFAULT_FC_NOTES}

    # Sales Per Pax
    sp_v, sp_f = _find_sheet(wb_v, "sales per pax"), _find_sheet(wb_f, "sales per pax")
    if sp_v is not None:
        region = None
        pivot_at = freq_at = None
        for r in range(1, sp_v.max_row + 1):
            a = sp_v.cell(r, 1).value
            b = str(sp_v.cell(r, 2).value or "").strip()
            if isinstance(a, str) and a.strip() and not a.strip().lower().startswith(("sector", "pax detail", "grand", "note", "row labels")):
                if not SECTOR_RE.match(a.strip()):
                    region = a.strip()
            if isinstance(a, str) and a.strip().lower() == "row labels":
                pivot_at = r
            if isinstance(a, str) and a.strip().lower().startswith("note"):
                data["spp"]["note"] = a.strip()
            if SECTOR_RE.match(b) and pivot_at is None:
                raw_c = sp_v.cell(r, 3).value
                uncached = raw_c is None and str(sp_f.cell(r, 3).value or "").startswith("=")
                data["spp"]["sectors"].append({
                    "region": region or region_of(b), "sector": b, "net_sales": None if uncached else _num(raw_c),
                    "pax": _num(sp_v.cell(r, 5).value), "flights": _num(sp_v.cell(r, 7).value)})
                d = _divisor(sp_f.cell(r, 4).value)
                if d and "spp" not in data["rates"]:
                    data["rates"]["spp"] = d
                if d:
                    data["spp"]["sectors"][-1]["rate"] = d
            for c in range(1, min(sp_v.max_column, 16) + 1):
                v = str(sp_v.cell(r, c).value or "").strip().lower()
                if v == "case amount":
                    data["spp"]["case_amount"] = _num(sp_v.cell(r, c + 1).value)
                elif v.startswith("no. of case") or v.startswith("no of case"):
                    data["spp"]["no_of_case"] = _num(sp_v.cell(r, c + 1).value)
                elif v == "frequency":
                    freq_at = (r, c)
        if pivot_at:
            for r in range(pivot_at + 1, sp_v.max_row + 1):
                a = str(sp_v.cell(r, 1).value or "").strip()
                if not a or a.lower().startswith("grand"):
                    break
                data["spp"]["pivot"].append({"sector": a, "total_sales": _num(sp_v.cell(r, 2).value),
                                             "cc": _num(sp_v.cell(r, 3).value)})
        if freq_at:
            r0, c0 = freq_at
            for r in range(r0 + 1, sp_v.max_row + 1):
                s = str(sp_v.cell(r, c0 - 1).value or "").strip()
                if not s or s.lower().startswith("total"):
                    if s.lower().startswith("total"):
                        break
                    continue
                data["spp"]["frequency"].append({"sector": s, "frequency": _num(sp_v.cell(r, c0).value),
                                                 "uplift_pax": _num(sp_v.cell(r, c0 + 1).value)})
        # Rows on the sheet's own rate need no rate of their own.
        for s in data["spp"]["sectors"]:
            if s.get("rate") == data["rates"].get("spp"):
                s.pop("rate", None)
        # A sector figure equal to its line in the sales summary stays linked to it.
        pv = {p["sector"]: p["total_sales"] - p["cc"] for p in data["spp"]["pivot"]}
        for s in data["spp"]["sectors"]:
            if s["net_sales"] is None:
                continue
            if s["sector"] in pv and abs(pv[s["sector"]] - s["net_sales"]) < 1e-6:
                s["net_sales"] = None
            elif not s["net_sales"]:
                s["net_sales"] = None if s["sector"] not in pv else 0.0

    # COMPARISON: the previous month's columns.
    cp_v = _find_sheet(wb_v, "comparison")
    if cp_v is not None:
        data["comparison"]["previous_label"] = re.sub(r"(?i)^pax detail for\s*", "", str(cp_v["C1"].value or "")).strip()
        for r in range(3, cp_v.max_row + 1):
            s = str(cp_v.cell(r, 2).value or "").strip()
            if SECTOR_RE.match(s):
                data["comparison"]["previous"].append({"sector": s, "usd": _num(cp_v.cell(r, 3).value),
                                                       "pax": _num(cp_v.cell(r, 4).value),
                                                       "flights": _num(cp_v.cell(r, 6).value)})

    first = data["rates"].get("vc") or data["rates"].get("pl") or 140
    for key in ("vc", "pl", "fc", "spp"):
        data["rates"].setdefault(key, first)

    # PL lines equal to what their formula gives stay linked (On Board Sales,
    # raw materials, rent, salary); anything else is kept as typed.
    calc = compute({**data, "pl": {k: None for k in ("on_board_sales", "raw_materials", "rent", "salary")}})
    pl = {"electricity": data["pl"].get("electricity", 0), "fuel_burn": data["pl"].get("fuel_burn", 0)}
    for key in ("on_board_sales", "raw_materials", "rent", "salary"):
        v = data["pl"].get(key)
        if isinstance(v, (int, float)) and not math.isfinite(v):
            v = None
        pl[key] = None if v is None or abs(v - calc["pl"][key]["npr"]) < 1e-6 else v
    data["pl"] = pl
    if not data["vc"]:
        raise HTTPException(status_code=400, detail="The VC report sheet has no items.")
    return data


# --------------------------------------------------------------------------- #
# Excel download: same sheets, same layout, live formulas
# --------------------------------------------------------------------------- #
THIN = Side(style="thin", color="000000")
BOX = Border(left=THIN, right=THIN, top=THIN, bottom=THIN)
HEAD_FILL = PatternFill("solid", fgColor="DDEBF7")
BOLD = Font(bold=True)
NUM = '#,##0.00'
PCT = '0.00%'


def _box(ws, ref):
    for row in ws[ref]:
        for c in row:
            c.border = BOX


def _head(ws, ref):
    for row in ws[ref]:
        for c in row:
            c.font = BOLD
            c.fill = HEAD_FILL
            c.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
            c.border = BOX


def build_workbook(year, month, data) -> Workbook:
    calc = compute(data)
    mon, MON = MONTHS[month - 1], MONTHS_UPPER[month - 1]
    py, pm = _prev(year, month)
    rates = data["rates"]
    r_vc, r_pl, r_fc, r_spp = (_num(rates.get(k), 140) or 140 for k in ("vc", "pl", "fc", "spp"))
    wb = Workbook()
    ovr = data.get("overrides") or {}
    labels = data.get("labels") or {}

    def fx(path, formula):
        """A cell the administrator typed over is written as that figure."""
        v = ovr.get(path)
        return _num(v) if v not in (None, "") else formula

    def L(key, default):
        v = labels.get(key)
        return v if isinstance(v, str) and v.strip() else default

    # 1. VC report
    ws = wb.active
    ws.title = f"VC report {mon} {year}"
    vc_title = ws.title
    last_day = _bounds(year, month)[1][-2:]
    ws["A1"] = L("vc.title", f" Sales Report \n{mon} 1-{int(last_day)}, {year}")
    ws.merge_cells("A1:K1")
    ws["A1"].alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
    ws["A1"].font = Font(bold=True, size=13)
    ws.row_dimensions[1].height = 36
    heads = ["SL.No", "Items Name", "Cost Price\nInclusive Vat", "Total Sold Qty (in pcs.)", "Total Cost Price \n(CP)",
             "Total Cost Price (CP USD)", "Sales Price", "Total Sales \nAmount(SP)", "Total Sales \nAmount (SP USD)",
             "Item Wise Contribution Margin in USD ", "contribution margin %"]
    vc_keys = ["sl", "item", "cost_price", "qty", "total_cost", "total_cost_usd", "sales_price", "total_sales",
               "total_sales_usd", "cm_usd", "cm_pct"]
    for i, h in enumerate(heads, 1):
        ws.cell(2, i, L(f"vc.col.{vc_keys[i - 1]}", h))
    _head(ws, "A2:K2")
    rows = data["vc"]
    for i, row in enumerate(rows):
        r = 3 + i
        ws.cell(r, 1, i + 1)
        ws.cell(r, 2, row.get("item"))
        ws.cell(r, 3, _num(row.get("cost_price")))
        ws.cell(r, 4, _num(row.get("qty")))
        k = f"vc[{row.get('item') or ''}]"
        ws.cell(r, 5, fx(f"{k}.total_cost", f"=C{r}*D{r}"))
        ws.cell(r, 6, fx(f"{k}.total_cost_usd", f"=E{r}/{r_vc:g}"))
        ws.cell(r, 7, _num(row.get("sales_price")))
        ws.cell(r, 8, fx(f"{k}.total_sales", f"=G{r}*D{r}"))
        ws.cell(r, 9, fx(f"{k}.total_sales_usd", f"=H{r}/{r_vc:g}"))
        ws.cell(r, 10, fx(f"{k}.cm_usd", f"=I{r}-F{r}"))
        ws.cell(r, 11, fx(f"{k}.cm_pct", f"=IF(I{r}=0,0,(I{r}-F{r})/I{r})"))
        for c in (3, 5, 6, 7, 8, 9, 10):
            ws.cell(r, c).number_format = NUM
        ws.cell(r, 11).number_format = PCT
    last = 2 + len(rows)
    tot = last + 1
    ws.cell(tot, 2, "Total").font = BOLD
    for c in (4, 5, 6, 8, 9, 10):
        col = get_column_letter(c)
        ws.cell(tot, c, fx(f"vc.total.{vc_keys[c - 1]}", f"=SUM({col}3:{col}{last})")).font = BOLD
        ws.cell(tot, c).number_format = NUM
    ws.cell(tot, 11, fx("vc.total.cm_pct", f"=IF(I{tot}=0,0,J{tot}/I{tot})")).number_format = PCT
    _box(ws, f"A3:K{tot}")
    for col, w in zip("ABCDEFGHIJK", (7, 30, 13, 13, 15, 15, 11, 15, 15, 17, 13)):
        ws.column_dimensions[col].width = w
    ws.row_dimensions[2].height = 45
    vc_cp_total = f"'{vc_title}'!E{tot}"

    # 4 (built before PL, which links to it). Sales Per Pax
    sp = wb.create_sheet(f"Sales Per Pax {year} {mon}")
    sp_title = sp.title
    sp["A1"] = L("spp.title", f"Pax Detail for {mon} {year}")
    sp.merge_cells("A1:G1")
    sp["A1"].font = Font(bold=True, size=13)
    sp["A1"].alignment = Alignment(horizontal="center")
    for col, key, h in zip("ABCDEFG", ("sector", None, "net_sales", "usd", "pax", "spp", "flights"),
                           ("Sector", None, "Amount in NPR", "Amount in USD", "No. Of Pax", "Sales per Pax", "No. Of Flights")):
        if h:
            sp[f"{col}2"] = L(f"spp.col.{key}", h)
    sp.merge_cells("A2:B2")
    _head(sp, "A2:G2")
    sectors = calc["spp"]["sectors"]
    first_row = 3
    pivot_rows = calc["spp"]["pivot"]
    pivot_start = first_row + len(sectors) + 4          # leaves room for Grand Total and the note
    sector_row = {}
    r = first_row
    region_start = None
    for idx, s in enumerate(sectors):
        sector_row[s["sector"]] = r
        sp.cell(r, 2, s["sector"])
        if s["net_sales_linked"]:
            if s["sector"] in {p["sector"] for p in pivot_rows}:
                sp.cell(r, 3, f'=SUMIF($A${pivot_start + 1}:$A${pivot_start + len(pivot_rows)},B{r},$D${pivot_start + 1}:$D${pivot_start + len(pivot_rows)})')
            else:
                sp.cell(r, 3, 0)
        else:
            sp.cell(r, 3, s["net_sales"])
        row_rate = _num((data["spp"]["sectors"][idx] if idx < len(data["spp"]["sectors"]) else {}).get("rate"), 0) or r_spp
        sp.cell(r, 4, fx(f"spp[{s['sector']}].usd", f"=C{r}/{row_rate:g}"))
        sp.cell(r, 5, s["pax"])
        sp.cell(r, 6, fx(f"spp[{s['sector']}].spp", f"=IF(E{r}=0,0,D{r}/E{r})"))
        sp.cell(r, 7, s["flights"])
        for c in (3, 4):
            sp.cell(r, c).number_format = NUM
        sp.cell(r, 6).number_format = '0.00'
        if region_start is None or sectors[region_start]["region"] != s["region"]:
            region_start = idx
        is_last = idx == len(sectors) - 1 or sectors[idx + 1]["region"] != s["region"]
        if is_last:
            top = first_row + region_start
            sp.cell(top, 1, s["region"])
            if r > top:
                sp.merge_cells(f"A{top}:A{r}")
            sp.cell(top, 1).alignment = Alignment(vertical="center", wrap_text=True)
        r += 1
    gt = r
    sp.cell(gt, 1, "Grand Total").font = BOLD
    for c, key in zip("CDEFG", ("net_sales", "usd", "pax", "spp", "flights")):
        sp[f"{c}{gt}"] = fx(f"spp.total.{key}", f"=SUM({c}{first_row}:{c}{gt - 1})")
        sp[f"{c}{gt}"].font = BOLD
        sp[f"{c}{gt}"].number_format = NUM if c in "CD" else ('0.00' if c == "F" else '0')
    _box(sp, f"A{first_row}:G{gt}")
    if data["spp"].get("note"):
        sp.cell(gt + 1, 1, data["spp"]["note"])
    # The sales summary by sector (the pivot of the cart filling sheet).
    p0 = pivot_start
    for col, key, h in zip("ABCD", ("sector", "total", "cc", "net"), ("Row Labels", "Sum of Total Sales", "Sum of CC(10%)", "Sum of Net Sales")):
        sp[f"{col}{p0}"] = L(f"spp.pivot.col.{key}", h)
    _head(sp, f"A{p0}:D{p0}")
    for i, p in enumerate(pivot_rows):
        rr = p0 + 1 + i
        sp.cell(rr, 1, p["sector"])
        sp.cell(rr, 2, p["total_sales"])
        sp.cell(rr, 3, p["cc"])
        sp.cell(rr, 4, fx(f"pivot[{p['sector']}].net_sales", f"=B{rr}-C{rr}"))
        for c in (2, 3, 4):
            sp.cell(rr, c).number_format = NUM
    pg = p0 + 1 + len(pivot_rows)
    sp.cell(pg, 1, "Grand Total").font = BOLD
    for c, key in zip("BCD", ("total_sales", "cc", "net_sales")):
        sp[f"{c}{pg}"] = fx(f"pivot.total.{key}", f"=SUM({c}{p0 + 1}:{c}{pg - 1})" if pivot_rows else 0)
        sp[f"{c}{pg}"].font = BOLD
        sp[f"{c}{pg}"].number_format = NUM
    _box(sp, f"A{p0 + 1}:D{pg}")
    sp[f"F{p0}"] = f"{mon}'{str(year)[2:]}"
    sp[f"F{p0}"].font = BOLD
    summary = [(L("spp.summary.total_sales", "Total Sales"), fx("spp.summary.total_sales", f"=B{pg}")),
               (L("spp.summary.cc", "CC(10%)"), fx("spp.summary.cc", f"=C{pg}")),
               (L("spp.summary.net_sales", "Net Sales"), fx("spp.summary.net_sales", f"=D{pg}")),
               (L("spp.summary.case_amount", "Case amount"), _num(data["spp"].get("case_amount"))),
               (L("spp.summary.no_of_case", "No. of Case "), _num(data["spp"].get("no_of_case")))]
    for i, (label, value) in enumerate(summary):
        sp.cell(p0 + 1 + i, 6, label)
        sp.cell(p0 + 1 + i, 7, value).number_format = NUM if i < 4 else '0'
    _box(sp, f"F{p0 + 1}:G{p0 + 5}")
    obs_row = max(pg, p0 + 5) + 2
    sp.cell(obs_row, 5, L("spp.summary.on_board_sales", "On Board Sales")).font = BOLD
    sp.cell(obs_row, 6, fx("spp.summary.on_board_sales", f"=G{p0 + 3}+G{p0 + 4}")).number_format = NUM  # Net Sales + Case amount
    sp.cell(obs_row, 6).font = BOLD
    obs_ref = f"'{sp_title}'!F{obs_row}"
    # Frequency / uplift pax
    f0 = obs_row + 2
    sp.cell(f0, 10, L("spp.freq.title", f"Month: {mon} {year}")).font = BOLD
    sp.merge_cells(start_row=f0, start_column=10, end_row=f0, end_column=12)
    for i, (key, h) in enumerate((("sector", "Sector"), ("f", "Frequency"), ("p", "Uplift Pax"))):
        sp.cell(f0 + 1, 10 + i, L(f"spp.freq.col.{key}", h))
    _head(sp, f"J{f0 + 1}:L{f0 + 1}")
    freq = calc["spp"]["frequency"]
    for i, fr in enumerate(freq):
        sp.cell(f0 + 2 + i, 10, fr["sector"])
        sp.cell(f0 + 2 + i, 11, fr["frequency"])
        sp.cell(f0 + 2 + i, 12, fr["uplift_pax"])
    ft = f0 + 2 + len(freq)
    sp.cell(ft, 10, "Total").font = BOLD
    sp.cell(ft, 11, fx("frequency.total.frequency", f"=SUM(K{f0 + 2}:K{ft - 1})" if freq else 0)).font = BOLD
    sp.cell(ft, 12, fx("frequency.total.uplift_pax", f"=SUM(L{f0 + 2}:L{ft - 1})" if freq else 0)).font = BOLD
    _box(sp, f"J{f0 + 2}:L{ft}")
    # Flights by aircraft
    fl = calc["spp"]["fleet"]
    if fl:
        a0 = f0
        for i, (key, h) in enumerate((("period", "Period"), ("sector", "Sector"), ("perm", "Flight Permission"), ("total", "Total"),
                                      ("a320", "A320"), ("a319", "A319"), ("type", "Flight Type"))):
            sp.cell(a0 + 1, 1 + i, L(f"spp.fleet.col.{key}", h))
        _head(sp, f"A{a0 + 1}:G{a0 + 1}")
        for i, x in enumerate(fl):
            rr = a0 + 2 + i
            sp.cell(rr, 2, x["sector"]); sp.cell(rr, 3, x["permission"])
            sp.cell(rr, 5, x["a320"]); sp.cell(rr, 6, x["a319"]); sp.cell(rr, 4, fx(f"fleet[{x['sector']}].total", f"=E{rr}+F{rr}"))
            sp.cell(rr, 7, x["type"])
        end = a0 + 1 + len(fl)
        sp.cell(a0 + 2, 1, f"{mon} 1-{int(last_day)}, {year}")
        if end > a0 + 2:
            sp.merge_cells(f"A{a0 + 2}:A{end}")
        sp.cell(a0 + 2, 1).alignment = Alignment(vertical="center", wrap_text=True)
        sp.cell(end + 1, 3, "Total").font = BOLD
        for c, key in zip("DEF", ("total", "a320", "a319")):
            sp[f"{c}{end + 1}"] = fx(f"fleet.total.{key}", f"=SUM({c}{a0 + 2}:{c}{end})")
            sp[f"{c}{end + 1}"].font = BOLD
        _box(sp, f"A{a0 + 2}:G{end + 1}")
    for col, w in zip("ABCDEFGHIJKL", (16, 16, 16, 14, 12, 13, 14, 3, 3, 16, 11, 11)):
        sp.column_dimensions[col].width = w

    # 3. FC to OBS
    fc = wb.create_sheet(f"FC to OBS {mon} {year}", 1)
    fc["A1"] = L("fc.title", "Estimated Fixed Cost")
    fc.merge_cells("A1:E1")
    fc["A1"].font = Font(bold=True, size=13)
    fc["A1"].alignment = Alignment(horizontal="center")
    for col, key, h in zip("ABCDE", ("sn", "item", "npr", "usd", "remark"), ("SN", "项目ITEM", "NPR", "USD", "备注Remark")):
        fc[f"{col}2"] = L(f"fc.col.{key}", h)
    _head(fc, "A2:E2")
    fc_rows = data["fc"].get("items") or []
    fc_ref = {}
    for i, item in enumerate(fc_rows):
        rr = 3 + i
        fc.cell(rr, 1, i + 1)
        fc.cell(rr, 2, item.get("item"))
        formula = item.get("formula")
        fc.cell(rr, 3, f"={formula}" if formula and eval_formula(formula) is not None else _num(item.get("npr")))
        fc.cell(rr, 4, fx(f"fc[{item.get('item') or ''}].usd", f"=C{rr}/{r_fc:g}"))
        fc.cell(rr, 5, item.get("remark") or "")
        fc.cell(rr, 3).number_format = NUM
        fc.cell(rr, 4).number_format = NUM
        key = str(item.get("item") or "").strip().lower()
        for prefix in ("rent", "salary"):
            if key.startswith(prefix) and prefix not in fc_ref:
                fc_ref[prefix] = f"'{fc.title}'!C{rr}"
    ftot = 3 + len(fc_rows)
    fc.cell(ftot, 2, "TOTAL合计").font = BOLD
    fc.cell(ftot, 3, fx("fc.total.npr", f"=SUM(C3:C{ftot - 1})")).number_format = NUM
    fc.cell(ftot, 4, fx("fc.total.usd", f"=SUM(D3:D{ftot - 1})")).number_format = NUM
    _box(fc, f"A3:E{ftot}")
    for i, line in enumerate(str(data["fc"].get("notes") or "").splitlines()):
        fc.cell(ftot + 3 + i, 1, line)
    for col, w in zip("ABCDE", (6, 22, 14, 12, 22)):
        fc.column_dimensions[col].width = w

    # 2. PL Report
    pl = wb.create_sheet(f"PL Report {year}", 1)
    pl["A1"] = L("pl.title", f"OBS PL Report of {mon} {year}")
    pl.merge_cells("A1:C1")
    pl["A1"].font = Font(bold=True, size=13)
    pl["A1"].alignment = Alignment(horizontal="center")
    for col, key, h in zip("ABC", ("item", "npr", "usd"), ("Item", "Amount in NPR", "Amount in USD")):
        pl[f"{col}2"] = L(f"pl.col.{key}", h)
    _head(pl, "A2:C2")
    pin = data.get("pl") or {}

    def linked(key, formula):
        v = _opt(pin.get(key))
        return v if v is not None else formula

    lines = [
        ("on_board_sales", "On Board Sales ", linked("on_board_sales", f"={obs_ref}")),
        ("variable_cost", "Variable Cost ( Goods cost)", fx("pl.variable_cost.npr", "=B5+B6+B7")),
        ("raw_materials", "Raw Materials", linked("raw_materials", f"={vc_cp_total}")),
        ("electricity", "ELECTRICITY", _num(pin.get("electricity"))),
        ("fuel_burn", "Fuel burn by extra two carts(50kg)", _num(pin.get("fuel_burn"))),
        ("contribution_margin", "Contribution Margin", fx("pl.contribution_margin.npr", "=B3-B4")),
        ("fixed_cost", "Fixed Cost:", fx("pl.fixed_cost.npr", "=B10+B11")),
        ("rent", "Rent", linked("rent", f"={fc_ref['rent']}" if "rent" in fc_ref else 0)),
        ("salary", "SALARY for 2 OBS coordinator", linked("salary", f"={fc_ref['salary']}" if "salary" in fc_ref else 0)),
        ("profit", "Profit ", fx("pl.profit.npr", "=B8-B9")),
    ]
    for i, (key, label, value) in enumerate(lines):
        rr = 3 + i
        pl.cell(rr, 1, L(f"pl.line.{key}", label))
        pl.cell(rr, 2, value).number_format = NUM
        pl.cell(rr, 3, fx(f"pl.{key}.usd", f"=B{rr}/{r_pl:g}")).number_format = NUM
        if key in ("on_board_sales", "variable_cost", "contribution_margin", "fixed_cost", "profit"):
            for c in (1, 2, 3):
                pl.cell(rr, c).font = BOLD
    _box(pl, "A3:C12")
    for col, w in zip("ABC", (36, 18, 16)):
        pl.column_dimensions[col].width = w

    # 5. COMPARISON
    cp = wb.create_sheet(f"COMPARISON {MONTHS[pm - 1]} {py}-{mon} {year}"[:31])
    prev_label = (data.get("comparison") or {}).get("previous_label") or f"{MONTHS_UPPER[pm - 1]} {py}"
    cp["A1"] = L("cmp.col.sector", "Sector")
    cp.merge_cells("A1:B2")
    cp["C1"] = f"Pax Detail for {prev_label}"
    cp.merge_cells("C1:F1")
    cp["G1"] = L("cmp.current_label", f"Pax Detail for {MON} {year}")
    cp.merge_cells("G1:J1")
    cp["K1"] = L("cmp.col.cf", "Change in No. of Flight ")
    cp.merge_cells("K1:K2")
    cp["L1"] = L("cmp.col.cp", "Change in No. of Pax")
    cp.merge_cells("L1:L2")
    cp["M1"] = L("cmp.col.cs", "Change in Sales per pax")
    cp.merge_cells("M1:M2")
    for col, key, h in zip("CDEFGHIJ", ("pu", "pp", "ps", "pf", "u", "p", "s", "f"),
                           ("Amount in USD", "No. Of Pax", "Sales per Pax ", "No. of Flight") * 2):
        cp[f"{col}2"] = L(f"cmp.col.{key}", h)
    _head(cp, "A1:M2")
    comp = calc["comparison"]["rows"]
    r = 3
    region_start = None
    for idx, c in enumerate(comp):
        cp.cell(r, 2, c["sector"])
        cp.cell(r, 3, c["prev_usd"]); cp.cell(r, 4, c["prev_pax"])
        k = f"cmp[{c['sector']}]"
        cp.cell(r, 5, fx(f"{k}.prev_spp", f"=IF(D{r}=0,0,C{r}/D{r})"))
        cp.cell(r, 6, c["prev_flights"])
        sr = sector_row.get(c["sector"])
        cp.cell(r, 7, fx(f"{k}.usd", f"=+'{sp_title}'!D{sr}"))
        cp.cell(r, 8, fx(f"{k}.pax", f"=+'{sp_title}'!E{sr}"))
        cp.cell(r, 9, fx(f"{k}.spp", f"=IF(H{r}=0,0,G{r}/H{r})"))
        cp.cell(r, 10, fx(f"{k}.flights", f"=+'{sp_title}'!G{sr}"))
        cp.cell(r, 11, fx(f"{k}.change_flights", f"=IF(J{r}=0,0,(J{r}-F{r})/J{r})"))
        cp.cell(r, 12, fx(f"{k}.change_pax", f"=IF(H{r}=0,0,(H{r}-D{r})/H{r})"))
        cp.cell(r, 13, fx(f"{k}.change_spp", f"=I{r}-E{r}"))
        for col in (3, 7):
            cp.cell(r, col).number_format = NUM
        for col in (5, 9, 13):
            cp.cell(r, col).number_format = '0.00'
        for col in (11, 12):
            cp.cell(r, col).number_format = PCT
        if region_start is None or comp[region_start]["region"] != c["region"]:
            region_start = idx
        if idx == len(comp) - 1 or comp[idx + 1]["region"] != c["region"]:
            top = 3 + region_start
            cp.cell(top, 1, c["region"])
            if r > top:
                cp.merge_cells(f"A{top}:A{r}")
            cp.cell(top, 1).alignment = Alignment(vertical="center", wrap_text=True)
        r += 1
    cp.cell(r, 1, "Grand Total").font = BOLD
    cp.merge_cells(f"A{r}:B{r}")
    for col, key in zip("CDEFGHIJ", ("prev_usd", "prev_pax", "prev_spp", "prev_flights", "usd", "pax", "spp", "flights")):
        cp[f"{col}{r}"] = fx(f"cmp.total.{key}", f"=SUM({col}3:{col}{r - 1})")
        cp[f"{col}{r}"].font = BOLD
        cp[f"{col}{r}"].number_format = NUM if col in "CG" else '0.00'
    _box(cp, f"A3:M{r}")
    for col, w in zip("ABCDEFGHIJKLM", (14, 15, 13, 11, 11, 11, 13, 11, 11, 11, 13, 13, 13)):
        cp.column_dimensions[col].width = w

    # 6. Graph
    g = wb.create_sheet(f"Graph {MON} {year}")
    for col, key, h in zip("ABC", ("sl", "item", "cm"), ("SL.No", "Items Name", "Item Wise Contribution Margin in USD ")):
        g[f"{col}1"] = L(f"graph.col.{key}", h)
    _head(g, "A1:C1")
    for i, row in enumerate(rows):
        g.cell(2 + i, 1, i + 1)
        g.cell(2 + i, 2, row.get("item"))
        g.cell(2 + i, 3, f"='{vc_title}'!J{3 + i}").number_format = NUM
    # Pareto: the items by margin, largest first, with the cumulative share.
    g["E1"], g["F1"], g["G1"] = "Items (largest first)", "Margin USD", "Cumulative %"
    _head(g, "E1:G1")
    pareto = calc["graph"]["pareto"]
    for i, p in enumerate(pareto):
        g.cell(2 + i, 5, p["item"])
        g.cell(2 + i, 6, round(p["cm_usd"], 4)).number_format = NUM
        g.cell(2 + i, 7, round(p["cumulative_pct"], 6)).number_format = PCT
    if pareto:
        n = len(pareto)
        bar = BarChart()
        bar.title = L("graph.title", "Item Wise Contribution Margin in USD")
        bar.y_axis.title = "USD"
        bar.add_data(Reference(g, min_col=6, min_row=1, max_row=1 + n), titles_from_data=True)
        bar.set_categories(Reference(g, min_col=5, min_row=2, max_row=1 + n))
        line = LineChart()
        line.add_data(Reference(g, min_col=7, min_row=1, max_row=1 + n), titles_from_data=True)
        line.y_axis.axId = 200
        line.y_axis.title = "Cumulative %"
        line.y_axis.crosses = "max"
        line.y_axis.number_format = '0%'
        bar += line
        bar.width, bar.height = 26, 13
        g.add_chart(bar, "I2")
    for col, w in zip("ABCDEFG", (7, 30, 20, 3, 30, 14, 14)):
        g.column_dimensions[col].width = w

    # Sheet order as in the workbook.
    order = [vc_title, pl.title, fc.title, sp_title, cp.title, g.title]
    wb._sheets = [wb[t] for t in order]
    return wb


# --------------------------------------------------------------------------- #
# Routes
# --------------------------------------------------------------------------- #
def _flatten(value, prefix=""):
    out = {}
    if isinstance(value, dict):
        for k, v in value.items():
            if k == "system":
                continue
            out.update(_flatten(v, f"{prefix}.{k}" if prefix else str(k)))
    elif isinstance(value, list):
        for i, v in enumerate(value):
            name = v.get("item") or v.get("sector") if isinstance(v, dict) else None
            out.update(_flatten(v, f"{prefix}[{name or i}]"))
    else:
        out[prefix] = value
    return out


def _diff(old, new):
    a, b = _flatten(old or {}), _flatten(new or {})
    changes = []
    for key in sorted(set(a) | set(b)):
        x, y = a.get(key), b.get(key)
        same = (x == y) or (isinstance(x, (int, float)) and isinstance(y, (int, float)) and abs(x - y) < 1e-9)
        if not same:
            changes.append({"field": key, "old": x, "new": y})
    return changes


def _check_period(year, month):
    if not (2000 <= year <= 2100 and 1 <= month <= 12):
        raise HTTPException(status_code=400, detail="Choose a valid month.")


def _response(connection, year, month, data, stored):
    history = [dict(r) for r in connection.execute(
        "SELECT id, at, by, action, remarks, changes FROM detailed_report_changes WHERE year=? AND month=? ORDER BY id DESC LIMIT 100",
        (year, month))]
    for h in history:
        try:
            h["changes"] = json.loads(h["changes"] or "[]")
        except ValueError:
            h["changes"] = []
    return {
        "year": year, "month": month, "label": _label(year, month),
        "saved": bool(stored), "source": stored["source"] if stored else "system",
        "filename": stored.get("filename") if stored else None,
        "updated_by": stored.get("updated_by") if stored else None,
        "updated_at": stored.get("updated_at") if stored else None,
        "data": data, "computed": compute(data), "history": history,
    }


@router.get("/detailed-reports")
def list_reports(user: dict = Depends(SALES_ROLES)):
    connection = get_connection()
    try:
        initialize_detailed_reports(connection)
        return [dict(r) for r in connection.execute(
            "SELECT year, month, source, filename, updated_by, updated_at FROM detailed_reports ORDER BY year DESC, month DESC")]
    finally:
        connection.close()


@router.get("/detailed-reports/{year}/{month}")
def get_report(year: int, month: int, user: dict = Depends(SALES_ROLES)):
    _check_period(year, month)
    connection = get_connection()
    try:
        initialize_detailed_reports(connection)
        stored = _stored(connection, year, month)
        data = json.loads(stored["data"]) if stored else generate(connection, year, month)
        return _response(connection, year, month, data, stored)
    finally:
        connection.close()


class DataIn(BaseModel):
    data: dict
    remarks: str | None = Field(default=None, max_length=1000)


@router.post("/detailed-reports/{year}/{month}/preview")
def preview(year: int, month: int, body: DataIn, user: dict = Depends(SALES_ROLES)):
    _check_period(year, month)
    return compute(body.data)


@router.post("/detailed-reports/{year}/{month}/refresh")
def refresh(year: int, month: int, user: dict = Depends(SALES_ROLES)):
    """The system's figures again (quantities, prices, sales by sector, pax,
    flights, last month), keeping what was typed in. Not saved until Save."""
    _check_period(year, month)
    connection = get_connection()
    try:
        initialize_detailed_reports(connection)
        stored = _stored(connection, year, month)
        keep = json.loads(stored["data"]) if stored else None
        if keep and not system_figures(connection, year, month)["flights"]:
            raise HTTPException(status_code=400, detail=(
                f"The system has no flights in {_label(year, month)}, so there is nothing to refresh. "
                "The saved figures are kept."))
        data = generate(connection, year, month, keep=keep)
        return _response(connection, year, month, data, stored)
    finally:
        connection.close()


def _validate(data, year, month):
    if not isinstance(data.get("vc"), list) or not isinstance(data.get("spp"), dict):
        raise HTTPException(status_code=400, detail="The report is incomplete.")
    if len(json.dumps(data)) > 2_000_000:
        raise HTTPException(status_code=400, detail="The report is too large.")
    for key in ("vc", "pl", "fc", "spp"):
        if _num((data.get("rates") or {}).get(key), 0) <= 0:
            raise HTTPException(status_code=400, detail="Every USD rate must be more than 0.")
    for row in data["vc"]:
        if not str(row.get("item") or "").strip():
            raise HTTPException(status_code=400, detail="Every item needs a name.")
        for k in ("cost_price", "qty", "sales_price"):
            if _num(row.get(k)) < 0:
                raise HTTPException(status_code=400, detail=f"{row.get('item')}: figures cannot be negative.")
    for item in (data.get("fc") or {}).get("items") or []:
        if item.get("formula") and eval_formula(item["formula"]) is None:
            raise HTTPException(status_code=400, detail=f"FC to OBS, {item.get('item')}: the formula may use numbers and + - * / ( ) only.")
    overrides = data.get("overrides") or {}
    labels = data.get("labels") or {}
    if not isinstance(overrides, dict) or not isinstance(labels, dict) or len(overrides) > 3000 or len(labels) > 500:
        raise HTTPException(status_code=400, detail="The report is incomplete.")
    clean = {}
    for k, v in overrides.items():
        if v in (None, ""):
            continue
        try:
            value = float(str(v).replace(",", ""))
        except ValueError:
            raise HTTPException(status_code=400, detail=f"{k}: type a number.")
        if not math.isfinite(value):
            raise HTTPException(status_code=400, detail=f"{k}: type a number.")
        clean[str(k)[:200]] = value
    data["overrides"] = clean
    data["labels"] = {str(k)[:100]: str(v)[:300] for k, v in labels.items() if isinstance(v, str) and v.strip()}
    data["period"] = {"year": year, "month": month}
    return data


@router.put("/detailed-reports/{year}/{month}")
def save_report(year: int, month: int, body: DataIn, user: dict = Depends(SALES_ROLES)):
    _check_period(year, month)
    remarks = (body.remarks or "").strip()
    if len(remarks) < 3:
        raise HTTPException(status_code=400, detail="Remarks are required: say what was changed and why.")
    data = _validate(copy.deepcopy(body.data), year, month)
    connection = get_connection()
    try:
        initialize_detailed_reports(connection)
        stored = _stored(connection, year, month)
        old = json.loads(stored["data"]) if stored else generate(connection, year, month)
        # Typing over a worked-out (formula) cell or renaming a heading: the administrator only.
        if user["role"] != "admin" and (
                (old.get("overrides") or {}) != data["overrides"] or (old.get("labels") or {}) != data["labels"]):
            raise HTTPException(status_code=403, detail=(
                "Only the administrator can type over a worked-out figure or rename a heading."))
        changes = _diff(old, data)
        now = _now()
        if stored:
            connection.execute("UPDATE detailed_reports SET data=?, updated_by=?, updated_at=? WHERE year=? AND month=?",
                               (json.dumps(data), user["employee_id"], now, year, month))
        else:
            connection.execute(
                "INSERT INTO detailed_reports(year,month,data,source,created_by,created_at,updated_by,updated_at) VALUES (?,?,?,?,?,?,?,?)",
                (year, month, json.dumps(data), "system", user["employee_id"], now, user["employee_id"], now))
        connection.execute(
            "INSERT INTO detailed_report_changes(year,month,at,by,action,remarks,changes) VALUES (?,?,?,?,?,?,?)",
            (year, month, now, user["employee_id"], "EDITED" if stored else "SAVED", remarks, json.dumps(changes[:300])))
        connection.commit()
        log_action(user, "reports", "DETAILED_REPORT_SAVED",
                   f"Detailed report {_label(year, month)} saved ({len(changes)} change(s)): {remarks}",
                   "detailed_report", f"{year}-{month:02d}")
        return _response(connection, year, month, data, _stored(connection, year, month))
    finally:
        connection.close()


@router.post("/detailed-reports/upload")
async def upload_report(file: UploadFile = File(...), year: int | None = Form(default=None),
                        month: int | None = Form(default=None), remarks: str | None = Form(default=None),
                        user: dict = Depends(SALES_ROLES)):
    """A month's report from the P&L workbook (months kept by hand). It
    replaces what is saved for that month; the change is in the history."""
    if not (file.filename or "").lower().endswith((".xlsx", ".xlsm")):
        raise HTTPException(status_code=400, detail="Upload an .xlsx workbook.")
    content = await file.read()
    if len(content) > 15 * 1024 * 1024:
        raise HTTPException(status_code=400, detail="The workbook is larger than 15 MB.")
    try:
        detected = detect_month(load_workbook(BytesIO(content), read_only=True))
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status_code=400, detail=f"Could not read the workbook: {exc}")
    if year and month:
        _check_period(year, month)
        if detected and detected != (year, month):
            raise HTTPException(status_code=400, detail=(
                f"This workbook is the report of {_label(*detected)}, not {_label(year, month)}. "
                f"Choose {_label(*detected)} first, then upload it."))
    elif detected:
        year, month = detected
    else:
        raise HTTPException(status_code=400, detail="Choose the month this workbook is for.")
    data = parse_upload(content, year, month)
    connection = get_connection()
    try:
        initialize_detailed_reports(connection)
        stored = _stored(connection, year, month)
        old = json.loads(stored["data"]) if stored else None
        now = _now()
        connection.execute(
            """INSERT INTO detailed_reports(year,month,data,source,filename,created_by,created_at,updated_by,updated_at)
               VALUES (?,?,?,?,?,?,?,?,?)
               ON CONFLICT(year,month) DO UPDATE SET data=excluded.data, source='upload', filename=excluded.filename,
                 updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
            (year, month, json.dumps(data), "upload", (file.filename or "")[:200], user["employee_id"], now,
             user["employee_id"], now))
        connection.execute(
            "INSERT INTO detailed_report_changes(year,month,at,by,action,remarks,changes) VALUES (?,?,?,?,?,?,?)",
            (year, month, now, user["employee_id"], "UPLOADED",
             (remarks or "").strip() or f"Loaded from {file.filename}", json.dumps(_diff(old, data)[:300] if old else [])))
        connection.commit()
        log_action(user, "reports", "DETAILED_REPORT_UPLOADED",
                   f"Detailed report {_label(year, month)} loaded from {file.filename}", "detailed_report", f"{year}-{month:02d}")
        return _response(connection, year, month, data, _stored(connection, year, month))
    finally:
        connection.close()


@router.get("/detailed-reports/{year}/{month}/xlsx")
def download(year: int, month: int, user: dict = Depends(SALES_ROLES)):
    _check_period(year, month)
    connection = get_connection()
    try:
        initialize_detailed_reports(connection)
        stored = _stored(connection, year, month)
        data = json.loads(stored["data"]) if stored else generate(connection, year, month)
    finally:
        connection.close()
    wb = build_workbook(year, month, data)
    out = BytesIO()
    wb.save(out)
    name = f"OBS_PL_REPORT_{MONTHS_UPPER[month - 1]}_{year}.xlsx"
    return Response(out.getvalue(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})
