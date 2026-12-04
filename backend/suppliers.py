"""7.24: suppliers, their prices and performance, purchase-order PDFs and e-mail,
reorder suggestions, price history and order notifications.

- A supplier has contact details and the products it supplies, each with a
  price and a lead time. Every price change is kept (price history).
- A purchase order can name its supplier. Approving it e-mails the supplier
  the PO as a PDF (when SMTP is set up and the supplier has an address).
- Performance comes from the orders: on-time deliveries (received on or before
  the expected date), short quantities and damaged pieces.
- Reorder suggestions: products at or below their reorder level, with how
  much to order (two reorder levels or 30 days of loading, whichever is more,
  less what is in stock and already on order) and the preferred supplier.
"""

import html
import uuid
from datetime import date, datetime, timedelta, timezone
from io import BytesIO

USAGE_DAYS = 30


def initialize(connection):
    connection.executescript(
        """CREATE TABLE IF NOT EXISTS suppliers (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               name TEXT NOT NULL UNIQUE,
               contact_person TEXT, phone TEXT, email TEXT, address TEXT,
               notes TEXT, active INTEGER NOT NULL DEFAULT 1,
               created_by TEXT, created_at TEXT, updated_by TEXT, updated_at TEXT);
           CREATE TABLE IF NOT EXISTS supplier_products (
               supplier_id INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
               product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
               price REAL, lead_time_days INTEGER, preferred INTEGER NOT NULL DEFAULT 0,
               updated_by TEXT, updated_at TEXT,
               PRIMARY KEY (supplier_id, product_id));
           CREATE TABLE IF NOT EXISTS supplier_price_history (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               supplier_id INTEGER, product_id INTEGER NOT NULL,
               price REAL NOT NULL, source TEXT, reference TEXT,
               recorded_by TEXT, recorded_at TEXT NOT NULL);
           CREATE TABLE IF NOT EXISTS notification_attachments (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               job_id INTEGER NOT NULL, filename TEXT NOT NULL, mime TEXT NOT NULL, content BLOB NOT NULL);""")
    cols = {r[1] for r in connection.execute("PRAGMA table_info(purchase_orders)")}
    for col, kind in (("supplier_id", "INTEGER"), ("invoice_no", "TEXT"), ("emailed_at", "TEXT"), ("emailed_to", "TEXT")):
        if col not in cols:
            connection.execute(f"ALTER TABLE purchase_orders ADD COLUMN {col} {kind}")
    cols = {r[1] for r in connection.execute("PRAGMA table_info(purchase_order_items)")}
    if "damaged_quantity" not in cols:
        connection.execute("ALTER TABLE purchase_order_items ADD COLUMN damaged_quantity INTEGER NOT NULL DEFAULT 0")


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ------------------------------------------------------------------ prices --
def record_price(connection, supplier_id, product_id, price, source, reference, who):
    """Keep a price only when it differs from the last one for that supplier and product."""
    if price is None:
        return
    last = connection.execute(
        """SELECT price FROM supplier_price_history WHERE product_id=? AND COALESCE(supplier_id,0)=COALESCE(?,0)
           ORDER BY id DESC LIMIT 1""", (product_id, supplier_id)).fetchone()
    if last and abs(float(last["price"]) - float(price)) < 0.005:
        return
    connection.execute(
        """INSERT INTO supplier_price_history(supplier_id,product_id,price,source,reference,recorded_by,recorded_at)
           VALUES (?,?,?,?,?,?,?)""", (supplier_id, product_id, round(float(price), 2), source, reference, who, _now()))


def price_history(connection, product_id):
    initialize(connection)
    rows = [dict(r) for r in connection.execute(
        """SELECT h.*, s.name AS supplier_name FROM supplier_price_history h LEFT JOIN suppliers s ON s.id=h.supplier_id
           WHERE h.product_id=? ORDER BY h.recorded_at, h.id""", (product_id,))]
    prev = {}
    for r in rows:
        key = r["supplier_id"] or 0
        r["change_pct"] = (round((r["price"] - prev[key]) / prev[key] * 100, 1) if prev.get(key) else None)
        prev[key] = r["price"]
    return rows


# ------------------------------------------------------------- performance --
def performance(connection, supplier_id):
    rows = connection.execute(
        """SELECT o.id, o.status, o.expected_delivery_date, o.delivery_date,
                  SUM(i.quantity) AS ordered, SUM(i.received_quantity) AS received,
                  SUM(COALESCE(i.damaged_quantity,0)) AS damaged
           FROM purchase_orders o JOIN purchase_order_items i ON i.order_id=o.id
           WHERE o.supplier_id=? GROUP BY o.id""", (supplier_id,)).fetchall()
    delivered = [r for r in rows if r["status"] in ("RECEIVED", "PARTIAL")]
    dated = [r for r in delivered if r["expected_delivery_date"] and r["delivery_date"]]
    late = [r for r in dated if r["delivery_date"] > r["expected_delivery_date"]]
    closed = [r for r in rows if r["status"] == "RECEIVED"]
    ordered = sum(int(r["ordered"] or 0) for r in delivered)
    received = sum(int(r["received"] or 0) for r in delivered)
    damaged = sum(int(r["damaged"] or 0) for r in delivered)
    short = sum(max(0, int(r["ordered"] or 0) - int(r["received"] or 0)) for r in delivered)
    return {
        "orders": len(rows), "delivered": len(delivered), "late": len(late),
        "on_time_pct": round((len(dated) - len(late)) / len(dated) * 100, 1) if dated else None,
        "short_units": short, "damaged_units": damaged,
        "fill_rate_pct": round(received / ordered * 100, 1) if ordered else None,
        "damage_pct": round(damaged / (received + damaged) * 100, 1) if (received + damaged) else None,
        "complete_orders": len(closed),
    }


def suppliers(connection, include_inactive=False):
    initialize(connection)
    out = []
    for s in connection.execute(
            f"SELECT * FROM suppliers {'' if include_inactive else 'WHERE active=1'} ORDER BY name"):
        s = dict(s)
        s["products"] = [dict(r) for r in connection.execute(
            """SELECT sp.*, p.product_name, p.product_code, p.unit FROM supplier_products sp
               JOIN products p ON p.id=sp.product_id WHERE sp.supplier_id=? ORDER BY p.product_name""", (s["id"],))]
        s["performance"] = performance(connection, s["id"])
        out.append(s)
    return out


def preferred_supplier(connection, product_id):
    """The supplier to order a product from: marked preferred, else the cheapest."""
    initialize(connection)
    row = connection.execute(
        """SELECT sp.*, s.name FROM supplier_products sp JOIN suppliers s ON s.id=sp.supplier_id
           WHERE sp.product_id=? AND s.active=1
           ORDER BY sp.preferred DESC, sp.price IS NULL, sp.price, sp.lead_time_days LIMIT 1""", (product_id,)).fetchone()
    return dict(row) if row else None


# ------------------------------------------------------------------ reorder --
def reorder_suggestions(connection, today=None):
    initialize(connection)
    today = today or date.today()
    since = (today - timedelta(days=USAGE_DAYS)).isoformat()
    usage = {r["product_id"]: int(r["used"] or 0) for r in connection.execute(
        """SELECT product_id, -SUM(change_qty) AS used FROM main_inventory_txn
           WHERE reason='OBS_LOAD' AND stock_date >= ? GROUP BY product_id""", (since,))}
    returned = {r["product_id"]: int(r["back"] or 0) for r in connection.execute(
        """SELECT product_id, SUM(change_qty) AS back FROM main_inventory_txn
           WHERE reason IN ('OBS_RETURN','OBS_RETURN_ADJ') AND stock_date >= ? GROUP BY product_id""", (since,))}
    on_order = {r["product_id"]: int(r["open_qty"] or 0) for r in connection.execute(
        """SELECT i.product_id, SUM(i.quantity - i.received_quantity) AS open_qty FROM purchase_order_items i
           JOIN purchase_orders o ON o.id=i.order_id
           WHERE o.status IN ('PENDING','APPROVED','PARTIAL') AND i.product_id IS NOT NULL GROUP BY i.product_id""")}
    out = []
    for p in connection.execute(
            """SELECT p.id, p.product_name, p.product_code, p.unit, p.cost, p.reorder_level, COALESCE(m.quantity,0) AS quantity
               FROM products p LEFT JOIN main_inventory m ON m.product_id=p.id
               WHERE p.active=1 AND COALESCE(m.quantity,0) <= p.reorder_level ORDER BY COALESCE(m.quantity,0) - p.reorder_level"""):
        used = max(0, usage.get(p["id"], 0) - returned.get(p["id"], 0))
        target = max(int(p["reorder_level"] or 0) * 2, used + int(p["reorder_level"] or 0))
        need = target - int(p["quantity"]) - on_order.get(p["id"], 0)
        if need <= 0:
            continue
        sup = preferred_supplier(connection, p["id"])
        out.append({
            "product_id": p["id"], "product_name": p["product_name"], "product_code": p["product_code"], "unit": p["unit"],
            "quantity": int(p["quantity"]), "reorder_level": int(p["reorder_level"] or 0), "on_order": on_order.get(p["id"], 0),
            "used_30_days": used, "suggested": need,
            "supplier_id": sup["supplier_id"] if sup else None, "supplier_name": sup["name"] if sup else None,
            "unit_cost": float(sup["price"]) if sup and sup.get("price") is not None else float(p["cost"] or 0),
            "lead_time_days": sup.get("lead_time_days") if sup else None,
        })
    return out


# ---------------------------------------------------------------- PO PDF --
def po_pdf(order, supplier) -> bytes:
    from xml.sax.saxutils import escape
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.lib.units import mm
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
    from menu_pdf import _font
    font, _ = _font()
    buf = BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=A4, leftMargin=16 * mm, rightMargin=16 * mm, topMargin=16 * mm,
                            bottomMargin=16 * mm, title=f"Purchase order {order['order_no']}")
    base = ParagraphStyle("b", fontName=font, fontSize=10, leading=13)
    head = ParagraphStyle("h", parent=base, fontSize=16, leading=20, textColor=colors.HexColor("#0B4F8A"))
    small = ParagraphStyle("s", parent=base, fontSize=8.5, textColor=colors.HexColor("#5B6778"))
    p = lambda v, s=base: Paragraph(escape("" if v is None else str(v)), s)  # noqa: E731
    story = [p("Himalaya Airlines · Onboard Sales", small), p(f"Purchase order {order['order_no']}", head), Spacer(1, 6)]
    meta = [["Order date", order.get("order_placement_date") or ""], ["Delivery by", order.get("expected_delivery_date") or "As agreed"],
            ["Supply", order.get("supply_type") or ""], ["Approved by", order.get("reviewed_by") or ""]]
    if supplier:
        meta = [["Supplier", supplier["name"]], ["Contact", ", ".join(x for x in (supplier.get("contact_person"), supplier.get("phone"), supplier.get("email")) if x)]] + meta
    t = Table([[p(a, small), p(b)] for a, b in meta], colWidths=[32 * mm, 140 * mm])
    t.setStyle(TableStyle([("VALIGN", (0, 0), (-1, -1), "TOP"), ("BOTTOMPADDING", (0, 0), (-1, -1), 3)]))
    story += [t, Spacer(1, 10)]
    white = ParagraphStyle("w", parent=base, textColor=colors.white)
    rows = [[p(h, white) for h in ("#", "Code", "Product", "Qty (pcs)", "Unit price (NPR)", "Amount (NPR)")]]
    total = 0.0
    for n, i in enumerate(order["items"], 1):
        amount = float(i["quantity"]) * float(i["unit_cost"] or 0)
        total += amount
        rows.append([p(n), p(i["product_code"]), p(i["product_name"]), p(i["quantity"]), p(f"{float(i['unit_cost'] or 0):,.2f}"), p(f"{amount:,.2f}")])
    rows.append(["", "", p("Total", ParagraphStyle("t", parent=base, fontName=font)), p(sum(i["quantity"] for i in order["items"])), "", p(f"{total:,.2f}")])
    lines = Table(rows, colWidths=[8 * mm, 22 * mm, 66 * mm, 20 * mm, 30 * mm, 30 * mm], repeatRows=1)
    lines.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#0B4F8A")),
        ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#C9D2DE")),
        ("ROWBACKGROUNDS", (0, 1), (-1, -2), [colors.white, colors.HexColor("#F0F3F7")]),
        ("VALIGN", (0, 0), (-1, -1), "MIDDLE")]))
    story += [lines, Spacer(1, 10)]
    if order.get("remarks"):
        story.append(p(f"Remarks: {order['remarks']}"))
    story += [Spacer(1, 14), p("Please quote the order number on the delivery note and the invoice. "
                               "Deliver with batch numbers and expiry dates marked on every carton.", small)]
    doc.build(story)
    return buf.getvalue()


def email_po(connection, order, supplier, who):
    """Queue the PO e-mail with its PDF. Returns the job id, or None when it cannot be sent."""
    import mailer
    if not supplier or not supplier.get("email"):
        return None
    cfg = mailer.load_smtp(connection)
    if not (cfg.get("enabled") and cfg.get("host") and cfg.get("sender_email")):
        return None
    pdf = po_pdf(order, supplier)
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    lines = "".join(f"<li>{html.escape(i['product_name'])}: {i['quantity']} pcs</li>" for i in order["items"])
    text = (f"Dear {supplier.get('contact_person') or supplier['name']},\n\nPlease find attached our purchase order "
            f"{order['order_no']}" + (f", for delivery by {order['expected_delivery_date']}" if order.get("expected_delivery_date") else "")
            + ".\nPlease quote the order number on the delivery note and invoice.\n\nRegards,\nHimalaya Airlines · Onboard Sales")
    body = (f"<p>Dear {html.escape(supplier.get('contact_person') or supplier['name'])},</p>"
            f"<p>Please find attached our purchase order <b>{html.escape(order['order_no'])}</b>"
            + (f", for delivery by {html.escape(order['expected_delivery_date'])}" if order.get("expected_delivery_date") else "")
            + f".</p><ul>{lines}</ul><p>Please quote the order number on the delivery note and invoice.</p>"
            "<p>Regards,<br>Himalaya Airlines · Onboard Sales</p>")
    # The queue's kinds are fixed in the schema; a PO goes out as an ALERT-kind job with its own key.
    job_id = connection.execute(
        """INSERT INTO notification_jobs
           (idempotency_key,kind,recipient_email,recipient_name,subject,body_text,body_html,
            status,max_attempts,next_attempt_at,created_by,created_at)
           VALUES (?,'ALERT',?,?,?,?,?,'PENDING',6,?,?,?)""",
        (f"PO:{order['id']}:{uuid.uuid4()}", supplier["email"], supplier.get("contact_person") or supplier["name"],
         f"Purchase order {order['order_no']} - Himalaya Airlines", text, body, now, who, now)).lastrowid
    connection.execute("INSERT INTO notification_attachments(job_id,filename,mime,content) VALUES (?,?,?,?)",
                       (job_id, f"PO-{order['order_no'].replace('/', '-')}.pdf", "application/pdf", pdf))
    connection.execute("UPDATE purchase_orders SET emailed_at=?, emailed_to=? WHERE id=?", (now, supplier["email"], order["id"]))
    return job_id


def attach(connection, message, job_id):
    """Add a queued job's attachments to its e-mail (called by the mailer)."""
    try:
        rows = connection.execute("SELECT * FROM notification_attachments WHERE job_id=?", (job_id,)).fetchall()
    except Exception:  # noqa: BLE001 - table not created yet: nothing attached
        return
    for r in rows:
        maintype, subtype = r["mime"].split("/", 1)
        message.add_attachment(bytes(r["content"]), maintype=maintype, subtype=subtype, filename=r["filename"])


# ------------------------------------------------------------ notifications --
def notify_requester(connection, order, what, who):
    """Tell the person who raised an order that it was approved, rejected or received."""
    from comms_core import iso, utc_now
    user = connection.execute("SELECT id, employee_id FROM users WHERE employee_id=? AND active=1",
                              (order["requested_by"],)).fetchone()
    if not user or user["employee_id"] == who["employee_id"]:
        return 0
    words = {"APPROVED": "approved", "REJECTED": "rejected", "RECEIVED": "received in full", "PARTIAL": "partly received"}[what]
    body = f"{who['name']} marked it {words}."
    if what == "REJECTED" and order.get("review_remarks"):
        body += f" Remarks: {order['review_remarks']}"
    if what in ("RECEIVED", "PARTIAL"):
        body += f" Received {order.get('total_received', 0)} of {order.get('total_units', 0)} pcs."
    return connection.execute(
        """INSERT OR IGNORE INTO user_notifications
           (user_id,idempotency_key,incident_id,product_id,kind,severity,title,body,created_at)
           VALUES (?,?,NULL,NULL,'ORDER_UPDATE',NULL,?,?,?)""",
        (user["id"], f"ORDER_UPDATE:{order['id']}:{what}:{order.get('total_received', 0)}",
         f"Order {order['order_no']} {words}", body[:1000], iso(utc_now()))).rowcount
