"""7.23: Revenue Planning — grow onboard revenue and revenue per passenger.

Budget: each month has a revenue target and an RPP target (the same figures as
the sales targets, so the dashboard and the budget never disagree), planned
passengers, and cost lines: cost of goods sold, crew commission and other
costs. Actuals come from the system (OBS sales plus the manual records before
OBS); other costs actually spent are typed in. The year is summarised with
year-to-date figures and a year-end projection.

Product strategy: what each product sells, earns and costs, how much of what
is loaded sells (sell-through), how often it runs out, who buys it (passenger
segment by payment currency) and whether it is rising or falling, with a
suggested action.

Performance review: revenue achievement, budget utilisation and the biggest
gaps (routes, flights by time, crew, products) for a month, with the
management's own review notes and actions.
"""

import calendar
from datetime import date, timedelta
from io import BytesIO

from fastapi import APIRouter, Depends, HTTPException
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from database import COMMISSION_RATE, get_connection
from security import current_user, log_action, now_iso, permissions_for, requires

router = APIRouter(tags=["planning"])


def requires_any(*permissions):
    def dependency(user: dict = Depends(current_user)) -> dict:
        if not any(p in permissions_for(user["role"]) for p in permissions):
            raise HTTPException(status_code=403, detail="You do not have permission to perform this action.")
        return user
    return dependency


def initialize_planning(connection):
    connection.execute(
        """CREATE TABLE IF NOT EXISTS obs_budget (
               month TEXT PRIMARY KEY,
               passengers INTEGER,
               cost_cogs REAL, cost_commission REAL, cost_other REAL,
               other_actual REAL,
               notes TEXT, updated_by TEXT, updated_at TEXT)""")
    connection.execute(
        """CREATE TABLE IF NOT EXISTS obs_reviews (
               month TEXT PRIMARY KEY,
               summary TEXT, actions TEXT, updated_by TEXT, updated_at TEXT)""")


def _r(v, n=2):
    return round(float(v or 0), n)


def _pct(a, b, n=1):
    return round(float(a) / float(b) * 100, n) if b else None


def _month_bounds(month):
    y, m = int(month[:4]), int(month[5:7])
    return f"{month}-01", f"{month}-{calendar.monthrange(y, m)[1]:02d}"


def _year(year):
    try:
        year = int(year or date.today().year)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="Year must be a number.")
    if not 2000 <= year <= 2100:
        raise HTTPException(status_code=400, detail="Year out of range.")
    return year


def _month(month):
    text = str(month or "")
    if len(text) != 7 or text[4] != "-" or not text[:4].isdigit() or not text[5:].isdigit() or not 1 <= int(text[5:]) <= 12:
        raise HTTPException(status_code=400, detail="Month must look like 2026-03.")
    return text


# ------------------------------------------------------------------ budget --
def _budget_rows(connection, year, all_actuals=False):
    initialize_planning(connection)
    from routers.analytics import period_stats
    targets = {r["month"]: dict(r) for r in connection.execute("SELECT * FROM sales_targets")}
    default = targets.get("DEFAULT") or {}
    from routers.analytics import TARGET_RPP
    default_rpp = float(default.get("target_rpp") or TARGET_RPP)
    budgets = {r["month"]: dict(r) for r in connection.execute(
        "SELECT * FROM obs_budget WHERE month LIKE ?", (f"{year:04d}-%",))}
    today = date.today().isoformat()[:7]
    rows = []
    for m in range(1, 13):
        month = f"{year:04d}-{m:02d}"
        start, end = _month_bounds(month)
        t = targets.get(month) or {}
        b = budgets.get(month) or {}
        stats = period_stats(connection, start, end, with_bands=False)
        rpp_target = float(t.get("target_rpp") or default_rpp)
        rev_target = t.get("target_revenue")
        pax_budget = b.get("passengers")
        if rev_target is None and pax_budget:
            rev_target = pax_budget * rpp_target   # implied by passengers x RPP
        cost_budget = sum(float(b.get(k) or 0) for k in ("cost_cogs", "cost_commission", "cost_other"))
        has_budget = bool(t.get("target_revenue") is not None or b)
        actual_cost = float(stats["cost"] or 0) + float(stats["commission"] or 0) + float(b.get("other_actual") or 0)
        past = month <= today or all_actuals
        row = {
            "month": month, "label": calendar.month_abbr[m], "has_budget": has_budget, "own_rpp_target": month in targets,
            "status": "closed" if month < today else "current" if month == today else "future",
            "budget": {
                "revenue": _r(rev_target) if rev_target is not None else None,
                "rpp": _r(rpp_target), "passengers": pax_budget,
                "cost_cogs": b.get("cost_cogs"), "cost_commission": b.get("cost_commission"), "cost_other": b.get("cost_other"),
                "cost_total": _r(cost_budget) if b else None,
                "contribution": _r((rev_target or 0) - cost_budget) if rev_target is not None else None,
                "notes": b.get("notes"),
            },
            "actual": {
                "revenue": _r(stats["revenue"]), "rpp": _r(stats["rpp"]), "passengers": stats["passengers"],
                "flights": stats["flights"], "units": stats["units"],
                "cost_cogs": _r(stats["cost"]), "cost_commission": _r(stats["commission"]),
                "cost_other": b.get("other_actual"), "cost_total": _r(actual_cost),
                "contribution": _r(stats["revenue"] - actual_cost),
            } if past else None,
        }
        if past and rev_target:
            row["achievement"] = _pct(stats["revenue"], rev_target)
            row["gap"] = _r(stats["revenue"] - rev_target)
        if past:
            row["rpp_achievement"] = _pct(stats["rpp"], rpp_target) if stats["passengers"] else None
            row["rpp_gap"] = _r(stats["rpp"] - rpp_target) if stats["passengers"] else None
            row["cost_utilisation"] = _pct(actual_cost, cost_budget) if cost_budget else None
        rows.append(row)
    return rows


def _summary(rows, upto):
    """Totals over the months up to `upto` (YYYY-MM, inclusive) or all."""
    pick = [r for r in rows if upto is None or r["month"] <= upto]
    budget_rev = sum(r["budget"]["revenue"] or 0 for r in pick)
    budget_pax = sum(r["budget"]["passengers"] or 0 for r in pick)
    budget_cost = sum(r["budget"]["cost_total"] or 0 for r in pick)
    actual_rev = sum((r["actual"] or {}).get("revenue", 0) for r in pick)
    actual_pax = sum((r["actual"] or {}).get("passengers", 0) for r in pick)
    actual_cost = sum((r["actual"] or {}).get("cost_total", 0) for r in pick)
    weighted_rpp = (sum(r["budget"]["rpp"] * ((r["actual"] or {}).get("passengers") or r["budget"]["passengers"] or 0) for r in pick)
                    / sum(((r["actual"] or {}).get("passengers") or r["budget"]["passengers"] or 0) for r in pick)) \
        if sum(((r["actual"] or {}).get("passengers") or r["budget"]["passengers"] or 0) for r in pick) else None
    actual_rpp = actual_rev / actual_pax if actual_pax else None
    return {
        "months": len(pick),
        "budget": {"revenue": _r(budget_rev), "passengers": budget_pax, "cost_total": _r(budget_cost),
                   "contribution": _r(budget_rev - budget_cost), "rpp": _r(weighted_rpp) if weighted_rpp else None},
        "actual": {"revenue": _r(actual_rev), "passengers": actual_pax, "cost_total": _r(actual_cost),
                   "contribution": _r(actual_rev - actual_cost), "rpp": _r(actual_rpp) if actual_rpp else None},
        "achievement": _pct(actual_rev, budget_rev),
        "gap": _r(actual_rev - budget_rev) if budget_rev else None,
        "cost_utilisation": _pct(actual_cost, budget_cost),
        "rpp_gap": _r(actual_rpp - weighted_rpp) if actual_rpp and weighted_rpp else None,
    }


FORECAST_LINES = ("revenue", "passengers", "cost_cogs", "cost_commission", "cost_other", "cost_total")


def _forecast(rows):
    """7.24: the year-end forecast of every budget line, two ways.

    Budget plan: what has happened (closed and current months) + the budget of
    the months still to come. Run rate: the closed months + their monthly
    average for every month left. Each month also gets its forecast, so the
    plan can be read month by month (actual where the month is closed).
    """
    # Months before OBS started (no revenue at all) do not pull the average down.
    closed = [r for r in rows if r["status"] == "closed" and (r["actual"] or {}).get("revenue")]
    def bud(r, k):
        v = r["budget"].get(k)
        return float(v or 0)
    def act(r, k):
        return float((r["actual"] or {}).get(k) or 0)
    avg = {k: (sum(act(r, k) for r in closed) / len(closed)) for k in FORECAST_LINES} if closed else None
    months = []
    for r in rows:
        if r["status"] == "closed" and not (r["actual"] or {}).get("revenue"):
            # Nothing recorded for the month (before OBS, or not entered yet): the budget stands.
            plan = {k: bud(r, k) for k in FORECAST_LINES}
            rate = dict(plan) if avg else None
            basis = "no_data"
        elif r["status"] == "closed":
            plan = {k: act(r, k) for k in FORECAST_LINES}
            rate = dict(plan)
            basis = "actual"
        elif r["status"] == "current":
            # The month is still running: the larger of what has happened and the budget.
            plan = {k: max(act(r, k), bud(r, k)) for k in FORECAST_LINES}
            rate = {k: max(act(r, k), avg[k]) for k in FORECAST_LINES} if avg else None
            basis = "current"
        else:
            plan = {k: bud(r, k) for k in FORECAST_LINES}
            rate = dict(avg) if avg else None
            basis = "budget"
        for f in (plan, rate):
            if f is not None:
                f["contribution"] = f["revenue"] - f["cost_total"]
                f["rpp"] = f["revenue"] / f["passengers"] if f["passengers"] else None
        months.append({"month": r["month"], "label": r["label"], "basis": basis,
                       "budget_plan": {k: (_r(v) if v is not None else None) for k, v in plan.items()},
                       "run_rate": {k: (_r(v) if v is not None else None) for k, v in rate.items()} if rate else None})
    def total(key):
        if any(m[key] is None for m in months):
            return None
        t = {k: sum(m[key][k] or 0 for m in months) for k in FORECAST_LINES + ("contribution",)}
        t["rpp"] = t["revenue"] / t["passengers"] if t["passengers"] else None
        return {k: (_r(v) if v is not None else None) for k, v in t.items()}
    budget_total = {k: sum(bud(r, k) for r in rows) for k in FORECAST_LINES}
    budget_total["contribution"] = budget_total["revenue"] - budget_total["cost_total"]
    budget_total["rpp"] = budget_total["revenue"] / budget_total["passengers"] if budget_total["passengers"] else None
    plan_t, rate_t = total("budget_plan"), total("run_rate")
    lines = []
    for k, label in (("revenue", "Revenue"), ("passengers", "Passengers"), ("rpp", "Revenue per passenger"),
                     ("cost_cogs", "Cost of goods sold"), ("cost_commission", "Crew commission"),
                     ("cost_other", "Other costs"), ("cost_total", "Total cost"), ("contribution", "Net contribution")):
        b = budget_total[k]
        lines.append({"key": k, "label": label, "budget": _r(b) if b is not None else None,
                      "budget_plan": plan_t[k] if plan_t else None, "run_rate": rate_t[k] if rate_t else None,
                      "budget_plan_vs_budget": _pct(plan_t[k], b) if plan_t and plan_t[k] is not None and b else None,
                      "run_rate_vs_budget": _pct(rate_t[k], b) if rate_t and rate_t[k] is not None and b else None})
    return {"lines": lines, "months": months, "closed_months": len(closed)}


@router.get("/planning/budget")
def budget(year: int | None = None, user: dict = Depends(requires("planning"))):
    year = _year(year)
    connection = get_connection()
    try:
        rows = _budget_rows(connection, year)
    finally:
        connection.close()
    today = date.today().isoformat()[:7]
    last_closed = (date.today().replace(day=1) - timedelta(days=1)).isoformat()[:7]
    ytd_to = today if f"{year:04d}" == today[:4] else (None if f"{year:04d}" < today[:4] else f"{year - 1:04d}-12")
    year_total = _summary(rows, None)
    ytd = _summary(rows, ytd_to) if ytd_to is not None or f"{year:04d}" < today[:4] else None
    # Year-end projection (7.24: the same figures as the forecast of the whole budget plan).
    forecast = _forecast(rows)
    rev = next(line for line in forecast["lines"] if line["key"] == "revenue")
    projected, run_rate_projection = rev["budget_plan"], rev["run_rate"]
    return {
        "year": year, "months": rows, "total": year_total, "ytd": ytd, "ytd_to": ytd_to, "last_closed": last_closed,
        "projection": {
            "budget_plan": _r(projected), "run_rate": _r(run_rate_projection) if run_rate_projection is not None else None,
            "budget": year_total["budget"]["revenue"],
            "vs_budget": _pct(projected, year_total["budget"]["revenue"]),
            "run_rate_vs_budget": _pct(run_rate_projection, year_total["budget"]["revenue"]) if run_rate_projection else None,
        },
        "forecast": forecast,
        "can_edit": "planning_edit" in permissions_for(user["role"]),
        "commission_rate": COMMISSION_RATE,
    }


class BudgetIn(BaseModel):
    revenue: float | None = Field(default=None, ge=0, le=10_000_000_000)
    rpp: float | None = Field(default=None, gt=0, le=100000)
    passengers: int | None = Field(default=None, ge=0, le=10_000_000)
    cost_cogs: float | None = Field(default=None, ge=0, le=10_000_000_000)
    cost_commission: float | None = Field(default=None, ge=0, le=10_000_000_000)
    cost_other: float | None = Field(default=None, ge=0, le=10_000_000_000)
    other_actual: float | None = Field(default=None, ge=0, le=10_000_000_000)
    notes: str | None = Field(default=None, max_length=1000)


def _save_month(connection, month, data: BudgetIn, user):
    initialize_planning(connection)
    old_t = connection.execute("SELECT * FROM sales_targets WHERE month=?", (month,)).fetchone()
    from routers.analytics import TARGET_RPP
    default = connection.execute("SELECT target_rpp FROM sales_targets WHERE month='DEFAULT'").fetchone()
    rpp = data.rpp or (old_t["target_rpp"] if old_t else (default["target_rpp"] if default else TARGET_RPP))
    connection.execute(
        """INSERT INTO sales_targets(month,target_rpp,target_revenue,updated_by,updated_at) VALUES (?,?,?,?,?)
           ON CONFLICT(month) DO UPDATE SET target_rpp=excluded.target_rpp, target_revenue=excluded.target_revenue,
               updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
        (month, round(rpp, 2), round(data.revenue, 2) if data.revenue is not None else None, user["employee_id"], now_iso()))
    connection.execute(
        """INSERT INTO obs_budget(month,passengers,cost_cogs,cost_commission,cost_other,other_actual,notes,updated_by,updated_at)
           VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(month) DO UPDATE SET passengers=excluded.passengers,
           cost_cogs=excluded.cost_cogs, cost_commission=excluded.cost_commission, cost_other=excluded.cost_other,
           other_actual=excluded.other_actual, notes=excluded.notes, updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
        (month, data.passengers, data.cost_cogs, data.cost_commission, data.cost_other, data.other_actual,
         (data.notes or "").strip() or None, user["employee_id"], now_iso()))
    return rpp


@router.put("/planning/budget/{month}")
def save_budget(month: str, data: BudgetIn, user: dict = Depends(requires("planning_edit"))):
    month = _month(month)
    connection = get_connection()
    try:
        rpp = _save_month(connection, month, data, user)
        connection.commit()
    finally:
        connection.close()
    log_action(user, "PLANNING", "BUDGET",
               f"Budget {month}: revenue {data.revenue if data.revenue is not None else '-'}, RPP {rpp}, "
               f"passengers {data.passengers if data.passengers is not None else '-'}, costs "
               f"{data.cost_cogs or 0:.0f}/{data.cost_commission or 0:.0f}/{data.cost_other or 0:.0f}"
               + (f", other spent {data.other_actual:.0f}" if data.other_actual is not None else "") + ".",
               "obs_budget", None, metadata=data.model_dump())
    return budget(int(month[:4]), user)


class FillIn(BaseModel):
    growth_pct: float = Field(default=10, ge=-90, le=500)
    rpp_growth_pct: float = Field(default=5, ge=-90, le=500)
    overwrite: bool = False


@router.post("/planning/budget/{year}/fill")
def fill_budget(year: int, data: FillIn, user: dict = Depends(requires("planning_edit"))):
    """Draft a year's budget from the same months of the year before, plus growth.
    Months that already have a budget are kept unless `overwrite`."""
    year = _year(year)
    connection = get_connection()
    filled = []
    try:
        last = _budget_rows(connection, year - 1, all_actuals=True)
        mine = {r["month"]: r for r in _budget_rows(connection, year)}
        for r in last:
            month = f"{year:04d}{r['month'][4:]}"
            if mine[month]["has_budget"] and not data.overwrite:
                continue
            a = r["actual"] or {}
            if not a.get("revenue"):
                continue
            g = 1 + data.growth_pct / 100
            pax = round((a.get("passengers") or 0) * g / (1 + data.rpp_growth_pct / 100)) if a.get("passengers") else None
            rpp = (a["rpp"] * (1 + data.rpp_growth_pct / 100)) if a.get("rpp") else None
            revenue = a["revenue"] * g
            cogs_ratio = (a.get("cost_cogs") or 0) / a["revenue"] if a["revenue"] else 0
            _save_month(connection, month, BudgetIn(
                revenue=round(revenue, 2), rpp=round(rpp, 2) if rpp else None, passengers=pax,
                cost_cogs=round(revenue * cogs_ratio, 2), cost_commission=round(revenue * COMMISSION_RATE, 2),
                cost_other=mine[month]["budget"]["cost_other"], notes=f"Drafted from {r['month']} actual +{data.growth_pct:g}%"), user)
            filled.append(month)
        connection.commit()
    finally:
        connection.close()
    log_action(user, "PLANNING", "BUDGET_FILL", f"Budget {year} drafted from {year - 1} (+{data.growth_pct:g}% revenue, "
               f"+{data.rpp_growth_pct:g}% RPP): {', '.join(filled) or 'nothing to fill'}.", "obs_budget", None)
    out = budget(year, user)
    out["filled"] = filled
    return out


@router.get("/planning/budget.xlsx")
def budget_workbook(year: int | None = None, user: dict = Depends(requires("planning"))):
    """The year's budget against actual, with live formulas."""
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    data = budget(year, user)
    wb = Workbook()
    ws = wb.active
    ws.title = f"Budget {data['year']}"
    head = ["Month", "Budget revenue", "Actual revenue", "Achievement %", "Gap", "RPP target", "Actual RPP", "RPP gap",
            "Budget pax", "Actual pax", "Budget cost", "Actual cost", "Utilisation %", "Budget contribution", "Actual contribution", "Notes"]
    ws.append([f"Himalaya Airlines OBS budget {data['year']}"])
    ws["A1"].font = Font(bold=True, size=14)
    ws.append([])
    ws.append(head)
    for c in ws[3]:
        c.font = Font(bold=True, color="FFFFFF")
        c.fill = PatternFill("solid", fgColor="0B4F8A")
        c.alignment = Alignment(wrap_text=True, vertical="center")
    first = 4
    for i, r in enumerate(data["months"]):
        n = first + i
        a = r["actual"] or {}
        b = r["budget"]
        ws.append([f"{r['label']} {data['year']}", b["revenue"], a.get("revenue"), f'=IF(AND(ISNUMBER(B{n}),B{n}>0,ISNUMBER(C{n})),C{n}/B{n},"")',
                   f'=IF(AND(ISNUMBER(B{n}),ISNUMBER(C{n})),C{n}-B{n},"")', b["rpp"], a.get("rpp"),
                   f'=IF(AND(ISNUMBER(G{n}),J{n}>0),G{n}-F{n},"")', b["passengers"], a.get("passengers"),
                   b["cost_total"], a.get("cost_total"), f'=IF(AND(ISNUMBER(K{n}),K{n}>0,ISNUMBER(L{n})),L{n}/K{n},"")',
                   f'=IF(ISNUMBER(B{n}),B{n}-N(K{n}),"")', f'=IF(ISNUMBER(C{n}),C{n}-N(L{n}),"")', b["notes"]])
    last = first + 11
    t = last + 1
    ws.append(["Total", f"=SUM(B{first}:B{last})", f"=SUM(C{first}:C{last})", f'=IF(B{t}>0,C{t}/B{t},"")', f"=C{t}-B{t}",
               f'=IF(I{t}>0,SUMPRODUCT(F{first}:F{last},I{first}:I{last})/I{t},"")', f'=IF(J{t}>0,C{t}/J{t},"")', f'=IF(AND(ISNUMBER(G{t}),ISNUMBER(F{t})),G{t}-F{t},"")',
               f"=SUM(I{first}:I{last})", f"=SUM(J{first}:J{last})", f"=SUM(K{first}:K{last})", f"=SUM(L{first}:L{last})",
               f'=IF(K{t}>0,L{t}/K{t},"")', f"=B{t}-K{t}", f"=C{t}-L{t}", ""])
    for c in ws[t]:
        c.font = Font(bold=True)
    for row in ws.iter_rows(min_row=first, max_row=t):
        for c in row[1:15]:
            c.number_format = "0.0%" if c.column_letter in ("D", "M") else "#,##0.00" if c.column_letter not in ("I", "J") else "#,##0"
    widths = [12, 16, 16, 13, 15, 11, 11, 10, 12, 12, 15, 15, 13, 18, 18, 40]
    for i, w in enumerate(widths):
        ws.column_dimensions[chr(65 + i)].width = w
    ws.freeze_panes = "B4"
    out = BytesIO()
    wb.save(out)
    out.seek(0)
    return StreamingResponse(out, media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                             headers={"Content-Disposition": f'attachment; filename="obs-budget-{data["year"]}.xlsx"'})


# --------------------------------------------------------- product strategy --
def _range_from(year, month, date_from, date_to):
    if date_from or date_to:
        from routers.analytics import _range
        return _range(date_from or date_to, date_to or date_from, "")
    year = _year(year)
    if month:
        return _month_bounds(f"{year:04d}-{int(month):02d}")
    return f"{year:04d}-01-01", f"{year:04d}-12-31"


def product_strategy(connection, start, end):
    import time_bands
    from routers.analytics import _live_condition
    live_cond, live_params = _live_condition(connection)
    cond = "f.flight_date BETWEEN ? AND ?" + (f" AND {live_cond}" if live_cond else "")
    params = [start, end] + list(live_params)
    span = (date.fromisoformat(end) - date.fromisoformat(start)).days + 1
    p_end = date.fromisoformat(start) - timedelta(days=1)
    p_start = p_end - timedelta(days=span - 1)
    prev_params = [p_start.isoformat(), p_end.isoformat()] + list(live_params)
    flights = connection.execute(f"SELECT COUNT(*) n, COALESCE(SUM(passengers),0) pax FROM flights f WHERE {cond}", params).fetchone()
    pax, nflights = int(flights["pax"] or 0), int(flights["n"] or 0)

    def sold(prm):
        return {r["product_id"]: dict(r) for r in connection.execute(
            f"""SELECT s.product_id, SUM(s.quantity) units, SUM(s.npr_amount) revenue, COUNT(DISTINCT s.flight_id) flights,
                       COUNT(DISTINCT s.order_ref) tx
                FROM sales s JOIN flights f ON f.id=s.flight_id
                WHERE s.sale_type='NORMAL' AND s.product_id IS NOT NULL AND {cond}
                GROUP BY s.product_id""", prm)}
    now, before = sold(params), sold(prev_params)
    # Loaded against sold, per trolley (one per trip: the root leg holds the stock).
    loads = {r["product_id"]: dict(r) for r in connection.execute(
        f"""SELECT i.product_id, SUM(i.loaded_quantity) loaded, SUM(i.sold_quantity) sold_qty,
                   SUM(CASE WHEN i.loaded_quantity>0 AND i.loaded_quantity-i.sold_quantity-i.wasted_quantity<=0 THEN 1 ELSE 0 END) sold_out,
                   COUNT(CASE WHEN i.loaded_quantity>0 THEN 1 END) trips, SUM(i.wasted_quantity) wasted
            FROM inventory i JOIN flights f ON f.id=i.flight_id WHERE {cond} GROUP BY i.product_id""", params)}
    segs = time_bands.settings(connection)["segments"]
    labels = {s["key"]: s["label"] for s in segs}
    pref = {}
    for r in connection.execute(
            f"""SELECT s.product_id, COALESCE(s.transaction_currency,'NPR') cur, SUM(s.npr_amount) revenue
                FROM sales s JOIN flights f ON f.id=s.flight_id
                WHERE s.sale_type='NORMAL' AND s.product_id IS NOT NULL AND {cond} GROUP BY 1, 2""", params):
        key = time_bands.segment_of(r["cur"], segs)
        d = pref.setdefault(r["product_id"], {})
        d[key] = d.get(key, 0.0) + float(r["revenue"] or 0)
    total_rev = sum(float(v["revenue"] or 0) for v in now.values())
    products = []
    for p in connection.execute("SELECT * FROM products WHERE active=1 ORDER BY category, product_name"):
        n = now.get(p["id"], {})
        b = before.get(p["id"], {})
        ld = loads.get(p["id"], {})
        units, revenue = int(n.get("units") or 0), float(n.get("revenue") or 0)
        price, cost = float(p["selling_price"] or 0), float(p["cost"] or 0)
        margin_unit = price - cost
        prev_rev = float(b.get("revenue") or 0)
        segs_here = pref.get(p["id"], {})
        top = max(segs_here.items(), key=lambda kv: kv[1]) if segs_here else None
        row = {
            "product_id": p["id"], "name": p["product_name"], "category": p["category"],
            "price": _r(price), "cost": _r(cost), "margin_unit": _r(margin_unit), "margin_pct": _pct(margin_unit, price),
            "units": units, "revenue": _r(revenue), "share": _pct(revenue, total_rev) or 0.0,
            "gross_margin": _r(revenue - units * cost),
            "per_100_pax": round(units / pax * 100, 2) if pax else None,
            "revenue_per_pax": _r(revenue / pax) if pax else None,
            "previous_revenue": _r(prev_rev), "change_pct": _pct(revenue - prev_rev, prev_rev),
            "loaded": int(ld.get("loaded") or 0), "sell_through": _pct(ld.get("sold_qty") or 0, ld.get("loaded") or 0),
            "sold_out_trips": int(ld.get("sold_out") or 0), "trips_loaded": int(ld.get("trips") or 0),
            "wasted": int(ld.get("wasted") or 0),
            "top_segment": labels.get(top[0], top[0]) if top else None,
            "top_segment_share": _pct(top[1], revenue) if top and revenue else None,
            "segments": {labels.get(k, k): _r(v) for k, v in sorted(segs_here.items(), key=lambda kv: -kv[1])},
        }
        products.append(row)
    products.sort(key=lambda r: -r["revenue"])
    # Ranking: the top fifth by revenue are the stars.
    ranked = [r for r in products if r["revenue"] > 0]
    star_cut = ranked[max(0, len(ranked) // 5 - 1)]["revenue"] if len(ranked) >= 5 else (ranked[0]["revenue"] if ranked else 0)
    for r in products:
        actions = []
        st = r["sell_through"]
        if r["trips_loaded"] and r["sold_out_trips"] / r["trips_loaded"] >= 0.3:
            actions.append(("stock", f"Ran out on {r['sold_out_trips']} of {r['trips_loaded']} trolleys: load more."))
        elif st is not None and st >= 85:
            actions.append(("stock", f"{st:.0f}% of what is loaded sells: load a little more."))
        if st is not None and r["loaded"] >= 10 and st < 25:
            actions.append(("slow", f"Only {st:.0f}% of the load sells: load less, promote it, or review the price."))
        if r["margin_pct"] is not None and r["margin_pct"] < 20 and r["price"] > 0:
            actions.append(("price", f"Margin {r['margin_pct']:.0f}%: review the price or the purchase cost."))
        if r["change_pct"] is not None and r["change_pct"] <= -20 and r["previous_revenue"] > 0:
            actions.append(("falling", f"Revenue down {abs(r['change_pct']):.0f}% on the period before: check availability and display."))
        if r["change_pct"] is not None and r["change_pct"] >= 25:
            actions.append(("rising", f"Revenue up {r['change_pct']:.0f}%: keep it well stocked."))
        if r["wasted"] and r["units"] and r["wasted"] / max(1, r["units"]) >= 0.1:
            actions.append(("waste", f"{r['wasted']} unit(s) wasted: check shelf life and handling."))
        if r["top_segment"] and (r["top_segment_share"] or 0) >= 50 and r["units"] >= 10:
            actions.append(("segment", f"{r['top_segment_share']:.0f}% bought by {r['top_segment']} passengers: target that market's flights."))
        if not r["units"] and r["loaded"]:
            actions.append(("none", "Loaded but never sold in this period: replace or promote."))
        star = r["revenue"] >= star_cut > 0 and (r["margin_pct"] or 0) >= 40
        r["class"] = "star" if star else "falling" if any(a[0] == "falling" for a in actions) else \
            "slow" if any(a[0] in ("slow", "none") for a in actions) else "steady"
        r["actions"] = [a[1] for a in actions]
    cats = {}
    for r in products:
        c = cats.setdefault(r["category"], {"category": r["category"], "revenue": 0.0, "units": 0, "gross_margin": 0.0, "products": 0})
        c["revenue"] += r["revenue"]; c["units"] += r["units"]; c["gross_margin"] += r["gross_margin"]; c["products"] += 1
    categories = sorted([{**c, "revenue": _r(c["revenue"]), "gross_margin": _r(c["gross_margin"]),
                          "share": _pct(c["revenue"], total_rev) or 0.0} for c in cats.values()], key=lambda c: -c["revenue"])
    return {
        "from": start, "to": end, "previous": {"from": p_start.isoformat(), "to": p_end.isoformat()},
        "passengers": pax, "flights": nflights, "revenue": _r(total_rev),
        "rpp": _r(total_rev / pax) if pax else None,
        "products": products, "categories": categories,
    }


@router.get("/planning/products")
def products(year: int | None = None, month: int | None = None, date_from: str | None = None, date_to: str | None = None,
             user: dict = Depends(requires_any("planning", "planning_products"))):
    start, end = _range_from(year, month, date_from, date_to)
    connection = get_connection()
    try:
        return product_strategy(connection, start, end)
    finally:
        connection.close()


# ------------------------------------------------------- performance review --
@router.get("/planning/review")
def review(year: int | None = None, month: int | None = None, user: dict = Depends(requires("planning"))):
    """One month (or the year to date) reviewed: achievement, budget use and the gaps."""
    import time_bands
    from routers.analytics import period_stats, targets_for
    year = _year(year)
    start, end = _range_from(year, month, None, None)
    if not month:
        end = min(end, date.today().isoformat())
    connection = get_connection()
    try:
        initialize_planning(connection)
        stats = period_stats(connection, start, end, with_bands=False)
        target = targets_for(connection, start, end)
        rows = _budget_rows(connection, year)
        pick = [r for r in rows if start[:7] <= r["month"] <= end[:7]]
        summ = _summary(pick, None)
        bands = time_bands.stats(connection, start, end)
        prod = product_strategy(connection, start, end)
        key = f"{year:04d}-{int(month):02d}" if month else f"{year:04d}"
        note = connection.execute("SELECT * FROM obs_reviews WHERE month=?", (key,)).fetchone()
    finally:
        connection.close()
    rpp_t = target["target_rpp"]
    stations = []
    for s in stats["stations"]:
        lost = s["revenue"] - s["passengers"] * rpp_t if s["passengers"] else None
        stations.append({"station": s["station"], "route": s["route"], "flights": s["flights"], "passengers": s["passengers"],
                         "revenue": _r(s["revenue"]), "rpp": s["rpp"], "target_rpp": rpp_t,
                         "gap": _r(lost) if lost is not None else None, "rpp_gap": _r(s["rpp"] - rpp_t) if s["passengers"] else None})
    stations.sort(key=lambda s: (s["gap"] if s["gap"] is not None else 0))
    flights = sorted([f for f in bands["flights"] if f["target"]], key=lambda f: f["variation"])
    crew = [{**c, "per_flight": _r(c["revenue"] / c["flights"]) if c["flights"] else 0} for c in stats["crew"]]
    crew_avg = (sum(c["revenue"] for c in crew) / sum(c["flights"] for c in crew)) if crew and sum(c["flights"] for c in crew) else 0
    for c in crew:
        c["vs_average"] = _pct(c["per_flight"] - crew_avg, crew_avg)
    crew.sort(key=lambda c: c["per_flight"])
    falling = [p for p in prod["products"] if p["class"] in ("falling", "slow")][:8]
    stars = [p for p in prod["products"] if p["class"] == "star"][:5]

    # Findings, worst first, each with the figure behind it.
    findings = []
    if summ["budget"]["revenue"]:
        findings.append({"tone": "good" if summ["gap"] >= 0 else "bad",
                         "text": f"Revenue {summ['achievement']}% of budget ({'+' if summ['gap'] >= 0 else ''}{summ['gap']:,.0f} NPR)."})
    else:
        findings.append({"tone": "info", "text": "No revenue budget set for this period: set it on the Budget tab."})
    if stats["passengers"]:
        gap = stats["rpp"] - rpp_t
        findings.append({"tone": "good" if gap >= 0 else "bad",
                         "text": f"Revenue per passenger NPR {stats['rpp']:,.2f} against a target of NPR {rpp_t:,.2f} "
                                 f"({'+' if gap >= 0 else ''}{gap:,.2f}); at target the period would have earned "
                                 f"NPR {stats['passengers'] * rpp_t:,.0f}."})
    if summ["cost_utilisation"] is not None:
        findings.append({"tone": "bad" if summ["cost_utilisation"] > 100 else "good",
                         "text": f"Costs used {summ['cost_utilisation']}% of the cost budget."})
    worst = [s for s in stations if s["gap"] is not None and s["gap"] < 0][:3]
    if worst:
        findings.append({"tone": "bad", "text": "Biggest shortfalls against the RPP target: "
                         + "; ".join(f"{s['station']} {s['gap']:,.0f} NPR (RPP {s['rpp']:,.2f})" for s in worst) + "."})
    low_band = min([b for b in bands["bands"] if b["target"]], key=lambda b: b["variation_pct"] if b["variation_pct"] is not None else 0, default=None)
    high_band = max([b for b in bands["bands"] if b["target"]], key=lambda b: b["variation_pct"] if b["variation_pct"] is not None else 0, default=None)
    if low_band and high_band and low_band["key"] != high_band["key"]:
        findings.append({"tone": "info", "text": f"{high_band['label']} flights do best (RPP {high_band['rpp']:,.2f}); "
                         f"{low_band['label']} flights do worst (RPP {low_band['rpp']:,.2f})."})
    if falling:
        findings.append({"tone": "bad", "text": "Products to act on: " + ", ".join(p["name"] for p in falling[:5]) + "."})
    if stars:
        findings.append({"tone": "good", "text": "Best earners (keep stocked): " + ", ".join(p["name"] for p in stars) + "."})
    if crew and crew_avg:
        low = [c for c in crew if (c["vs_average"] or 0) <= -30][:3]
        if low:
            findings.append({"tone": "info", "text": "Crew well below the average revenue per flight (coaching): "
                             + ", ".join(f"{c['name']} ({c['vs_average']:+.0f}%)" for c in low) + "."})
    return {
        "year": year, "month": month, "from": start, "to": end, "key": key,
        "revenue": stats["revenue"], "passengers": stats["passengers"], "rpp": stats["rpp"], "flights": stats["flights"],
        "target_rpp": rpp_t, "summary": summ, "months": pick,
        "stations": stations, "flight_gaps": flights[:10], "bands": bands["bands"],
        "crew": crew, "crew_average": _r(crew_avg), "products_to_act": falling, "stars": stars,
        "findings": findings,
        "notes": dict(note) if note else None,
        "can_edit": "planning_edit" in permissions_for(user["role"]),
    }


class ReviewIn(BaseModel):
    summary: str | None = Field(default=None, max_length=4000)
    actions: str | None = Field(default=None, max_length=4000)


@router.put("/planning/review/{key}")
def save_review(key: str, data: ReviewIn, user: dict = Depends(requires("planning_edit"))):
    """The management's review notes and agreed actions for a month (YYYY-MM) or a year (YYYY)."""
    if not (len(key) == 4 and key.isdigit()):
        key = _month(key)
    connection = get_connection()
    try:
        initialize_planning(connection)
        connection.execute(
            """INSERT INTO obs_reviews(month,summary,actions,updated_by,updated_at) VALUES (?,?,?,?,?)
               ON CONFLICT(month) DO UPDATE SET summary=excluded.summary, actions=excluded.actions,
               updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
            (key, (data.summary or "").strip() or None, (data.actions or "").strip() or None, user["employee_id"], now_iso()))
        connection.commit()
        row = dict(connection.execute("SELECT * FROM obs_reviews WHERE month=?", (key,)).fetchone())
    finally:
        connection.close()
    log_action(user, "PLANNING", "REVIEW", f"Performance review {key} saved.", "obs_reviews", None)
    return row


# ------------------------------------------------------------ route targets --
# 7.24: targets per route and per time band (route_targets.py).
class RouteTargetIn(BaseModel):
    route: str = Field(default="*", max_length=15)
    band: str = Field(default="*", max_length=20)
    month: str = Field(default="*", max_length=7)
    target_rpp: float | None = Field(default=None, gt=0, le=100000)
    target_revenue: float | None = Field(default=None, gt=0, le=1_000_000_000)
    notes: str | None = Field(default=None, max_length=300)


def _clean_target(data: RouteTargetIn, bands):
    import re
    route = (data.route or "*").strip().upper().replace(" ", "")
    if route != "*" and not re.fullmatch(r"[A-Z]{3}-[A-Z]{3}", route):
        raise HTTPException(status_code=400, detail="Route must look like KTM-DXB, or * for every route.")
    band = (data.band or "*").strip().upper()
    if band != "*" and band not in {b["key"] for b in bands}:
        raise HTTPException(status_code=400, detail="Unknown time band.")
    month = (data.month or "*").strip()
    if month != "*":
        month = _month(month)
    if data.target_rpp is None and data.target_revenue is None:
        raise HTTPException(status_code=400, detail="Give an RPP target, a revenue target per flight, or both.")
    return route, band, month


@router.get("/planning/targets")
def list_route_targets(user: dict = Depends(requires_any("planning", "planning_products"))):
    import route_targets
    import time_bands
    connection = get_connection()
    try:
        bands = time_bands.settings(connection)["bands"]
        routes = [r["route"] for r in connection.execute(
            """SELECT origin || '-' || destination AS route, COUNT(*) n FROM flights
               GROUP BY origin, destination ORDER BY n DESC LIMIT 60""")]
        return {"targets": route_targets.rows(connection),
                "bands": [{"key": b["key"], "label": b["label"]} for b in bands],
                "routes": routes,
                "can_edit": "planning_edit" in permissions_for(user["role"])}
    finally:
        connection.close()


@router.put("/planning/targets")
def save_route_target(data: RouteTargetIn, user: dict = Depends(requires("planning_edit"))):
    import route_targets
    import time_bands
    connection = get_connection()
    try:
        route, band, month = _clean_target(data, time_bands.settings(connection)["bands"])
        target_id = route_targets.save(connection, route, band, month, data.target_rpp, data.target_revenue,
                                       (data.notes or "").strip() or None, user["employee_id"])
        connection.commit()
    finally:
        connection.close()
    log_action(user, "PLANNING", "ROUTE_TARGET",
               f"Target {route} / {band} / {month}: RPP {data.target_rpp or '-'}, per flight {data.target_revenue or '-'}.",
               "route_target", target_id)
    return list_route_targets(user)


@router.delete("/planning/targets/{target_id}")
def delete_route_target(target_id: int, user: dict = Depends(requires("planning_edit"))):
    import route_targets
    connection = get_connection()
    try:
        route_targets.initialize(connection)
        row = connection.execute("SELECT * FROM route_targets WHERE id=?", (target_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Target not found.")
        connection.execute("DELETE FROM route_targets WHERE id=?", (target_id,))
        connection.commit()
    finally:
        connection.close()
    log_action(user, "PLANNING", "ROUTE_TARGET_DELETE", f"Target {row['route']} / {row['band']} / {row['month']} removed.",
               "route_target", target_id)
    return list_route_targets(user)


def flight_target_for(connection, flight_id):
    """The target of one sector and how far its sales have got (crew phones)."""
    import route_targets
    import time_bands
    from routers.analytics import targets_for
    f = connection.execute(
        """SELECT f.*, (SELECT MIN(substr(s.transaction_time, 12, 5)) FROM sales s WHERE s.flight_id=f.id) AS first_sale,
                  COALESCE((SELECT SUM(s.npr_amount) FROM sales s WHERE s.flight_id=f.id AND s.sale_type='NORMAL'),0) AS revenue
           FROM flights f WHERE f.id=?""", (flight_id,)).fetchone()
    if not f:
        raise HTTPException(status_code=404, detail="Flight not found.")
    bands = time_bands.settings(connection)["bands"]
    band = time_bands.band_of(f["departure_time"] or f["first_sale"], bands)
    month = f["flight_date"][:7]
    y, m = int(month[:4]), int(month[5:7])
    month_rpp = targets_for(connection, f"{month}-01", f"{month}-{calendar.monthrange(y, m)[1]:02d}")["target_rpp"]
    route = route_targets.route_of(f["origin"], f["destination"])
    found = route_targets.resolver(connection)(f["flight_date"], route, band)
    target, rpp = route_targets.flight_target(f["passengers"], month_rpp, found)
    actual = float(f["revenue"] or 0)
    pax = int(f["passengers"] or 0)
    return {"flight_id": f["id"], "route": route, "band": band,
            "band_label": next((b["label"] for b in bands if b["key"] == band), band.title()),
            "passengers": pax, "target_rpp": round(float(rpp or 0), 2), "target": round(target, 2),
            "actual": round(actual, 2), "rpp": round(actual / pax, 2) if pax else None,
            "achievement": _pct(actual, target) if target else None,
            "to_go": round(max(0.0, target - actual), 2),
            "source": found["source"] if found else f"month target {month}"}


@router.get("/flights/{flight_id}/target")
def flight_target(flight_id: int, user: dict = Depends(current_user)):
    connection = get_connection()
    try:
        return flight_target_for(connection, flight_id)
    finally:
        connection.close()
