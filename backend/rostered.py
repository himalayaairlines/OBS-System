"""7.21: which logins a sector waits for.

A crew login is put on a sector by Inventory, or because the crew added the
name to the duty group on board. The second kind gives the person access, but
the sector does not wait for them (to finish, count, or declare) until they
have actually done something on it: many never open the app.
"""


def all_on_leg(connection, flight_id):
    return [r["crew_account"] for r in connection.execute(
        "SELECT crew_account FROM flight_assignments WHERE flight_id=? ORDER BY id", (flight_id,))]


def required_on_leg(connection, flight_id):
    devices = all_on_leg(connection, flight_id)
    try:
        on_board = {r["crew_account"] for r in connection.execute(
            "SELECT crew_account FROM flight_assignments WHERE flight_id=? AND added_on_board=1", (flight_id,))}
    except Exception:  # noqa: BLE001 - database not upgraded yet
        return devices
    if not on_board:
        return devices
    active = {r["device"] for r in connection.execute(
        "SELECT device FROM trip_device_state WHERE flight_id=?", (flight_id,))}
    active |= {r["crew_id"] for r in connection.execute(
        "SELECT DISTINCT crew_id FROM sales WHERE flight_id=?", (flight_id,))}
    active |= {r["device"] for r in connection.execute(
        "SELECT device FROM sector_stock_counts WHERE flight_id=?", (flight_id,))}
    return [d for d in devices if d not in on_board or d in active] or devices
