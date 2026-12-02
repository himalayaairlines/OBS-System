"""Dashboard, top-product analysis, commission ranking and audit logs.

Commission is driven by `sales.sold_by_crew_member_id`: the crew member the
device recorded against each sale. Two models are supported and the choice
lives in database.COMMISSION_MODEL:

  INDIVIDUAL -> a crew member earns COMMISSION_RATE of what they sold
  POOLED     -> the sector's commission is split across its duty group

Because the seller is stored on the sale itself, neither model can be
retrospectively altered by editing a group afterwards.
"""

from collections import defaultdict

from fastapi import APIRouter, Depends
from fastapi import HTTPException

from database import COMMISSION_MODEL, COMMISSION_RATE, CREW_ROLES, get_connection
from paging import PageParam, PageSizeParam, paginate_list, paginate_sql
from security import (
    current_user, date_filters, permissions_for, requires, today_iso, validate_date,
)

router = APIRouter(tags=["analytics"])


def requires_any(*permissions: str):
    def dependency(user: dict = Depends(current_user)) -> dict:
        if not any(p in permissions_for(user["role"]) for p in permissions):
            raise HTTPException(status_code=403, detail="You do not have permission to perform this action.")
        return user
    return dependency

TARGET_RPP = 270.0  # NPR of onboard revenue per passenger


def _live_condition(connection):
    """7.19: (sql, params) keeping OBS flights on and after the OBS start date."""
    from routers.history import live_condition
    return live_condition(connection)


def _flight_conditions(year, month, day, destination=None, direction=None):
    conditions, params = date_filters(year, month, day, "f.flight_date")
    if destination:
        conditions.append("f.destination=?")
        params.append(destination.strip().upper())
    if direction:
        conditions.append("f.direction=?")
        params.append(direction.strip().upper())
    return conditions, params


# --------------------------------------------------------------------------- #
# Management dashboard
# --------------------------------------------------------------------------- #
@router.get("/dashboard")
def dashboard(year: int | None = None, month: int | None = None, day: int | None = None,
              destination: str | None = None, user: dict = Depends(requires("dashboard"))):
    conditions, params = _flight_conditions(year, month, day, destination)

    connection = get_connection()
    try:
        # 7.19: OBS sales count from the OBS start date; the days before it
        # come from the manual records (routers/history.py).
        from routers.history import cutover_info, history_slice
        live_cond, live_params = _live_condition(connection)
        if live_cond:
            conditions = conditions + [live_cond]
            params = params + live_params
        where = ("WHERE " + " AND ".join(conditions)) if conditions else ""
        flight_rows = connection.execute(
            f"""SELECT f.id, f.flight_number, f.flight_date, f.origin, f.destination,
                       f.direction, f.aircraft, f.passengers, d.label AS duty_group_label,
                       COALESCE(SUM(CASE WHEN s.sale_type='NORMAL' THEN s.npr_amount END),0) AS revenue,
                       COALESCE(SUM(CASE WHEN s.sale_type='NORMAL' THEN s.quantity END),0) AS units,
                       COUNT(DISTINCT CASE WHEN s.sale_type='NORMAL' THEN s.order_ref END) AS transactions
                FROM flights f
                LEFT JOIN sales s ON s.flight_id = f.id
                LEFT JOIN duty_groups d ON d.flight_id = f.id
                {where}
                GROUP BY f.id
                ORDER BY f.flight_date DESC, f.flight_number""",
            params,
        ).fetchall()

        flights, revenue, passengers, units, transactions = [], 0.0, 0, 0, 0
        for row in flight_rows:
            amount = float(row["revenue"] or 0)
            pax = int(row["passengers"] or 0)
            revenue += amount
            passengers += pax
            units += int(row["units"] or 0)
            transactions += int(row["transactions"] or 0)
            flights.append({
                **{k: row[k] for k in (
                    "id", "flight_number", "flight_date", "origin", "destination",
                    "direction", "aircraft", "duty_group_label")},
                "passengers": pax,
                "revenue": round(amount, 2),
                "units": int(row["units"] or 0),
                "transactions": int(row["transactions"] or 0),
                "rpp": round(amount / pax, 2) if pax else 0.0,
            })

        rpp = revenue / passengers if passengers else 0.0

        # Product mix. The sales-side filter is applied inside the join so that
        # products with no sales in the window still appear with a zero.
        flight_scope = f"SELECT f.id FROM flights f {where}"
        product_rows = connection.execute(
            f"""SELECT p.id, p.product_name, p.category,
                       COALESCE(SUM(CASE WHEN s.sale_type='NORMAL' THEN s.quantity END),0) AS units,
                       COALESCE(SUM(CASE WHEN s.sale_type='NORMAL' THEN s.npr_amount END),0) AS revenue,
                       COALESCE(SUM(CASE WHEN s.sale_type='NORMAL'
                                         THEN s.quantity * p.cost END),0) AS cost
                FROM products p
                LEFT JOIN sales s
                       ON s.product_id = p.id
                      AND s.flight_id IN ({flight_scope})
                WHERE p.active = 1
                GROUP BY p.id
                ORDER BY revenue DESC""",
            params,
        ).fetchall()
        products = [{
            "product_id": r["id"], "product_name": r["product_name"], "category": r["category"],
            "units": int(r["units"] or 0), "revenue": round(float(r["revenue"] or 0), 2),
            "margin": round(float(r["revenue"] or 0) - float(r["cost"] or 0), 2),
        } for r in product_rows]

        # Revenue by route, useful for the destination filter.
        # Aggregate per flight first, otherwise the join would multiply PAX by
        # the number of sale lines on that flight.
        route_rows = connection.execute(
            f"""SELECT route, SUM(revenue) AS revenue, SUM(passengers) AS passengers,
                       COUNT(*) AS flights
                FROM (
                    SELECT f.origin || '-' || f.destination AS route,
                           f.passengers AS passengers,
                           COALESCE(SUM(CASE WHEN s.sale_type='NORMAL'
                                             THEN s.npr_amount END),0) AS revenue
                    FROM flights f LEFT JOIN sales s ON s.flight_id = f.id
                    {where}
                    GROUP BY f.id
                )
                GROUP BY route ORDER BY revenue DESC""",
            params,
        ).fetchall()
        routes = [{
            "route": r["route"],
            "revenue": round(float(r["revenue"] or 0), 2),
            "passengers": int(r["passengers"] or 0),
            "flights": int(r["flights"] or 0),
            "rpp": round(float(r["revenue"] or 0) / int(r["passengers"]), 2) if r["passengers"] else 0.0,
        } for r in route_rows]

        # Daily trend for the line chart.
        trend_rows = connection.execute(
            f"""SELECT f.flight_date AS day,
                       COALESCE(SUM(CASE WHEN s.sale_type='NORMAL' THEN s.npr_amount END),0) AS revenue
                FROM flights f LEFT JOIN sales s ON s.flight_id = f.id
                {where}
                GROUP BY f.flight_date ORDER BY f.flight_date""",
            params,
        ).fetchall()
        trend = [{"day": r["day"], "revenue": round(float(r["revenue"] or 0), 2)} for r in trend_rows]
        # 7.18: the period before, day by day, drawn on the same chart.
        prev_label, trend_prev = None, []
        if year:
            y, m, d = int(year), int(month) if month else None, int(day) if day else None
            if d and m:
                import datetime as _dt
                pd = _dt.date(y, m, d) - _dt.timedelta(days=1)
                py, pm, pdd = pd.year, pd.month, pd.day
            elif m:
                py, pm, pdd = (y - 1, 12, None) if m == 1 else (y, m - 1, None)
            else:
                py, pm, pdd = y - 1, None, None
            pc, pp = _flight_conditions(py, pm, pdd, destination)
            if live_cond:
                pc, pp = pc + [live_cond], pp + live_params
            pwhere = ("WHERE " + " AND ".join(pc)) if pc else ""
            trend_prev = [{"day": r["day"], "revenue": round(float(r["revenue"] or 0), 2)} for r in connection.execute(
                f"""SELECT f.flight_date AS day,
                           COALESCE(SUM(CASE WHEN s.sale_type='NORMAL' THEN s.npr_amount END),0) AS revenue
                    FROM flights f LEFT JOIN sales s ON s.flight_id = f.id {pwhere}
                    GROUP BY f.flight_date ORDER BY f.flight_date""", pp)]
            prev_label = (f"{py:04d}-{pm:02d}-{pdd:02d}" if pdd else f"{py:04d}-{pm:02d}" if pm else str(py))

        currency_rows = connection.execute(
            f"""SELECT s.transaction_currency AS currency,
                       COALESCE(SUM(s.npr_amount),0) AS revenue, COUNT(*) AS lines
                FROM sales s JOIN flights f ON f.id = s.flight_id
                {where} {'AND' if conditions else 'WHERE'} s.sale_type='NORMAL'
                GROUP BY s.transaction_currency ORDER BY revenue DESC""",
            params,
        ).fetchall()
        currencies = [{"currency": r["currency"], "revenue": round(float(r["revenue"] or 0), 2),
                       "lines": int(r["lines"])} for r in currency_rows]

        destinations = [r["destination"] for r in connection.execute(
            "SELECT DISTINCT destination FROM flights ORDER BY destination"
        ).fetchall()]
        # 7.18: the target the administrator set for this period.
        target = targets_for(connection, *_period_bounds(year, month, day))
        # 7.18: which data exists at all, so the page can say "from ... to ...".
        cov = connection.execute(
            """SELECT MIN(f.flight_date) AS first, MAX(f.flight_date) AS last, COUNT(*) AS flights,
                      (SELECT MIN(f2.flight_date) FROM flights f2 WHERE EXISTS (SELECT 1 FROM sales s WHERE s.flight_id=f2.id)) AS sales_first,
                      (SELECT MAX(f2.flight_date) FROM flights f2 WHERE EXISTS (SELECT 1 FROM sales s WHERE s.flight_id=f2.id)) AS sales_last,
                      (SELECT COUNT(*) FROM sales WHERE sale_type='NORMAL') AS sales
               FROM flights f""").fetchone()
        coverage = dict(cov)
        try:
            up = connection.execute("SELECT MIN(period_start) AS first, MAX(period_end) AS last, COUNT(DISTINCT upload_id) AS uploads FROM sales_history").fetchone()
            coverage["report_first"], coverage["report_last"], coverage["report_uploads"] = up["first"], up["last"], up["uploads"]
        except Exception:
            coverage["report_first"] = coverage["report_last"] = None
            coverage["report_uploads"] = 0

        # 7.19: the manual records of the same days are part of the period.
        start, end = _period_bounds(year, month, day)
        info = cutover_info(connection)
        hist = history_slice(connection, start, end) if not destination else history_slice(connection, "2999-01-01", "2999-01-01")
        hist_prev = None
        if year and prev_label and not destination:
            ps, pe = _period_bounds(py, pm, pdd)
            hist_prev = history_slice(connection, ps, pe)
        # Month by month for a year (or all time): OBS and manual together.
        month_live = {}
        if not month:
            for r in connection.execute(
                    f"""SELECT substr(f.flight_date,1,7) AS ym, COUNT(*) AS flights, SUM(f.passengers) AS passengers,
                               SUM(rev) AS revenue, SUM(units) AS units
                        FROM (SELECT f.id, f.flight_date, f.passengers,
                                     COALESCE(SUM(CASE WHEN s.sale_type='NORMAL' THEN s.npr_amount END),0) AS rev,
                                     COALESCE(SUM(CASE WHEN s.sale_type='NORMAL' THEN s.quantity END),0) AS units
                              FROM flights f LEFT JOIN sales s ON s.flight_id=f.id {where} GROUP BY f.id) f
                        GROUP BY ym""", params):
                month_live[r["ym"]] = dict(r)
            month_targets = {}
            keys = sorted(set(month_live) | set(hist["monthly"]))
            for ym in keys:
                y_, m_ = int(ym[:4]), int(ym[5:])
                month_targets[ym] = targets_for(connection, *_period_bounds(y_, m_, None))
    finally:
        connection.close()

    target_rpp = target["target_rpp"]
    hub = hub_of(flights) if flights else "KTM"
    for f in flights:
        f["station"], f["leg"] = station_of(f, hub)

    # ---- 7.19: OBS + manual records, as one set of figures ----
    live_revenue, live_pax, live_units = revenue, passengers, units
    revenue = live_revenue + hist["revenue"]
    passengers = live_pax + hist["passengers"]
    units = live_units + hist["units"]
    rpp_revenue = live_revenue + hist["pax_revenue"]
    rpp = rpp_revenue / passengers if passengers else 0.0
    from routers.history import merge_products
    if hist["products"]:
        products = merge_products(products, hist["products"])
    # Trend: by day within a month, by month over a year.
    by_month_view = not month
    def _series(live_points, h):
        acc = {}
        for pt in live_points:
            key = pt["day"][:7] if by_month_view else pt["day"]
            e = acc.setdefault(key, {"day": key, "revenue": 0.0, "manual": 0.0})
            e["revenue"] += pt["revenue"]
        if h and h["available"]:
            src = h["monthly"] if by_month_view else h["daily"]
            for key, v in src.items():
                amount = v["revenue"] if by_month_view else v
                e = acc.setdefault(key, {"day": key, "revenue": 0.0, "manual": 0.0})
                e["revenue"] += amount
                e["manual"] += amount
        return [{"day": k, "revenue": round(v["revenue"], 2), "manual": round(v["manual"], 2)} for k, v in sorted(acc.items())]
    if by_month_view:
        trend = _series(trend, hist)
        trend_prev = _series(trend_prev, hist_prev) if year else []
    else:
        trend = _series(trend, hist)
        trend_prev = _series(trend_prev, hist_prev)
    months_table = []
    if by_month_view:
        for ym in sorted(set(month_live) | set(hist["monthly"])):
            lv = month_live.get(ym, {})
            hv = hist["monthly"].get(ym)
            m_rev = float(lv.get("revenue") or 0) + (hv["revenue"] if hv else 0)
            m_pax = int(lv.get("passengers") or 0) + (round(hv["passengers"]) if hv else 0)
            m_rpp_rev = float(lv.get("revenue") or 0) + (hv["pax_revenue"] if hv else 0)
            t = month_targets[ym]
            m_rpp = m_rpp_rev / m_pax if m_pax else None
            source = "manual" if hv and not lv else "obs" if lv and not hv else "both"
            months_table.append({
                "month": ym, "source": source, "revenue": round(m_rev, 2),
                "manual_revenue": round(hv["revenue"], 2) if hv else 0.0,
                "obs_revenue": round(float(lv.get("revenue") or 0), 2),
                "units": int(lv.get("units") or 0) + (round(hv["units"]) if hv else 0),
                "cost": round(hv["cost"], 2) if hv else None,
                "passengers": m_pax, "pax_complete": not (hv and not hv["pax_known"]),
                "flights": int(lv.get("flights") or 0) + (round(hv["flights"]) if hv else 0),
                "rpp": round(m_rpp, 2) if m_rpp is not None else None,
                "target_rpp": t["target_rpp"], "target_revenue": t["target_revenue"],
                "achievement": round(m_rpp / t["target_rpp"] * 100, 1) if m_rpp is not None and t["target_rpp"] else None,
                "revenue_achievement": round(m_rev / t["target_revenue"] * 100, 1) if t["target_revenue"] else None,
            })
    sources = {
        "cutover": info,
        "manual": {"revenue": hist["revenue"], "units": hist["units"], "passengers": hist["passengers"],
                   "flights": hist["flights"], "first": hist["first"], "last": hist["last"],
                   "estimated": hist["estimated"], "pax_missing": hist["pax_missing"],
                   "periods": len(hist["periods"]), "cost": hist["cost"],
                   "excluded": "destination" if destination and info["date"] else None},
        "obs": {"revenue": round(live_revenue, 2), "passengers": live_pax, "units": live_units,
                "flights": len(flights), "from": info["date"]},
    }
    return {
        "currency": "NPR",
        "target_rpp": target_rpp,
        "target_revenue": target["target_revenue"],
        "rpp": round(rpp, 2),
        "gap": round(rpp - target_rpp, 2),
        "achievement": round(rpp / target_rpp * 100, 2) if target_rpp else 0.0,
        "hub": hub,
        "coverage": coverage,
        "stations": stations_from(flights, hub),
        "revenue": round(revenue, 2),
        "passengers": passengers,
        "units": units,
        "transactions": transactions,
        # Transactions exist for OBS sales only, so the basket is OBS revenue / OBS transactions.
        "basket": round(live_revenue / transactions, 2) if transactions else 0.0,
        # Commission is reported from the same rate the payroll figure uses, so
        # the dashboard cannot drift from the crew ranking.
        "commission_rate": COMMISSION_RATE,
        "commission_model": COMMISSION_MODEL,
        # Commission is worked out by OBS for the crew; manual months were paid outside it.
        "commission_npr": round(live_revenue * COMMISSION_RATE, 2),
        "flight_count": len(flights),
        "flights": flights,
        "products": products,
        "routes": routes,
        "trend": trend,
        "trend_prev": trend_prev, "prev_label": prev_label,
        "trend_unit": "month" if not month else "day",
        "months": months_table, "sources": sources,
        "rpp_basis": "complete" if not hist["pax_missing"] else "partial",
        "rpp_revenue": round(rpp_revenue, 2),
        "currencies": currencies,
        "destinations": destinations,
    }


@router.get("/top-products")
def top_products(year: int | None = None, month: int | None = None, day: int | None = None,
                 destination: str | None = None, limit: int = 10,
                 user: dict = Depends(requires("dashboard"))):
    conditions, params = _flight_conditions(year, month, day, destination)
    conditions.append("s.sale_type='NORMAL'")
    where = "WHERE " + " AND ".join(conditions)

    connection = get_connection()
    try:
        rows = connection.execute(
            f"""SELECT p.id, p.product_code, p.product_name, p.category,
                       SUM(s.quantity) AS units,
                       SUM(s.npr_amount) AS revenue,
                       SUM(s.quantity * p.cost) AS cost,
                       COUNT(DISTINCT s.flight_id) AS flights
                FROM sales s
                JOIN products p ON p.id = s.product_id
                JOIN flights f ON f.id = s.flight_id
                {where}
                GROUP BY p.id
                ORDER BY revenue DESC
                LIMIT ?""",
            [*params, min(limit, 50)],
        ).fetchall()
        return [{
            "product_id": r["id"], "product_code": r["product_code"],
            "product_name": r["product_name"], "category": r["category"],
            "units": int(r["units"] or 0), "revenue": round(float(r["revenue"] or 0), 2),
            "margin": round(float(r["revenue"] or 0) - float(r["cost"] or 0), 2),
            "flights": int(r["flights"] or 0),
        } for r in rows]
    finally:
        connection.close()


# --------------------------------------------------------------------------- #
# Commission
# --------------------------------------------------------------------------- #
def _sector_rows(connection, conditions, params):
    """NORMAL revenue per sector, split into product sales (pooled) and combo
    sales (paid to the seller). 7.11: no seller is needed for product sales."""
    where = ("WHERE " + " AND ".join(conditions)) if conditions else ""
    return connection.execute(
        f"""SELECT f.id AS flight_id, f.flight_number, f.flight_date, f.destination, f.origin,
                   d.id AS duty_group_id, d.label AS duty_group_label,
                   COALESCE(SUM(CASE WHEN s.bundle_id IS NULL THEN s.npr_amount END),0) AS product_revenue,
                   COALESCE(SUM(CASE WHEN s.bundle_id IS NOT NULL THEN s.npr_amount END),0) AS combo_revenue,
                   COUNT(DISTINCT s.order_ref) AS transactions
            FROM sales s
            JOIN flights f ON f.id = s.flight_id
            LEFT JOIN duty_groups d ON d.flight_id = f.id
            {where}{' AND ' if where else 'WHERE '}s.sale_type='NORMAL'
            GROUP BY f.id""",
        params,
    ).fetchall()


def _combo_rows(connection, conditions, params):
    """Combo (bundle) revenue per crew member per sector, from the recorded seller."""
    where = ("WHERE " + " AND ".join(conditions)) if conditions else ""
    return connection.execute(
        f"""SELECT f.id AS flight_id, m.id AS crew_member_id, m.crew_code, m.name, m.position,
                   COALESCE(SUM(s.npr_amount),0) AS revenue, COUNT(DISTINCT s.order_ref) AS transactions
            FROM sales s
            JOIN flights f ON f.id = s.flight_id
            JOIN crew_members m ON m.id = s.sold_by_crew_member_id
            {where}{' AND ' if where else 'WHERE '}s.sale_type='NORMAL' AND s.bundle_id IS NOT NULL
            GROUP BY f.id, m.id""",
        params,
    ).fetchall()


def _sector_members(connection, flight_ids):
    """Everyone rostered on each sector (the duty group the crew entered on board)."""
    if not flight_ids:
        return {}
    placeholders = ",".join("?" * len(flight_ids))
    rows = connection.execute(
        f"""SELECT d.flight_id, m.id, m.crew_code, m.name, m.position
            FROM duty_groups d
            JOIN duty_group_members dm ON dm.duty_group_id = d.id
            JOIN crew_members m ON m.id = dm.crew_member_id
            WHERE d.flight_id IN ({placeholders})""",
        tuple(flight_ids),
    ).fetchall()
    by_flight = defaultdict(list)
    for row in rows:
        by_flight[row["flight_id"]].append(dict(row))
    return by_flight


def _commission_entries(connection, conditions, params):
    """Per crew member totals (7.11, pooled):

    * product sales: the sector's pool (COMMISSION_RATE x product revenue) is
      split equally across the duty group, e.g. NPR 100 of commission and 4
      crew = NPR 25 each;
    * combo sales: COMMISSION_RATE x the combo revenue goes to the crew member
      who sold it.

    Returns (entries_by_member_id, sectors).
    """
    sectors = {}
    for row in _sector_rows(connection, conditions, params):
        sectors[row["flight_id"]] = {
            "flight_id": row["flight_id"], "flight_number": row["flight_number"],
            "flight_date": row["flight_date"], "origin": row["origin"], "destination": row["destination"],
            "duty_group_id": row["duty_group_id"],
            "duty_group_label": row["duty_group_label"] or row["flight_number"],
            "product_revenue_npr": float(row["product_revenue"] or 0),
            "combo_revenue_npr": float(row["combo_revenue"] or 0),
            "revenue_npr": float(row["product_revenue"] or 0) + float(row["combo_revenue"] or 0),
            "transactions": int(row["transactions"] or 0),
            "sellers": [],
        }
    combo_rows = [dict(r) for r in _combo_rows(connection, conditions, params)]
    for row in combo_rows:
        if row["flight_id"] in sectors:
            sectors[row["flight_id"]]["sellers"].append(row)

    members_by_flight = _sector_members(connection, list(sectors))
    entries = {}

    def entry_for(member):
        return entries.setdefault(member["id"], {
            "crew_member_id": member["id"], "crew_code": member["crew_code"],
            "name": member["name"], "position": member["position"],
            "sales_npr": 0.0, "commission_npr": 0.0,
            "combo_sales_npr": 0.0, "combo_commission_npr": 0.0,
            "transactions": 0, "sectors": set(), "combo_sectors": set(),
        })

    for sector in sectors.values():
        roster = members_by_flight.get(sector["flight_id"], [])
        sector["member_count"] = len(roster)
        pool = sector["product_revenue_npr"] * COMMISSION_RATE
        sector["pool_npr"] = pool
        sector["share_npr"] = pool / len(roster) if roster else 0.0
        for member in roster:
            entry = entry_for(member)
            entry["commission_npr"] += sector["share_npr"]
            entry["sales_npr"] += sector["product_revenue_npr"] / len(roster)
            entry["sectors"].add(sector["duty_group_label"])
        for row in sector["sellers"]:
            entry = entry_for({"id": row["crew_member_id"], "crew_code": row["crew_code"],
                               "name": row["name"], "position": row["position"]})
            revenue = float(row["revenue"] or 0)
            entry["combo_sales_npr"] += revenue
            entry["combo_commission_npr"] += revenue * COMMISSION_RATE
            entry["transactions"] += int(row["transactions"] or 0)
            entry["combo_sectors"].add(sector["duty_group_label"])
    return entries, sectors


def _render_sector(sector):
    return {
        "flight_id": sector["flight_id"],
        "flight_number": sector["flight_number"],
        "flight_date": sector["flight_date"],
        "origin": sector.get("origin"),
        "destination": sector["destination"],
        "duty_group_id": sector["duty_group_id"],
        "duty_group_label": sector["duty_group_label"],
        "member_count": sector.get("member_count", 0),
        "revenue_npr": round(sector["revenue_npr"], 2),
        "product_revenue_npr": round(sector["product_revenue_npr"], 2),
        "combo_revenue_npr": round(sector["combo_revenue_npr"], 2),
        "commission_pool_npr": round(sector.get("pool_npr", 0.0), 2),
        "share_npr": round(sector.get("share_npr", 0.0), 2),
        "combo_commission_npr": round(sector["combo_revenue_npr"] * COMMISSION_RATE, 2),
        "sellers": sorted(
            [{
                "crew_member_id": r["crew_member_id"],
                "crew_code": r["crew_code"],
                "name": r["name"],
                "combo_sales_npr": round(float(r["revenue"] or 0), 2),
                "combo_commission_npr": round(float(r["revenue"] or 0) * COMMISSION_RATE, 2),
                "transactions": int(r["transactions"] or 0),
            } for r in sector["sellers"]],
            key=lambda r: r["combo_sales_npr"], reverse=True,
        ),
    }


def sector_commission(connection, flight_id: int) -> dict:
    """One sector's commission, member by member (crew view after finishing)."""
    entries, sectors = _commission_entries(connection, ["f.id=?"], [flight_id])
    sector = sectors.get(flight_id)
    roster = _sector_members(connection, [flight_id]).get(flight_id, [])
    rendered = _render_sector(sector) if sector else None
    combo_by_member = {}
    if sector:
        for r in sector["sellers"]:
            combo_by_member[r["crew_member_id"]] = float(r["revenue"] or 0)
    # 7.18: what each crew member sold on their own login (all normal sales).
    own_sales = {r["sold_by_crew_member_id"]: (float(r["npr"] or 0), int(r["tx"] or 0)) for r in connection.execute(
        """SELECT sold_by_crew_member_id, SUM(npr_amount) npr, COUNT(DISTINCT order_ref) tx FROM sales
           WHERE flight_id=? AND sale_type='NORMAL' AND sold_by_crew_member_id IS NOT NULL
           GROUP BY sold_by_crew_member_id""", (flight_id,))}
    members = []
    for m in roster:
        combo = combo_by_member.get(m["id"], 0.0)
        share = sector["share_npr"] if sector else 0.0
        members.append({
            "crew_member_id": m["id"], "crew_code": m["crew_code"], "name": m["name"], "position": m["position"],
            "share_npr": round(share, 2), "combo_sales_npr": round(combo, 2),
            "own_sales_npr": round(own_sales.get(m["id"], (0.0, 0))[0], 2),
            "own_transactions": own_sales.get(m["id"], (0.0, 0))[1],
            "combo_commission_npr": round(combo * COMMISSION_RATE, 2),
            "total_npr": round(share + combo * COMMISSION_RATE, 2),
        })
    flight = connection.execute(
        "SELECT id, flight_number, flight_date, origin, destination, direction, status FROM flights WHERE id=?",
        (flight_id,)).fetchone()
    return {
        "flight": dict(flight) if flight else None,
        "commission_rate": COMMISSION_RATE, "commission_model": COMMISSION_MODEL,
        "sector": rendered or {"flight_id": flight_id, "revenue_npr": 0.0, "product_revenue_npr": 0.0,
                               "combo_revenue_npr": 0.0, "commission_pool_npr": 0.0, "share_npr": 0.0,
                               "combo_commission_npr": 0.0, "member_count": len(roster), "sellers": []},
        "members": sorted(members, key=lambda m: (-m["total_npr"], m["name"])),
        "total_commission_npr": round(sum(m["total_npr"] for m in members), 2),
    }


@router.get("/crew-ranking")
def crew_ranking(year: int | None = None, month: int | None = None, day: int | None = None,
                 destination: str | None = None, all_crew: bool = False,
                 user: dict = Depends(requires("logs"))):
    """Individual performance, built from the seller recorded on each sale."""
    conditions, params = _flight_conditions(year, month, day, destination)
    connection = get_connection()
    try:
        entries, sectors = _commission_entries(connection, conditions, params)
        # 7.18: every crew member sells on their own login, so each sale names
        # its seller. This is the individual sales ranking (all normal sales,
        # products and combos), separate from the pooled commission.
        where = ("WHERE " + " AND ".join(conditions)) if conditions else ""
        sold = connection.execute(
            f"""SELECT m.id, m.crew_code, m.name, m.position,
                       ROUND(COALESCE(SUM(s.npr_amount),0),2) AS sales_npr,
                       COALESCE(SUM(s.quantity),0) AS units,
                       COUNT(DISTINCT s.order_ref) AS transactions,
                       COUNT(DISTINCT s.flight_id) AS flights
                FROM sales s JOIN flights f ON f.id = s.flight_id
                JOIN crew_members m ON m.id = s.sold_by_crew_member_id
                {where}{' AND ' if where else 'WHERE '}s.sale_type='NORMAL'
                GROUP BY m.id ORDER BY sales_npr DESC, m.name""", params).fetchall()
    finally:
        connection.close()
    sales_ranking = [{"rank": i, "crew_member_id": r["id"], "crew_code": r["crew_code"], "name": r["name"],
                      "position": r["position"], "sales_npr": float(r["sales_npr"] or 0), "units": int(r["units"] or 0),
                      "transactions": int(r["transactions"] or 0), "flights": int(r["flights"] or 0)}
                     for i, r in enumerate(sold, start=1)]

    ranking = sorted(entries.values(), key=lambda e: (-e["commission_npr"], e["name"]))
    combo_ranking = sorted((e for e in entries.values() if e["combo_commission_npr"] > 0),
                           key=lambda e: (-e["combo_commission_npr"], e["name"]))
    # Everyone on the active roster appears, including those with nothing this
    # period, so the table is the whole crew rather than only the earners.
    if all_crew:
        connection = get_connection()
        try:
            for m in connection.execute(
                    "SELECT id, crew_code, name, position FROM crew_members WHERE active=1 ORDER BY name").fetchall():
                if m["id"] not in entries:
                    ranking.append({"crew_member_id": m["id"], "crew_code": m["crew_code"], "name": m["name"],
                                    "position": m["position"], "sales_npr": 0.0, "commission_npr": 0.0,
                                    "combo_sales_npr": 0.0, "combo_commission_npr": 0.0,
                                    "transactions": 0, "sectors": set(), "combo_sectors": set()})
        finally:
            connection.close()
    result = [{
        "rank": position,
        "crew_member_id": entry["crew_member_id"],
        "crew_code": entry["crew_code"],
        "name": entry["name"],
        "position": entry["position"],
        "sectors": sorted(entry["sectors"]),
        "flights": len(entry["sectors"]),
        "transactions": entry["transactions"],
        "attributed_sales_npr": round(entry["sales_npr"], 2),
        "commission_npr": round(entry["commission_npr"], 2),
        "combo_sales_npr": round(entry["combo_sales_npr"], 2),
        "combo_commission_npr": round(entry["combo_commission_npr"], 2),
        "total_commission_npr": round(entry["commission_npr"] + entry["combo_commission_npr"], 2),
    } for position, entry in enumerate(ranking, start=1)]
    combo_result = [{
        "rank": position,
        "crew_member_id": entry["crew_member_id"],
        "crew_code": entry["crew_code"],
        "name": entry["name"],
        "position": entry["position"],
        "sectors": sorted(entry["combo_sectors"]),
        "flights": len(entry["combo_sectors"]),
        "transactions": entry["transactions"],
        "combo_sales_npr": round(entry["combo_sales_npr"], 2),
        "combo_commission_npr": round(entry["combo_commission_npr"], 2),
    } for position, entry in enumerate(combo_ranking, start=1)]

    return {
        "commission_rate": COMMISSION_RATE,
        "commission_model": COMMISSION_MODEL,
        "ranking": result,
        "combo_ranking": combo_result,
        "sales_ranking": sales_ranking,
        "sectors": sorted(
            (_render_sector(s) for s in sectors.values()),
            key=lambda s: s["revenue_npr"], reverse=True,
        ),
    }


@router.get("/crew-members/{member_id}/history")
def crew_history(member_id: int, year: int | None = None, month: int | None = None, day: int | None = None,
                 destination: str | None = None, user: dict = Depends(requires("logs"))):
    """Everything one crew member sold, sector by sector, with what they earned.

    Without a year the whole history is returned.
    """
    connection = get_connection()
    try:
        member = connection.execute("SELECT * FROM crew_members WHERE id=?", (member_id,)).fetchone()
        if not member:
            raise HTTPException(status_code=404, detail="Crew member not found.")
        conditions, params = _flight_conditions(year, month, day, destination)
        entries, sectors = _commission_entries(connection, conditions, params)
        mine = entries.get(member_id)
        where = " AND ".join(conditions + ["s.sold_by_crew_member_id=?"])
        lines = [dict(r) for r in connection.execute(
            f"""SELECT s.id, s.order_ref, s.transaction_time, s.seat_number, s.quantity, s.unit_price,
                       s.npr_amount, s.transaction_currency, s.transaction_currency_amount, s.sale_type,
                       s.remarks, s.edited_by, s.edit_remarks,
                       f.id AS flight_id, f.flight_number, f.flight_date, f.origin, f.destination,
                       COALESCE(p.product_name, b.bundle_name) AS item_name
                FROM sales s
                JOIN flights f ON f.id = s.flight_id
                LEFT JOIN products p ON p.id = s.product_id
                LEFT JOIN bundles b ON b.id = s.bundle_id
                WHERE {where}
                ORDER BY s.transaction_time DESC, s.id DESC""",
            (*params, member_id)).fetchall()]
        # Sectors they worked, including ones where they sold nothing.
        worked = [dict(r) for r in connection.execute(
            f"""SELECT f.id AS flight_id, f.flight_number, f.flight_date, f.origin, f.destination,
                       d.label AS duty_group_label
                FROM duty_group_members dm
                JOIN duty_groups d ON d.id = dm.duty_group_id
                JOIN flights f ON f.id = d.flight_id
                WHERE dm.crew_member_id=? {('AND ' + ' AND '.join(conditions)) if conditions else ''}
                ORDER BY f.flight_date DESC, f.flight_number""",
            (member_id, *params)).fetchall()]
    finally:
        connection.close()

    by_flight = defaultdict(lambda: {"sales_npr": 0.0, "items": 0, "transactions": set()})
    for line in lines:
        if line["sale_type"] != "NORMAL":
            continue
        agg = by_flight[line["flight_id"]]
        agg["sales_npr"] += float(line["npr_amount"] or 0)
        agg["items"] += int(line["quantity"] or 0)
        agg["transactions"].add(line["order_ref"])
    sector_rows = []
    for w in worked:
        agg = by_flight.get(w["flight_id"], {"sales_npr": 0.0, "items": 0, "transactions": set()})
        sec = sectors.get(w["flight_id"], {})
        share = sec.get("share_npr", 0.0)
        combo_sales = sum(float(r["revenue"] or 0) for r in sec.get("sellers", []) if r["crew_member_id"] == member_id)
        sector_rows.append({**w, "sales_npr": round(agg["sales_npr"], 2), "items": agg["items"],
                            "transactions": len(agg["transactions"]),
                            "share_npr": round(share, 2), "combo_sales_npr": round(combo_sales, 2),
                            "combo_commission_npr": round(combo_sales * COMMISSION_RATE, 2),
                            "commission_npr": round(share + combo_sales * COMMISSION_RATE, 2)})
    return {
        "crew_member": {"id": member["id"], "crew_code": member["crew_code"], "name": member["name"],
                        "position": member["position"], "active": bool(member["active"])},
        "totals": {
            "sales_npr": round(mine["sales_npr"], 2) if mine else 0.0,
            "commission_npr": round(mine["commission_npr"] + mine["combo_commission_npr"], 2) if mine else 0.0,
            "pool_commission_npr": round(mine["commission_npr"], 2) if mine else 0.0,
            "combo_sales_npr": round(mine["combo_sales_npr"], 2) if mine else 0.0,
            "combo_commission_npr": round(mine["combo_commission_npr"], 2) if mine else 0.0,
            "transactions": mine["transactions"] if mine else 0,
            "sectors": len(worked),
            "items": sum(int(l["quantity"] or 0) for l in lines if l["sale_type"] == "NORMAL"),
        },
        "commission_model": COMMISSION_MODEL, "commission_rate": COMMISSION_RATE,
        "sectors": sector_rows,
        "sales": lines,
    }


def group_summary(user: dict, date: str | None = None):
    """Sync-page summary: today's sector, who sold what, and what it earns."""
    target = validate_date(date, "date") if date else today_iso()
    device_scope = "logs" not in permissions_for(user["role"])

    connection = get_connection()
    try:
        conditions = ["f.flight_date=?"]
        params = [target]
        if device_scope:
            # Only the trip this iPad is working now (7.11). A finished trip, or
            # no trip at all, shows nothing here.
            from routers.flights import _crew_visible_rows
            ids = [r["id"] for r in _crew_visible_rows(connection, user["employee_id"])]
            if not ids:
                conditions.append("1=0")
            else:
                conditions.append(f"f.id IN ({','.join('?' * len(ids))})")
                params.extend(ids)

        entries, sectors = _commission_entries(connection, conditions, params)

        where = " AND ".join(conditions)
        transactions = connection.execute(
            f"""SELECT COUNT(DISTINCT s.order_ref) c FROM sales s
                JOIN flights f ON f.id = s.flight_id
                WHERE {where} AND s.sale_type='NORMAL'""",
            params,
        ).fetchone()["c"]
        # 7.18: the money actually taken, currency by currency (NPR, USD,
        # AED...). On a crew login: what this login collected.
        cur_where, cur_params = where, list(params)
        if user["role"] in CREW_ROLES:
            cur_where += " AND s.crew_id=?"
            cur_params.append(user["employee_id"])
        currencies = [dict(r) for r in connection.execute(
            f"""SELECT COALESCE(s.transaction_currency, 'NPR') AS currency,
                       ROUND(SUM(s.transaction_currency_amount), 2) AS amount,
                       ROUND(SUM(s.npr_amount), 2) AS npr_value,
                       COUNT(DISTINCT s.order_ref) AS transactions
                FROM sales s JOIN flights f ON f.id = s.flight_id
                WHERE {cur_where} AND s.sale_type='NORMAL'
                GROUP BY 1 ORDER BY CASE currency WHEN 'NPR' THEN 0 ELSE 1 END, currency""", cur_params)]
    finally:
        connection.close()

    rendered = sorted(
        (_render_sector(s) for s in sectors.values()),
        key=lambda s: s["revenue_npr"], reverse=True,
    )
    crew = sorted(
        ({
            "crew_member_id": e["crew_member_id"],
            "crew_code": e["crew_code"],
            "name": e["name"],
            "sales_npr": round(e["sales_npr"], 2),
            "commission_npr": round(e["commission_npr"] + e["combo_commission_npr"], 2),
            "pool_commission_npr": round(e["commission_npr"], 2),
            "combo_commission_npr": round(e["combo_commission_npr"], 2),
            "transactions": e["transactions"],
        } for e in entries.values()),
        key=lambda e: e["commission_npr"], reverse=True,
    )

    return {
        "date": target,
        "scope": "device" if device_scope else "all",
        "commission_rate": COMMISSION_RATE,
        "commission_model": COMMISSION_MODEL,
        "total_sales_npr": round(sum(s["revenue_npr"] for s in rendered), 2),
        "total_commission_npr": round(sum(e["commission_npr"] for e in crew), 2),
        "transactions": transactions,
        "sectors": rendered,
        "crew": crew,
        "currencies": currencies,
        "currencies_scope": "mine" if user["role"] in CREW_ROLES else "all",
    }


# --------------------------------------------------------------------------- #
# Audit logs
# --------------------------------------------------------------------------- #
@router.get("/logs")
def logs(year: int | None = None, month: int | None = None, day: int | None = None,
         employee_id: str | None = None, module: str | None = None,
         status: str | None = None, limit: int = 500,
         page: int | None = PageParam, page_size: int = PageSizeParam,
         user: dict = Depends(requires("logs"))):
    connection = get_connection()
    try:
        conditions, params = date_filters(year, month, day, "timestamp")
        if employee_id:
            conditions.append("employee_id=?")
            params.append(employee_id.strip().upper())
        if module:
            conditions.append("module=?")
            params.append(module.strip().upper())
        if status:
            conditions.append("status=?")
            params.append(status.strip().upper())
        where = ("WHERE " + " AND ".join(conditions)) if conditions else ""
        if page:
            return paginate_sql(connection, f"SELECT * FROM audit_logs {where} ORDER BY id DESC",
                                params, page, page_size)
        rows = connection.execute(
            f"SELECT * FROM audit_logs {where} ORDER BY id DESC LIMIT ?",
            [*params, min(limit, 2000)],
        ).fetchall()
        return [dict(r) for r in rows]
    finally:
        connection.close()


@router.get("/logs/modules")
def log_modules(user: dict = Depends(requires("logs"))):
    connection = get_connection()
    try:
        return [r["module"] for r in connection.execute(
            "SELECT DISTINCT module FROM audit_logs ORDER BY module"
        ).fetchall()]
    finally:
        connection.close()


# --------------------------------------------------------------------------- #
# 7.18: targets, round-trip routes and period comparison
# --------------------------------------------------------------------------- #
import calendar as _calendar
from collections import Counter as _Counter
from datetime import date as _date, timedelta as _timedelta

from fastapi import HTTPException as _HTTPException
from pydantic import BaseModel as _BaseModel, Field as _Field


def _period_bounds(year=None, month=None, day=None):
    """The first and last date a year / month / day filter covers (None = all time)."""
    if not year:
        return None, None
    year = int(year)
    if month and day:
        d = _date(year, int(month), int(day))
        return d.isoformat(), d.isoformat()
    if month:
        last = _calendar.monthrange(year, int(month))[1]
        return f"{year:04d}-{int(month):02d}-01", f"{year:04d}-{int(month):02d}-{last:02d}"
    return f"{year:04d}-01-01", f"{year:04d}-12-31"


def targets_for(connection, start=None, end=None):
    """The RPP and revenue targets for a period. A month without its own target
    uses the DEFAULT row (or the built-in figure). Over several months the RPP
    target is the day-weighted average and the revenue target is prorated."""
    rows = {r["month"]: r for r in connection.execute("SELECT * FROM sales_targets")}
    default = rows.get("DEFAULT")
    default_rpp = float(default["target_rpp"]) if default and default["target_rpp"] is not None else TARGET_RPP
    default_rev = float(default["target_revenue"]) if default and default["target_revenue"] is not None else None
    if not start or not end:
        return {"target_rpp": round(default_rpp, 2), "target_revenue": None, "source": "default"}
    d, stop = _date.fromisoformat(start), _date.fromisoformat(end)
    days = rpp_sum = 0.0
    revenue, has_revenue, own = 0.0, False, False
    while d <= stop:
        key = f"{d.year:04d}-{d.month:02d}"
        month_days = _calendar.monthrange(d.year, d.month)[1]
        last = min(stop, _date(d.year, d.month, month_days))
        span = (last - d).days + 1
        row = rows.get(key)
        own = own or bool(row)
        rpp = float(row["target_rpp"]) if row and row["target_rpp"] is not None else default_rpp
        rev = float(row["target_revenue"]) if row and row["target_revenue"] is not None else default_rev
        rpp_sum += rpp * span
        days += span
        if rev is not None:
            revenue += rev * span / month_days
            has_revenue = True
        d = last + _timedelta(days=1)
    return {"target_rpp": round(rpp_sum / days, 2) if days else round(default_rpp, 2),
            "target_revenue": round(revenue, 2) if has_revenue else None,
            "source": "month" if own else "default"}


def hub_of(flights):
    """The home base: the airport most flights start or end at (KTM)."""
    counts = _Counter()
    for f in flights:
        counts[f["origin"]] += 1
        counts[f["destination"]] += 1
    return counts.most_common(1)[0][0] if counts else "KTM"


def station_of(flight, hub):
    """KTM-DOH and DOH-KTM both belong to the station DOH (route KTM-DOH-KTM)."""
    if flight["origin"] == hub:
        return flight["destination"], "out"
    if flight["destination"] == hub:
        return flight["origin"], "back"
    return f"{flight['origin']}-{flight['destination']}", "out"


def stations_from(flights, hub):
    out = {}
    for f in flights:
        station, leg = station_of(f, hub)
        s = out.setdefault(station, {
            "station": station, "route": f"{hub}-{station}-{hub}" if "-" not in station else station,
            "revenue": 0.0, "passengers": 0, "flights": 0,
            "out": {"revenue": 0.0, "passengers": 0, "flights": 0, "label": f"{hub}→{station}"},
            "back": {"revenue": 0.0, "passengers": 0, "flights": 0, "label": f"{station}→{hub}"},
        })
        for bucket in (s, s[leg]):
            bucket["revenue"] += f["revenue"]
            bucket["passengers"] += f["passengers"]
            bucket["flights"] += 1
    result = []
    for s in out.values():
        for bucket in (s, s["out"], s["back"]):
            bucket["revenue"] = round(bucket["revenue"], 2)
            bucket["rpp"] = round(bucket["revenue"] / bucket["passengers"], 2) if bucket["passengers"] else 0.0
        result.append(s)
    return sorted(result, key=lambda s: -s["revenue"])


# ----------------------------- targets (admin) ----------------------------- #
class TargetIn(_BaseModel):
    month: str = _Field(pattern=r"^(DEFAULT|\d{4}-(0[1-9]|1[0-2]))$")
    target_rpp: float = _Field(gt=0, le=100000)
    target_revenue: float | None = _Field(default=None, ge=0, le=10_000_000_000)


@router.get("/sales-targets")
def list_targets(user: dict = Depends(requires("dashboard"))):
    connection = get_connection()
    try:
        rows = [dict(r) for r in connection.execute("SELECT * FROM sales_targets ORDER BY month DESC")]
    finally:
        connection.close()
    default = next((r for r in rows if r["month"] == "DEFAULT"), None)
    return {"default": default or {"month": "DEFAULT", "target_rpp": TARGET_RPP, "target_revenue": None},
            "months": [r for r in rows if r["month"] != "DEFAULT"]}


@router.put("/sales-targets")
def set_target(data: TargetIn, user: dict = Depends(requires("users"))):
    from security import log_action, now_iso
    connection = get_connection()
    try:
        connection.execute(
            """INSERT INTO sales_targets(month,target_rpp,target_revenue,updated_by,updated_at) VALUES (?,?,?,?,?)
               ON CONFLICT(month) DO UPDATE SET target_rpp=excluded.target_rpp, target_revenue=excluded.target_revenue,
                   updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
            (data.month, round(data.target_rpp, 2),
             round(data.target_revenue, 2) if data.target_revenue is not None else None, user["employee_id"], now_iso()))
        connection.commit()
    finally:
        connection.close()
    log_action(user, "TARGETS", "SET", f"Target for {data.month}: RPP NPR {data.target_rpp:,.2f}"
               + (f", revenue NPR {data.target_revenue:,.2f}" if data.target_revenue is not None else "") + ".",
               "sales_targets", None)
    return list_targets(user)


@router.delete("/sales-targets/{month}")
def delete_target(month: str, user: dict = Depends(requires("users"))):
    from security import log_action
    if month == "DEFAULT":
        raise _HTTPException(status_code=400, detail="The default target can be changed but not removed.")
    connection = get_connection()
    try:
        gone = connection.execute("DELETE FROM sales_targets WHERE month=?", (month,)).rowcount
        connection.commit()
    finally:
        connection.close()
    if not gone:
        raise _HTTPException(status_code=404, detail="No target for that month.")
    log_action(user, "TARGETS", "REMOVE", f"Removed the target for {month}.", "sales_targets", None)
    return list_targets(user)


# ------------------------------- comparison -------------------------------- #
def period_stats(connection, start, end, station=None, with_bands=True):
    """Everything the comparison shows for one period, in one go."""
    conditions = ["f.flight_date BETWEEN ? AND ?"]
    params = [start, end]
    if station:
        conditions.append("(f.origin=? OR f.destination=?)")
        params += [station, station]
    # 7.19: OBS from its start date; the manual records cover the days before.
    live_cond, live_params = _live_condition(connection)
    if live_cond:
        conditions.append(live_cond)
        params += live_params
    where = "WHERE " + " AND ".join(conditions)
    rows = connection.execute(
        f"""SELECT f.id, f.flight_number, f.flight_date, f.origin, f.destination, f.passengers,
                   COALESCE(SUM(CASE WHEN s.sale_type='NORMAL' THEN s.npr_amount END),0) AS revenue,
                   COALESCE(SUM(CASE WHEN s.sale_type='NORMAL' THEN s.quantity END),0) AS units,
                   COUNT(DISTINCT CASE WHEN s.sale_type='NORMAL' THEN s.order_ref END) AS transactions
            FROM flights f LEFT JOIN sales s ON s.flight_id=f.id {where}
            GROUP BY f.id ORDER BY f.flight_date""", params).fetchall()
    flights = [{**dict(r), "revenue": float(r["revenue"] or 0), "passengers": int(r["passengers"] or 0),
                "units": int(r["units"] or 0), "transactions": int(r["transactions"] or 0)} for r in rows]
    revenue = sum(f["revenue"] for f in flights)
    pax = sum(f["passengers"] for f in flights)
    units = sum(f["units"] for f in flights)
    tx = sum(f["transactions"] for f in flights)
    scope = f"SELECT f.id FROM flights f {where}"
    cost = connection.execute(
        f"""SELECT COALESCE(SUM(s.quantity * p.cost),0) FROM sales s JOIN products p ON p.id=s.product_id
            WHERE s.sale_type='NORMAL' AND s.flight_id IN ({scope})""", params).fetchone()[0] or 0
    by_day = {}
    for f in flights:
        d = by_day.setdefault(f["flight_date"], {"date": f["flight_date"], "revenue": 0.0, "passengers": 0, "flights": 0})
        d["revenue"] += f["revenue"]
        d["passengers"] += f["passengers"]
        d["flights"] += 1
    # 7.19: every calendar day of the period (days without flights as 0), so
    # day 1 of A lines up with day 1 of B; plus month and weekday totals.
    first, last = _date.fromisoformat(start), _date.fromisoformat(end)
    span = (last - first).days + 1
    series = []
    if span <= 400:
        for i in range(span):
            key = (first + _timedelta(days=i)).isoformat()
            d = by_day.get(key, {"date": key, "revenue": 0.0, "passengers": 0, "flights": 0})
            series.append({**d, "revenue": round(d["revenue"], 2),
                           "rpp": round(d["revenue"] / d["passengers"], 2) if d["passengers"] else 0.0})
    else:
        for d in sorted(by_day.values(), key=lambda x: x["date"]):
            series.append({**d, "revenue": round(d["revenue"], 2),
                           "rpp": round(d["revenue"] / d["passengers"], 2) if d["passengers"] else 0.0})
    by_month = {}
    for f in flights:
        m = by_month.setdefault(f["flight_date"][:7], {"month": f["flight_date"][:7], "revenue": 0.0, "passengers": 0, "flights": 0, "units": 0})
        m["revenue"] += f["revenue"]; m["passengers"] += f["passengers"]; m["flights"] += 1; m["units"] += f["units"]
    monthly = [{**m, "revenue": round(m["revenue"], 2), "rpp": round(m["revenue"] / m["passengers"], 2) if m["passengers"] else 0.0}
               for m in sorted(by_month.values(), key=lambda x: x["month"])]
    weekdays = [{"day": name, "revenue": 0.0, "passengers": 0, "flights": 0}
                for name in ("Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun")]
    for f in flights:
        w = weekdays[_date.fromisoformat(f["flight_date"]).weekday()]
        w["revenue"] += f["revenue"]; w["passengers"] += f["passengers"]; w["flights"] += 1
    for w in weekdays:
        w["revenue"] = round(w["revenue"], 2)
        w["rpp"] = round(w["revenue"] / w["passengers"], 2) if w["passengers"] else 0.0
    products = [dict(r) for r in connection.execute(
        f"""SELECT COALESCE(p.product_name, 'Other') AS name, SUM(s.quantity) AS units, ROUND(SUM(s.npr_amount),2) AS revenue
            FROM sales s LEFT JOIN products p ON p.id=s.product_id
            WHERE s.sale_type='NORMAL' AND s.flight_id IN ({scope})
            GROUP BY 1 ORDER BY revenue DESC LIMIT 25""", params)]
    crew = [dict(r) for r in connection.execute(
        f"""SELECT cm.id AS crew_member_id, cm.name, cm.crew_code,
                   ROUND(SUM(s.npr_amount),2) AS revenue, SUM(s.quantity) AS units,
                   COUNT(DISTINCT s.order_ref) AS transactions, COUNT(DISTINCT s.flight_id) AS flights
            FROM sales s JOIN crew_members cm ON cm.id=s.sold_by_crew_member_id
            WHERE s.sale_type='NORMAL' AND s.flight_id IN ({scope})
            GROUP BY cm.id ORDER BY revenue DESC LIMIT 50""", params)]
    currencies = [dict(r) for r in connection.execute(
        f"""SELECT COALESCE(s.transaction_currency,'NPR') AS currency, ROUND(SUM(s.transaction_currency_amount),2) AS amount,
                   ROUND(SUM(s.npr_amount),2) AS revenue, COUNT(DISTINCT s.order_ref) AS transactions
            FROM sales s WHERE s.sale_type='NORMAL' AND s.flight_id IN ({scope})
            GROUP BY 1 ORDER BY revenue DESC""", params)]
    target = targets_for(connection, start, end)
    # ---- 7.19: add the manual records of the same days ----
    from routers.history import cutover_info, history_slice
    hist = history_slice(connection, start, end) if not station else history_slice(connection, "2999-01-01", "2999-01-01")
    live_revenue, live_flights = revenue, len(flights)
    revenue += hist["revenue"]
    pax += hist["passengers"]
    units += hist["units"]
    cost = float(cost) + hist["cost"]
    rpp_revenue = live_revenue + hist["pax_revenue"]
    flights_total = live_flights + hist["flights"]
    flights_revenue = live_revenue + hist["flights_revenue"]
    if hist["available"]:
        for d in series:
            d["revenue"] = round(d["revenue"] + hist["daily"].get(d["date"], 0.0), 2)
            d["manual"] = round(hist["daily"].get(d["date"], 0.0), 2)
            d["rpp"] = round(d["revenue"] / d["passengers"], 2) if d["passengers"] and not d["manual"] else d["rpp"]
        if span > 400:
            have = {d["date"] for d in series}
            for day, v in hist["daily"].items():
                if day not in have:
                    series.append({"date": day, "revenue": round(v, 2), "passengers": 0, "flights": 0, "rpp": 0.0, "manual": round(v, 2)})
            series.sort(key=lambda d: d["date"])
        months = {m["month"]: m for m in monthly}
        for ym, hv in hist["monthly"].items():
            m = months.setdefault(ym, {"month": ym, "revenue": 0.0, "passengers": 0, "flights": 0, "units": 0, "rpp": 0.0})
            live_m_rev = m["revenue"]
            m["revenue"] = round(m["revenue"] + hv["revenue"], 2)
            m["manual"] = round(hv["revenue"], 2)
            m["passengers"] = m["passengers"] + round(hv["passengers"])
            m["units"] = m["units"] + round(hv["units"])
            m["flights"] = m["flights"] + round(hv["flights"])
            m["rpp"] = round((live_m_rev + hv["pax_revenue"]) / m["passengers"], 2) if m["passengers"] else 0.0
        monthly = sorted(months.values(), key=lambda m: m["month"])
        names = {p["name"]: p for p in products}
        for h in hist["products"].values():
            p = names.setdefault(h["product_name"], {"name": h["product_name"], "units": 0, "revenue": 0.0})
            p["units"] = int(p["units"] or 0) + h["units"]
            p["revenue"] = round(float(p["revenue"] or 0) + h["revenue"], 2)
        products = sorted(names.values(), key=lambda p: -p["revenue"])[:25]
    rpp = rpp_revenue / pax if pax else 0.0
    sources = {"cutover": cutover_info(connection)["date"], "manual_revenue": hist["revenue"], "obs_revenue": round(live_revenue, 2),
               "manual_from": hist["first"], "manual_to": hist["last"], "estimated": hist["estimated"],
               "pax_missing": hist["pax_missing"], "manual_excluded": bool(station)}
    return {
        "from": start, "to": end, "days": (_date.fromisoformat(end) - _date.fromisoformat(start)).days + 1,
        "revenue": round(revenue, 2), "passengers": pax, "rpp": round(rpp, 2), "flights": flights_total,
        "units": units, "transactions": tx, "basket": round(live_revenue / tx, 2) if tx else 0.0,
        "revenue_per_flight": round(flights_revenue / flights_total, 2) if flights_total else 0.0,
        "cost": round(float(cost), 2), "margin": round(revenue - float(cost), 2),
        "sources": sources, "rpp_revenue": round(rpp_revenue, 2),
        # Commission is OBS's (manual months were paid outside it).
        "commission": round(live_revenue * COMMISSION_RATE, 2),
        "target_rpp": target["target_rpp"], "target_revenue": target["target_revenue"],
        "achievement": round(rpp / target["target_rpp"] * 100, 1) if target["target_rpp"] else 0.0,
        "revenue_achievement": round(revenue / target["target_revenue"] * 100, 1) if target["target_revenue"] else None,
        "series": series, "monthly": monthly, "weekdays": weekdays,
        "products": products, "crew": crew, "currencies": currencies,
        "stations": stations_from(flights, hub_of(flights) if flights else "KTM"),
        # 7.22: Morning / Day / Night, flight by flight, passenger segments, trend by band.
        "time_bands": _band_block(connection, start, end, station) if with_bands else None,
    }


def _band_block(connection, start, end, station):
    import time_bands
    out = time_bands.stats(connection, start, end, station)
    out.pop("settings", None)
    return out


def _range(start, end, label):
    try:
        a, b = _date.fromisoformat(validate_date(start, f"{label} start")), _date.fromisoformat(validate_date(end, f"{label} end"))
    except ValueError:
        raise _HTTPException(status_code=400, detail=f"Period {label}: enter valid dates.")
    if b < a:
        raise _HTTPException(status_code=400, detail=f"Period {label}: the end is before the start.")
    if (b - a).days > 3700:
        raise _HTTPException(status_code=400, detail=f"Period {label} is longer than ten years.")
    return a.isoformat(), b.isoformat()


@router.get("/compare")
def compare(a_from: str, a_to: str, b_from: str, b_to: str, station: str | None = None,
            user: dict = Depends(requires("compare"))):
    """Period A against period B: day vs day, month vs month, year vs year or
    any two ranges, with targets, products, routes, crew and currencies."""
    a = _range(a_from, a_to, "A")
    b = _range(b_from, b_to, "B")
    code = (station or "").strip().upper()[:3] or None
    if code and not code.isalpha():
        raise _HTTPException(status_code=400, detail="Station must be an airport code such as DOH.")
    connection = get_connection()
    try:
        stations = [r[0] for r in connection.execute(
            "SELECT DISTINCT destination FROM flights UNION SELECT DISTINCT origin FROM flights ORDER BY 1")]
        return {"a": period_stats(connection, *a, code), "b": period_stats(connection, *b, code),
                "station": code, "stations": stations}
    finally:
        connection.close()


# --------------------- 7.22: time of day and passenger segment --------------------- #
class _BandIn(_BaseModel):
    key: str | None = None
    label: str = _Field(max_length=40)
    start: str = _Field(max_length=5)


class _SegmentIn(_BaseModel):
    key: str | None = None
    label: str = _Field(max_length=40)
    currencies: list[str] = []


class BandSettingsIn(_BaseModel):
    bands: list[_BandIn]
    segments: list[_SegmentIn]


@router.get("/time-bands")
def time_band_report(year: int | None = None, month: int | None = None, day: int | None = None,
                     destination: str | None = None, flight_number: str | None = None,
                     date_from: str | None = None, date_to: str | None = None,
                     user: dict = Depends(requires_any("dashboard", "compare"))):
    """Morning / Day / Night, flight by flight, passenger segments and the
    monthly trend by time band. A year/month/day filter or a date range."""
    import time_bands
    connection = get_connection()
    try:
        if date_from or date_to:
            start, end = _range(date_from or date_to, date_to or date_from, "")
        elif year:
            start, end = _period_bounds(year, month, day)
        else:
            row = connection.execute("SELECT MIN(flight_date), MAX(flight_date) FROM flights").fetchone()
            start, end = row[0] or _date.today().isoformat(), row[1] or _date.today().isoformat()
        # The trend runs over the whole year (or the 12 months up to the end of the period).
        if year and not (date_from or date_to):
            trend = (f"{int(year):04d}-01-01", f"{int(year):04d}-12-31")
        else:
            e = _date.fromisoformat(end)
            first = _date(e.year - 1, e.month, 1) if e.month == 12 else _date(e.year - 1, e.month + 1, 1)
            trend = (max(first.isoformat(), start) if (_date.fromisoformat(end) - _date.fromisoformat(start)).days > 365 else first.isoformat(), end)
        station = (destination or "").strip().upper()[:3] or None
        number = (flight_number or "").strip().upper()[:10] or None
        result = time_bands.stats(connection, start, end, station, number, *trend)
        result["flight_numbers"] = [r[0] for r in connection.execute(
            "SELECT DISTINCT flight_number FROM flights ORDER BY 1")]
        return result
    finally:
        connection.close()


@router.get("/time-bands/settings")
def band_settings(user: dict = Depends(requires_any("dashboard", "compare"))):
    import time_bands
    connection = get_connection()
    try:
        conf = time_bands.settings(connection)
        ranges = time_bands.band_ranges(conf["bands"])
        return {"bands": [{**b, "range": ranges[b["key"]]} for b in sorted(conf["bands"], key=lambda b: b["start"])],
                "segments": conf["segments"]}
    finally:
        connection.close()


@router.put("/time-bands/settings")
def save_band_settings(data: BandSettingsIn, user: dict = Depends(requires("users"))):
    """Administrator: rename the time bands and segments, move the band start
    times, and choose which currencies belong to which segment."""
    import time_bands
    from security import log_action
    connection = get_connection()
    try:
        try:
            saved = time_bands.save_settings(connection, [b.model_dump() for b in data.bands],
                                             [s.model_dump() for s in data.segments])
        except ValueError as error:
            raise _HTTPException(status_code=400, detail=str(error))
        connection.commit()
    finally:
        connection.close()
    log_action(user, "TARGETS", "TIME_BANDS",
               "Time bands: " + ", ".join(f"{b['label']} from {b['start']}" for b in saved["bands"])
               + ". Segments: " + ", ".join(f"{s['label']} ({'/'.join(s['currencies']) or 'others'})" for s in saved["segments"]) + ".",
               "app_settings", None)
    return band_settings(user)
