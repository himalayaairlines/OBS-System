"""7.24: batch numbers and expiry dates of warehouse stock.

Each delivery can carry a batch number and an expiry date; it becomes a batch
with its own remaining quantity. Stock that leaves the warehouse (a trolley
load, an adjustment) is taken first-expiry-first-out: stock received before
batches were recorded (no batch) goes first, then the batch that expires
soonest. What a flight took is remembered per batch, so a stock return or a
smaller load puts it back into the same batches.

The warehouse total (main_inventory.quantity) is unchanged by this; batches
only say which deliveries that total is made of. Products expiring within
EXPIRY_ALERT_DAYS are reported, and every inventory user gets one notification
per batch when it enters that window.
"""

from datetime import date, datetime, timedelta, timezone

EXPIRY_ALERT_DAYS = 30
RECEIPT_REASONS = {"DIRECT_RECEIPT", "ORDER_RECEIPT"}


def initialize(connection):
    connection.execute(
        """CREATE TABLE IF NOT EXISTS stock_batches (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               product_id INTEGER NOT NULL,
               batch_no TEXT,
               expiry_date TEXT,
               received_qty INTEGER NOT NULL,
               remaining_qty INTEGER NOT NULL,
               reference TEXT,
               received_at TEXT NOT NULL,
               created_by TEXT)""")
    connection.execute(
        """CREATE TABLE IF NOT EXISTS stock_batch_moves (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               batch_id INTEGER NOT NULL,
               flight_id INTEGER,
               quantity INTEGER NOT NULL,
               reason TEXT, created_at TEXT)""")
    connection.execute("CREATE INDEX IF NOT EXISTS idx_batches_product ON stock_batches(product_id, remaining_qty)")


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def fefo(connection, product_id):
    """Open batches of a product in the order they should be used."""
    initialize(connection)
    return [dict(r) for r in connection.execute(
        """SELECT * FROM stock_batches WHERE product_id=? AND remaining_qty>0
           ORDER BY expiry_date IS NULL, expiry_date, received_at, id""", (product_id,))]


def add_batch(connection, product_id, quantity, batch_no, expiry_date, reference, who):
    initialize(connection)
    cur = connection.execute(
        """INSERT INTO stock_batches(product_id,batch_no,expiry_date,received_qty,remaining_qty,reference,received_at,created_by)
           VALUES (?,?,?,?,?,?,?,?)""",
        (product_id, (batch_no or "").strip() or None, expiry_date or None, quantity, quantity, reference, _now(), who))
    return cur.lastrowid


def on_move(connection, product_id, change, reason, balance_before, flight_id=None, batch=None, who=None, reference=None):
    """Keep the batches in step with one warehouse movement (called by move_stock)."""
    initialize(connection)
    if change > 0 and reason in RECEIPT_REASONS:
        if batch and (batch.get("batch_no") or batch.get("expiry_date")):
            add_batch(connection, product_id, change, batch.get("batch_no"), batch.get("expiry_date"), reference, who)
        return
    if change < 0:
        need = -change
        tracked = sum(b["remaining_qty"] for b in fefo(connection, product_id))
        untracked = max(0, balance_before - tracked)
        need -= min(need, untracked)            # stock without a batch goes first
        for b in fefo(connection, product_id):
            if need <= 0:
                break
            take = min(need, b["remaining_qty"])
            connection.execute("UPDATE stock_batches SET remaining_qty=remaining_qty-? WHERE id=?", (take, b["id"]))
            connection.execute(
                "INSERT INTO stock_batch_moves(batch_id,flight_id,quantity,reason,created_at) VALUES (?,?,?,?,?)",
                (b["id"], flight_id, -take, reason, _now()))
            need -= take
        return
    if change > 0 and flight_id:
        # Back from a flight: into the batches that flight took from, soonest expiry first.
        left = change
        for r in connection.execute(
                """SELECT m.batch_id, -SUM(m.quantity) AS out_qty FROM stock_batch_moves m
                   JOIN stock_batches b ON b.id=m.batch_id
                   WHERE m.flight_id=? AND b.product_id=? GROUP BY m.batch_id HAVING out_qty>0
                   ORDER BY b.expiry_date IS NULL, b.expiry_date, b.id""", (flight_id, product_id)).fetchall():
            if left <= 0:
                break
            give = min(left, int(r["out_qty"]))
            connection.execute("UPDATE stock_batches SET remaining_qty=remaining_qty+? WHERE id=?", (give, r["batch_id"]))
            connection.execute(
                "INSERT INTO stock_batch_moves(batch_id,flight_id,quantity,reason,created_at) VALUES (?,?,?,?,?)",
                (r["batch_id"], flight_id, give, reason, _now()))
            left -= give
    # Anything else coming back (an adjustment up) is stock without a batch.


def summary(connection, product_id=None, today=None):
    """Per product: open batches (FEFO order), the next expiry, and what is expiring or expired."""
    initialize(connection)
    today = today or date.today()
    soon = (today + timedelta(days=EXPIRY_ALERT_DAYS)).isoformat()
    where, params = "WHERE b.remaining_qty>0", []
    if product_id:
        where += " AND b.product_id=?"
        params.append(product_id)
    out = {}
    for r in connection.execute(
            f"""SELECT b.*, p.product_name, p.product_code FROM stock_batches b JOIN products p ON p.id=b.product_id
                {where} ORDER BY b.product_id, b.expiry_date IS NULL, b.expiry_date, b.received_at, b.id""", params):
        row = dict(r)
        exp = row["expiry_date"]
        row["days_left"] = (date.fromisoformat(exp) - today).days if exp else None
        row["status"] = ("EXPIRED" if exp and exp < today.isoformat() else
                         "EXPIRING" if exp and exp <= soon else "OK")
        out.setdefault(row["product_id"], []).append(row)
    return out


def expiring(connection, today=None):
    """Every open batch expired or expiring within the alert window, soonest first."""
    rows = [b for bs in summary(connection, today=today).values() for b in bs if b["status"] != "OK"]
    return sorted(rows, key=lambda b: b["expiry_date"])


def notify_expiring(connection, today=None):
    """One notification per batch entering the window, to every inventory user."""
    from comms_core import iso, utc_now
    rows = expiring(connection, today=today)
    if not rows:
        return 0
    users = connection.execute(
        "SELECT id FROM users WHERE active=1 AND role IN ('inventory','inventory_supervisor')").fetchall()
    count = 0
    for b in rows:
        when = "expired on" if b["status"] == "EXPIRED" else "expires on"
        title = f"{b['product_name']} {when} {b['expiry_date']}"
        body = (f"Batch {b['batch_no'] or '(no number)'}: {b['remaining_qty']} pcs left in the warehouse. "
                + ("Take it out of stock." if b["status"] == "EXPIRED" else "Load it first (first expiry, first out)."))
        for u in users:
            count += connection.execute(
                """INSERT OR IGNORE INTO user_notifications
                   (user_id,idempotency_key,incident_id,product_id,kind,severity,title,body,created_at)
                   VALUES (?,?,NULL,?,'EXPIRY',?,?,?,?)""",
                (u["id"], f"EXPIRY:{b['id']}:{b['status']}:{u['id']}", b["product_id"],
                 "CRITICAL" if b["status"] == "EXPIRED" else None, title, body, iso(utc_now()))).rowcount
    return count
