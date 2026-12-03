"""7.21: trolley seal numbers of a trip, one row per sealed place.

7.22: the places are fixed: 1 = FWD trolley, 2 = AFT trolley, 3 = the cash
pouch, 4 and up = extra seals (e.g. one added by the OBS team and another by
the crew). Each place holds several seal numbers ("154636, 154637, ...").

Inventory types the warehouse seal number(s) with the load; at the end of the
trip one crew member types the closing seal number(s) with the stock return.
Everything is kept against the trip's outbound leg (the trip root), so both
sectors of a round trip share the same cases.
"""

import re
from datetime import datetime, timezone

MAX_CASES = 20
MAX_LEN = 40          # one seal number
MAX_NUMBERS = 30      # seal numbers in one place
PLACES = {1: "FWD", 2: "AFT", 3: "Pouch"}


def place(case_no):
    """FWD, AFT, Pouch, then Extra 1, Extra 2, ..."""
    return PLACES.get(int(case_no), f"Extra {int(case_no) - len(PLACES)}")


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


def numbers(value):
    """'154636, 154637/154638 157527' -> ['154636', '154637', '154638', '157527']."""
    out = []
    for part in re.split(r"[,/;|\s]+", str(value or "")):
        part = part.strip()[:MAX_LEN]
        if part and part not in out:
            out.append(part)
    return out[:MAX_NUMBERS]


def clean(value):
    found = numbers(value)
    return ", ".join(found) or None


def seals_for(connection, root_id):
    initialize_seals(connection)
    rows = []
    for r in connection.execute(
            "SELECT case_no, warehouse_seal, warehouse_by, warehouse_at, crew_seal, crew_by, crew_at "
            "FROM trip_seals WHERE flight_id=? ORDER BY case_no", (root_id,)):
        row = dict(r)
        row["place"] = place(row["case_no"])
        row["warehouse_numbers"] = numbers(row["warehouse_seal"])
        row["crew_numbers"] = numbers(row["crew_seal"])
        rows.append(row)
    return rows


def save_warehouse(connection, root_id, seals, who, keep_none=False):
    """Replace the warehouse seal numbers; `seals` is in case order (case 1 first).

    Returns True when anything changed. A case that already has a crew closing
    seal is kept even if its warehouse number is removed.
    """
    initialize_seals(connection)
    if keep_none:
        # 7.24: null = leave that place as it is (the Load tab sends only the pouch and extras).
        current = {r["case_no"]: r["warehouse_seal"] for r in seals_for(connection, root_id)}
        seals = [current.get(i + 1) if v is None else v for i, v in enumerate(seals or [])]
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
