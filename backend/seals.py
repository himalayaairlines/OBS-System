"""7.21: trolley seal numbers, one row per case (trolley/box) of a trip.

Inventory types the warehouse seal number(s) with the load; at the end of the
trip one crew member types the closing seal number(s) with the stock return.
Everything is kept against the trip's outbound leg (the trip root), so both
sectors of a round trip share the same cases.
"""

from datetime import datetime, timezone

MAX_CASES = 20
MAX_LEN = 40


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def initialize_seals(connection):
    connection.execute(
        """CREATE TABLE IF NOT EXISTS trip_seals (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               flight_id INTEGER NOT NULL,
               case_no INTEGER NOT NULL,
               warehouse_seal TEXT, warehouse_by TEXT, warehouse_at TEXT,
               crew_seal TEXT, crew_by TEXT, crew_at TEXT,
               UNIQUE(flight_id, case_no))"""
    )


def clean(value):
    text = " ".join(str(value or "").split())[:MAX_LEN]
    return text or None


def seals_for(connection, root_id):
    initialize_seals(connection)
    return [dict(r) for r in connection.execute(
        "SELECT case_no, warehouse_seal, warehouse_by, warehouse_at, crew_seal, crew_by, crew_at "
        "FROM trip_seals WHERE flight_id=? ORDER BY case_no", (root_id,))]


def save_warehouse(connection, root_id, seals, who):
    """Replace the warehouse seal numbers; `seals` is in case order (case 1 first).

    Returns True when anything changed. A case that already has a crew closing
    seal is kept even if its warehouse number is removed.
    """
    initialize_seals(connection)
    values = [clean(s) for s in (seals or [])][:MAX_CASES]
    while values and values[-1] is None:
        values.pop()
    before = {r["case_no"]: r for r in seals_for(connection, root_id)}
    now = _now()
    changed = False
    for i, seal in enumerate(values, 1):
        old = before.get(i)
        if old and old["warehouse_seal"] == seal:
            continue
        changed = True
        connection.execute(
            """INSERT INTO trip_seals(flight_id, case_no, warehouse_seal, warehouse_by, warehouse_at)
               VALUES (?,?,?,?,?) ON CONFLICT(flight_id, case_no) DO UPDATE SET
               warehouse_seal=excluded.warehouse_seal, warehouse_by=excluded.warehouse_by,
               warehouse_at=excluded.warehouse_at""",
            (root_id, i, seal, who if seal else None, now if seal else None))
    for case_no, old in before.items():
        if case_no > len(values):
            if old["crew_seal"]:
                if old["warehouse_seal"]:
                    changed = True
                    connection.execute(
                        "UPDATE trip_seals SET warehouse_seal=NULL, warehouse_by=NULL, warehouse_at=NULL "
                        "WHERE flight_id=? AND case_no=?", (root_id, case_no))
            else:
                changed = True
                connection.execute("DELETE FROM trip_seals WHERE flight_id=? AND case_no=?", (root_id, case_no))
    return changed


def save_crew(connection, root_id, seals, who):
    """Store the crew closing seal numbers, {case_no: seal}.

    Only one crew member needs to type them: an empty box leaves what is there.
    Returns the list of case numbers that changed.
    """
    initialize_seals(connection)
    before = {r["case_no"]: r for r in seals_for(connection, root_id)}
    now = _now()
    changed = []
    for key, value in (seals or {}).items():
        try:
            case_no = int(key)
        except (TypeError, ValueError):
            continue
        seal = clean(value)
        if not seal or case_no < 1 or case_no > MAX_CASES:
            continue
        if before.get(case_no) and before[case_no]["crew_seal"] == seal:
            continue
        connection.execute(
            """INSERT INTO trip_seals(flight_id, case_no, crew_seal, crew_by, crew_at) VALUES (?,?,?,?,?)
               ON CONFLICT(flight_id, case_no) DO UPDATE SET crew_seal=excluded.crew_seal,
               crew_by=excluded.crew_by, crew_at=excluded.crew_at""",
            (root_id, case_no, seal, who, now))
        changed.append(case_no)
    return changed
