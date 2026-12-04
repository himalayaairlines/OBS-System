"""7.24: sales targets per route and per time band, set by Management.

A target row names a route ("KTM-DXB", or "*" for every route), a time band
("MORNING", "DAY", "NIGHT", or "*") and a month ("2026-12", or "*" for every
month), with a revenue-per-passenger target and, optionally, a revenue target
per flight.

The target of a flight is the most specific row that matches it: route beats
band, band beats month. With no row at all it is the month's RPP target, as
before (passengers x RPP). Crew see their sector's target on their phone.
"""

from datetime import datetime, timezone

ANY = "*"


def initialize(connection):
    connection.execute(
        """CREATE TABLE IF NOT EXISTS route_targets (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               route TEXT NOT NULL DEFAULT '*',
               band TEXT NOT NULL DEFAULT '*',
               month TEXT NOT NULL DEFAULT '*',
               target_rpp REAL,
               target_revenue REAL,
               notes TEXT,
               updated_by TEXT, updated_at TEXT,
               UNIQUE(route, band, month))""")


def route_of(origin, destination):
    return f"{(origin or '').upper()}-{(destination or '').upper()}"


def rows(connection):
    initialize(connection)
    return [dict(r) for r in connection.execute(
        "SELECT * FROM route_targets ORDER BY route='*', route, band='*', band, month='*', month DESC")]


def _score(row):
    # Route counts most, then band, then month.
    return (row["route"] != ANY) * 4 + (row["band"] != ANY) * 2 + (row["month"] != ANY)


def resolver(connection):
    """f(flight_date, route, band) -> {target_rpp, target_revenue, source} or None."""
    table = rows(connection)

    def match(flight_date, route, band):
        month = (flight_date or "")[:7]
        best = None
        for r in table:
            if r["route"] not in (ANY, route) or r["band"] not in (ANY, band) or r["month"] not in (ANY, month):
                continue
            if r["target_rpp"] is None and r["target_revenue"] is None:
                continue
            if best is None or _score(r) > _score(best):
                best = r
        if not best:
            return None
        return {"target_rpp": best["target_rpp"], "target_revenue": best["target_revenue"], "id": best["id"],
                "source": " · ".join(x for x in (
                    best["route"] if best["route"] != ANY else "all routes",
                    best["band"].title() if best["band"] != ANY else "all times",
                    best["month"] if best["month"] != ANY else "every month") if x)}
    return match


def flight_target(passengers, month_rpp, found):
    """The revenue target of one flight, and the RPP it implies."""
    pax = int(passengers or 0)
    if found and found.get("target_revenue") is not None:
        target = float(found["target_revenue"])
        return target, (round(target / pax, 2) if pax else (found.get("target_rpp") or month_rpp))
    rpp = float(found["target_rpp"]) if found and found.get("target_rpp") is not None else float(month_rpp or 0)
    return pax * rpp, rpp


def save(connection, route, band, month, target_rpp, target_revenue, notes, who):
    initialize(connection)
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    connection.execute(
        """INSERT INTO route_targets(route,band,month,target_rpp,target_revenue,notes,updated_by,updated_at)
           VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(route,band,month) DO UPDATE SET
           target_rpp=excluded.target_rpp, target_revenue=excluded.target_revenue, notes=excluded.notes,
           updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
        (route, band, month, target_rpp, target_revenue, notes, who, now))
    return connection.execute("SELECT * FROM route_targets WHERE route=? AND band=? AND month=?",
                              (route, band, month)).fetchone()["id"]
