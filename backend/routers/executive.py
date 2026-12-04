"""7.24: the CEO view — one page, read in a minute.

Today, month to date and year to date against budget, the year-end forecast
(the same figures as Revenue Planning), the last 14 days, and the top problems
ranked by how much they matter, each with the page that fixes it.
"""

import calendar
from datetime import date, datetime, timedelta

from fastapi import APIRouter, Depends

from database import get_connection
from security import requires

router = APIRouter(tags=["executive"])

STALE_HOURS = 48


def _r(v):
    return round(float(v or 0), 2)


def _pct(a, b):
    return round(float(a) / float(b) * 100, 1) if b else None


def _hours_ago(iso_text, now):
    try:
        t = datetime.fromisoformat(str(iso_text).replace("Z", "+00:00"))
    except (TypeError, ValueError):
        return None
    if t.tzinfo:
        t = t.astimezone().replace(tzinfo=None)
    return (now - t).total_seconds() / 3600


def problems(connection, today, month_view):
    """Every open problem: severity (2 = act now, 1 = watch), what, how big, where to fix it."""
    now = datetime.now()
    out = []
    # Cash that does not match the sales.
    try:
        rows = connection.execute(
            """SELECT a.id, a.message, a.flight_id, f.flight_number, f.flight_date FROM cash_alerts a
               JOIN flights f ON f.id=a.flight_id WHERE a.closed_at IS NULL ORDER BY a.id DESC""").fetchall()
    except Exception:  # noqa: BLE001 - the cash tables appear with the cash module
        rows = []
    if rows:
        out.append({"key": "cash", "severity": 2, "count": len(rows), "page": "cash", "focus": rows[0]["flight_id"],
                    "title": f"{len(rows)} cash sheet(s) do not match the sales",
                    "detail": f"Latest: {rows[0]['flight_number']} {rows[0]['flight_date']}. Open the cash sheet and clear or explain it."})
    # Stock returns waiting for approval.
    late = [r for r in connection.execute(
        """SELECT r.id, r.submitted_at, f.flight_number, f.flight_date FROM reconciliations r
           JOIN flights f ON f.id=r.flight_id WHERE r.status='PENDING'""").fetchall()
        if (_hours_ago(r["submitted_at"], now) or 0) > STALE_HOURS]
    if late:
        out.append({"key": "returns", "severity": 2 if len(late) > 3 else 1, "count": len(late), "page": "warehouse",
                    "title": f"{len(late)} stock return(s) waiting more than {STALE_HOURS} hours",
                    "detail": "Inventory has not approved them; the stock is not back in the warehouse figures."})
    # Stock.
    stock = connection.execute(
        """SELECT SUM(CASE WHEN COALESCE(m.quantity,0)=0 THEN 1 ELSE 0 END) AS out_of_stock,
                  SUM(CASE WHEN COALESCE(m.quantity,0)>0 AND COALESCE(m.quantity,0)<=p.reorder_level THEN 1 ELSE 0 END) AS low
           FROM products p LEFT JOIN main_inventory m ON m.product_id=p.id WHERE p.active=1""").fetchone()
    if stock["out_of_stock"]:
        out.append({"key": "stock_out", "severity": 2, "count": int(stock["out_of_stock"]), "page": "warehouse",
                    "title": f"{int(stock['out_of_stock'])} product(s) out of stock in the warehouse",
                    "detail": "They cannot be loaded on the next flights. Raise an order."})
    if stock["low"]:
        out.append({"key": "stock_low", "severity": 1, "count": int(stock["low"]), "page": "warehouse",
                    "title": f"{int(stock['low'])} product(s) at or below the reorder level",
                    "detail": "Order before they run out."})
    # Orders not approved.
    old_orders = [r for r in connection.execute("SELECT requested_at FROM purchase_orders WHERE status='PENDING'")
                  if (_hours_ago(r["requested_at"], now) or 0) > STALE_HOURS]
    if old_orders:
        out.append({"key": "orders", "severity": 1, "count": len(old_orders), "page": "warehouse",
                    "title": f"{len(old_orders)} order request(s) not approved for {STALE_HOURS} hours",
                    "detail": "Approve or reject them in Main Inventory."})
    # Revenue behind budget this month.
    ach = month_view.get("pace_achievement")
    if ach is not None and ach < 90:
        out.append({"key": "budget", "severity": 2 if ach < 75 else 1, "count": None, "page": "planning",
                    "title": f"Revenue is at {ach}% of the budget for the month so far",
                    "detail": f"Behind by NPR {abs(month_view['gap']):,.0f}. See the performance review for the routes and flights behind."})
    # Flights more than 2 days old still open (sales or returns not finished).
    cutoff = (today - timedelta(days=2)).isoformat()
    open_old = connection.execute(
        "SELECT COUNT(*) FROM flights WHERE status='OPEN' AND flight_date < ?", (cutoff,)).fetchone()[0]
    if open_old:
        out.append({"key": "open_flights", "severity": 1, "count": int(open_old), "page": "inventory",
                    "title": f"{int(open_old)} flight(s) older than 2 days still open",
                    "detail": "Their sales or stock return are not finished, so the figures are not final."})
    out.sort(key=lambda p: (-p["severity"], -(p["count"] or 0)))
    return out


@router.get("/executive/summary")
def summary(user: dict = Depends(requires("planning"))):
    from routers.analytics import period_stats
    from routers.planning import _budget_rows, _forecast
    today = date.today()
    connection = get_connection()
    try:
        year = today.year
        rows = _budget_rows(connection, year)
        month_key = today.isoformat()[:7]
        mrow = next(r for r in rows if r["month"] == month_key)
        days_in_month = calendar.monthrange(year, today.month)[1]
        day = period_stats(connection, today.isoformat(), today.isoformat(), with_bands=False)
        mtd = period_stats(connection, f"{month_key}-01", today.isoformat(), with_bands=False)
        ytd = period_stats(connection, f"{year}-01-01", today.isoformat(), with_bands=False)
        last14 = period_stats(connection, (today - timedelta(days=13)).isoformat(), today.isoformat(), with_bands=False)
        month_budget = mrow["budget"]["revenue"]
        # Budget so far = the month's budget spread over its days.
        pace = month_budget * today.day / days_in_month if month_budget else None
        ytd_budget = sum((r["budget"]["revenue"] or 0) for r in rows if r["month"] < month_key) + (pace or 0)
        forecast = _forecast(rows)
        rev = next(line for line in forecast["lines"] if line["key"] == "revenue")
        contribution = next(line for line in forecast["lines"] if line["key"] == "contribution")
        month_view = {
            "month": month_key, "revenue": _r(mtd["revenue"]), "passengers": mtd["passengers"], "rpp": mtd["rpp"],
            "flights": mtd["flights"], "budget": month_budget, "budget_to_date": _r(pace) if pace else None,
            "pace_achievement": _pct(mtd["revenue"], pace) if pace else None,
            "gap": _r(mtd["revenue"] - pace) if pace else None,
            "target_rpp": mtd["target_rpp"], "rpp_achievement": _pct(mtd["rpp"], mtd["target_rpp"]) if mtd["passengers"] else None,
            "margin": mtd["margin"],
        }
        found = problems(connection, today, month_view)
    finally:
        connection.close()
    return {
        "as_of": datetime.now().isoformat(timespec="minutes"),
        "today": {"date": today.isoformat(), "revenue": _r(day["revenue"]), "passengers": day["passengers"],
                  "flights": day["flights"], "transactions": day["transactions"], "rpp": day["rpp"]},
        "month": month_view,
        "year": {"year": year, "revenue": _r(ytd["revenue"]), "budget_to_date": _r(ytd_budget),
                 "achievement": _pct(ytd["revenue"], ytd_budget) if ytd_budget else None,
                 "budget": rev["budget"], "forecast": rev["budget_plan"], "forecast_run_rate": rev["run_rate"],
                 "forecast_vs_budget": rev["budget_plan_vs_budget"], "run_rate_vs_budget": rev["run_rate_vs_budget"],
                 "contribution_forecast": contribution["budget_plan"]},
        "last_14_days": [{"date": s["date"], "revenue": s["revenue"], "passengers": s["passengers"]} for s in last14["series"]],
        "top_products": last14["products"][:5],
        "problems": found[:3], "problem_count": len(found),
    }


# ------------------------------------------------------- monthly report --
def _month_param(month):
    import re
    from fastapi import HTTPException
    import monthly_report
    month = month or monthly_report.previous_month()
    if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", month):
        raise HTTPException(status_code=400, detail="Month must look like 2026-11.")
    return month


@router.get("/executive/monthly-report")
def monthly_report_status(user: dict = Depends(requires("planning"))):
    import monthly_report
    connection = get_connection()
    try:
        monthly_report.initialize(connection)
        return {"previous_month": monthly_report.previous_month(),
                "recipients": [{"name": r["name"], "email": r["email"]} for r in monthly_report.recipients(connection)],
                "sent": [dict(r) for r in connection.execute("SELECT * FROM monthly_reports ORDER BY month DESC LIMIT 12")]}
    finally:
        connection.close()


@router.get("/executive/monthly-report.pdf")
def monthly_report_pdf(month: str | None = None, user: dict = Depends(requires("planning"))):
    from fastapi.responses import Response
    import monthly_report
    month = _month_param(month)
    connection = get_connection()
    try:
        content = monthly_report.pdf(connection, month)
    finally:
        connection.close()
    return Response(content, media_type="application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="OBS-management-report-{month}.pdf"'})


@router.post("/executive/monthly-report/send")
def monthly_report_send(month: str | None = None, user: dict = Depends(requires("planning"))):
    from fastapi import HTTPException
    import monthly_report
    from security import log_action
    month = _month_param(month)
    connection = get_connection()
    try:
        try:
            sent = monthly_report.send(connection, month, user["employee_id"])
        except RuntimeError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        connection.commit()
    finally:
        connection.close()
    log_action(user, "PLANNING", "MONTHLY_REPORT", f"Management report {month} sent to {', '.join(sent)}.", "monthly_report", None)
    return {"month": month, "to": sent}
