"""Main (warehouse) inventory and the purchase-order approval workflow.

Flow: low-stock alert -> inventory officer raises an order request ->
inventory supervisor approves -> approved quantities land in main inventory.
Every movement is written to main_inventory_txn so stock is auditable.
"""

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from alert_engine import enqueue_stock_event
from database import get_connection
from paging import PageParam, PageSizeParam, paginate_list, paginate_sql
from security import current_user, log_action, now_iso, requires, validate_date

router = APIRouter(tags=["warehouse"])


class OrderItemIn(BaseModel):
    """One order line: either an existing product, or a new one to be created.

    A line proposing a new product leaves `product_id` empty and fills the
    new_* fields. The product is created when the order is approved, not when
    it is requested, so an unapproved request never pollutes the catalogue.
    """
    product_id: int | None = None
    quantity: int = Field(gt=0, description="Always in pieces, so it can post to stock")
    unit_cost: float = Field(ge=0, default=0)
    new_product_code: str | None = None
    new_product_name: str | None = None
    new_product_category: str | None = None
    new_product_unit: str | None = "pcs"
    new_selling_price: float | None = None
    new_reorder_level: int | None = None


class OrderIn(BaseModel):
    items: list[OrderItemIn]
    supplier_id: int | None = None
    po_code: str = "ANC"
    fiscal_year: str | None = None
    supply_type: str = "OBS"
    order_placement_date: str | None = None
    expected_delivery_date: str | None = None
    remarks: str | None = None


class OrderReview(BaseModel):
    approve: bool
    review_remarks: str | None = None


class ReceiptItem(BaseModel):
    product_id: int
    received_quantity: int = Field(ge=0)
    # 7.24: the delivery's batch number and expiry date (optional).
    batch_no: str | None = Field(default=None, max_length=40)
    expiry_date: str | None = None
    # 7.24: pieces that arrived damaged (not put into stock), so far.
    damaged_quantity: int = Field(default=0, ge=0)


class OrderReceipt(BaseModel):
    items: list[ReceiptItem]
    received_date: str
    received_location: str
    remarks: str | None = None
    invoice_no: str | None = Field(default=None, max_length=60)


class OrderEdit(BaseModel):
    supply_type: str | None = None
    order_placement_date: str | None = None
    expected_delivery_date: str | None = None
    received_location: str | None = None
    remarks: str | None = None
    items: list[OrderItemIn] | None = None
    edit_remarks: str


class StockAdjust(BaseModel):
    product_id: int
    quantity: int
    reason: str = "ADJUSTMENT"
    remarks: str | None = None


class StockSet(BaseModel):
    """7.22: edit the stock on hand to the counted figure (and the reorder level)."""
    product_id: int
    quantity: int = Field(ge=0, le=10_000_000)
    reorder_level: int | None = Field(default=None, ge=0, le=10_000_000)
    remarks: str = Field(max_length=500)


class StockReceipt(BaseModel):
    """Add stock straight into the warehouse without a purchase order."""
    product_id: int
    quantity: int = Field(gt=0)
    remarks: str
    batch_no: str | None = Field(default=None, max_length=40)
    expiry_date: str | None = None


def _batch(batch_no, expiry_date):
    """7.24: the batch of a delivery, or None. The expiry date must be a real date."""
    expiry = validate_date(expiry_date, "expiry date") if expiry_date else None
    if not (batch_no or "").strip() and not expiry:
        return None
    return {"batch_no": (batch_no or "").strip() or None, "expiry_date": expiry}


# --------------------------------------------------------------------------- #
# Stock ledger helper
# --------------------------------------------------------------------------- #
def move_stock(connection, product_id: int, change: int, reason: str, reference: str,
               employee_id: str, stock_date: str | None = None, flight_id: int | None = None,
               batch: dict | None = None):
    """Apply a signed change to warehouse stock and record it. Never goes negative.

    `stock_date` is the date the movement belongs to in the books; it defaults to
    today but a trolley load carries the flight date instead, so the daily
    register lines up with the flight rather than with data entry.
    """
    connection.execute(
        "INSERT OR IGNORE INTO main_inventory(product_id,quantity,updated_at) VALUES (?,0,?)",
        (product_id, now_iso()),
    )
    row = connection.execute(
        "SELECT quantity FROM main_inventory WHERE product_id=?", (product_id,)
    ).fetchone()
    balance = int(row["quantity"]) + change
    if balance < 0:
        product = connection.execute(
            "SELECT product_name FROM products WHERE id=?", (product_id,)
        ).fetchone()
        name = product["product_name"] if product else f"product {product_id}"
        raise HTTPException(
            status_code=400,
            detail=f"Main inventory has only {row['quantity']} unit(s) of {name}.",
        )
    # 7.24: batches and expiry dates follow the movement (first expiry, first out).
    import batches
    batches.on_move(connection, product_id, change, reason, int(row["quantity"]), flight_id=flight_id,
                    batch=batch, who=employee_id, reference=reference)
    connection.execute(
        "UPDATE main_inventory SET quantity=?, updated_at=? WHERE product_id=?",
        (balance, now_iso(), product_id),
    )
    connection.execute(
        """INSERT INTO main_inventory_txn
           (product_id,change_qty,balance_after,reason,reference,stock_date,created_by,created_at,flight_id)
           VALUES (?,?,?,?,?,?,?,?,?)""",
        (product_id, change, balance, reason, reference,
         stock_date or now_iso()[:10], employee_id, now_iso(), flight_id),
    )
    # Same transaction as the movement: if it rolls back, so does the event.
    enqueue_stock_event(connection, product_id, reason, reference)
    return balance


# --------------------------------------------------------------------------- #
# Main inventory
# --------------------------------------------------------------------------- #
@router.get("/main-inventory")
def main_inventory(user: dict = Depends(requires("warehouse"))):
    connection = get_connection()
    try:
        rows = connection.execute(
            """SELECT p.id AS product_id, p.product_code, p.product_name, p.category, p.unit,
                      p.selling_price, p.cost, p.reorder_level, p.active,
                      COALESCE(m.quantity,0) AS quantity, m.updated_at,
                      COALESCE((SELECT SUM(i.loaded_quantity - i.sold_quantity
                                           - i.returned_quantity - i.wasted_quantity)
                                FROM inventory i JOIN flights f ON f.id = i.flight_id
                                WHERE i.product_id = p.id AND f.status='OPEN'),0) AS on_aircraft
               FROM products p
               LEFT JOIN main_inventory m ON m.product_id = p.id
               WHERE p.active=1
               ORDER BY p.category, p.product_name"""
        ).fetchall()
        import batches as batch_book
        by_product = batch_book.summary(connection)
        items = []
        for row in rows:
            item = dict(row)
            item["low_stock"] = item["quantity"] <= item["reorder_level"]
            item["stock_value"] = round(item["quantity"] * float(item["cost"] or 0), 2)
            # 7.24: batches in the order to use them (first expiry, first out).
            open_batches = by_product.get(item["product_id"], [])
            item["batches"] = [{k: b[k] for k in ("id", "batch_no", "expiry_date", "remaining_qty", "days_left", "status")}
                               for b in open_batches]
            dated = [b for b in open_batches if b["expiry_date"]]
            item["next_expiry"] = dated[0]["expiry_date"] if dated else None
            item["expiring_qty"] = sum(b["remaining_qty"] for b in open_batches if b["status"] != "OK")
            item["untracked_qty"] = max(0, item["quantity"] - sum(b["remaining_qty"] for b in open_batches))
            items.append(item)
        return items
    finally:
        connection.close()


@router.get("/warehouse/dashboard")
def warehouse_dashboard(user: dict = Depends(requires("warehouse"))):
    items = main_inventory(user)
    low = [i for i in items if i["low_stock"]]
    out = [i for i in items if i["quantity"] == 0]
    connection = get_connection()
    try:
        pending_orders = connection.execute(
            "SELECT COUNT(*) c FROM purchase_orders WHERE status='PENDING'"
        ).fetchone()["c"]
        pending_recon = connection.execute(
            "SELECT COUNT(*) c FROM reconciliations WHERE status='PENDING'"
        ).fetchone()["c"]
        movements = [dict(r) for r in connection.execute(
            """SELECT t.*, p.product_name, p.product_code
               FROM main_inventory_txn t JOIN products p ON p.id = t.product_id
               ORDER BY t.id DESC LIMIT 25"""
        ).fetchall()]
        import batches as batch_book
        expiring = [{k: b[k] for k in ("id", "product_id", "product_name", "product_code", "batch_no", "expiry_date",
                                         "remaining_qty", "days_left", "status")}
                    for b in batch_book.expiring(connection)]
    finally:
        connection.close()

    return {
        "total_products": len(items),
        "total_units": sum(i["quantity"] for i in items),
        "stock_value": round(sum(i["stock_value"] for i in items), 2),
        "units_on_aircraft": sum(i["on_aircraft"] for i in items),
        "low_stock_count": len(low),
        "out_of_stock_count": len(out),
        "pending_orders": pending_orders,
        "pending_reconciliations": pending_recon,
        "alerts": sorted(low, key=lambda i: i["quantity"]),
        "items": items,
        "recent_movements": movements,
        # 7.24: batches expired or expiring within 30 days, soonest first.
        "expiring": expiring,
    }


@router.post("/main-inventory/adjust")
def adjust_stock(data: StockAdjust, user: dict = Depends(requires("warehouse_approve"))):
    """Manual correction. Management and inventory supervisors only."""
    if data.quantity == 0:
        raise HTTPException(status_code=400, detail="Adjustment quantity cannot be zero.")
    if not (data.remarks or "").strip():
        raise HTTPException(status_code=400, detail="Remarks are required for a stock adjustment.")
    connection = get_connection()
    try:
        balance = move_stock(connection, data.product_id, data.quantity, "ADJUSTMENT",
                             data.remarks.strip(), user["employee_id"])
        connection.commit()
    finally:
        connection.close()
    log_action(user, "MAIN INVENTORY", "ADJUST_STOCK",
               f"Adjusted stock by {data.quantity:+d}. Remarks: {data.remarks}",
               "product", data.product_id, metadata={"balance_after": balance})
    return {"status": "success", "balance": balance}


@router.put("/main-inventory/stock")
def set_stock(data: StockSet, user: dict = Depends(requires("warehouse_approve"))):
    """7.22: Inventory and the administrator set the warehouse stock of a product
    to what is actually there. Remarks are required; the difference goes into
    the movement ledger as a STOCK_EDIT and the audit log keeps before/after."""
    remarks = " ".join((data.remarks or "").split())
    if not remarks:
        raise HTTPException(status_code=400, detail="Remarks are required to edit the stock.")
    connection = get_connection()
    try:
        product = connection.execute("SELECT * FROM products WHERE id=?", (data.product_id,)).fetchone()
        if not product:
            raise HTTPException(status_code=404, detail="Product not found.")
        row = connection.execute("SELECT quantity FROM main_inventory WHERE product_id=?", (data.product_id,)).fetchone()
        before = int(row["quantity"]) if row else 0
        old_reorder = product["reorder_level"]
        change = data.quantity - before
        balance = before
        if change:
            balance = move_stock(connection, data.product_id, change, "STOCK_EDIT", remarks, user["employee_id"])
        reorder_changed = data.reorder_level is not None and data.reorder_level != old_reorder
        if reorder_changed:
            connection.execute("UPDATE products SET reorder_level=? WHERE id=?", (data.reorder_level, data.product_id))
        if not change and not reorder_changed:
            raise HTTPException(status_code=400, detail="Nothing changed: the quantity and reorder level are the same as before.")
        connection.commit()
    finally:
        connection.close()
    parts = []
    if change:
        parts.append(f"stock {before} \u2192 {balance} ({change:+d})")
    if reorder_changed:
        parts.append(f"reorder level {old_reorder} \u2192 {data.reorder_level}")
    log_action(user, "MAIN INVENTORY", "EDIT_STOCK",
               f"{product['product_name']}: {', '.join(parts)}. Remarks: {remarks}",
               "product", data.product_id,
               metadata={"before": before, "after": balance, "reorder_before": old_reorder,
                         "reorder_after": data.reorder_level if reorder_changed else old_reorder, "remarks": remarks})
    return {"status": "success", "balance": balance, "change": change, "reorder_level": data.reorder_level if reorder_changed else old_reorder}


# --------------------------------------------------------------------------- #
# Direct stock receipt
# --------------------------------------------------------------------------- #
@router.post("/main-inventory/receive")
def receive_stock(data: StockReceipt, user: dict = Depends(requires("stock_add"))):
    """Add quantity straight into the warehouse, outside the PO flow."""
    if not data.remarks.strip():
        raise HTTPException(status_code=400, detail="Remarks are required when adding stock.")
    connection = get_connection()
    try:
        product = connection.execute(
            "SELECT product_name FROM products WHERE id=? AND active=1", (data.product_id,)
        ).fetchone()
        if not product:
            raise HTTPException(status_code=404, detail="Product not found or inactive.")
        balance = move_stock(connection, data.product_id, data.quantity, "DIRECT_RECEIPT",
                             data.remarks.strip(), user["employee_id"], batch=_batch(data.batch_no, data.expiry_date))
        connection.commit()
    finally:
        connection.close()
    log_action(user, "MAIN INVENTORY", "RECEIVE_STOCK",
               f"Added {data.quantity} pcs of {product['product_name']}. Remarks: {data.remarks}",
               "product", data.product_id, metadata={"balance_after": balance})
    return {"status": "success", "balance": balance}


# --------------------------------------------------------------------------- #
# PO register
# --------------------------------------------------------------------------- #
SUPPLY_TYPES = {"OBS", "Inflight"}


def _order(connection, order_id):
    row = connection.execute("SELECT * FROM purchase_orders WHERE id=?", (order_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Order not found.")
    order = dict(row)
    # 7.24: the supplier, if one was named.
    sup = connection.execute("SELECT id, name, email, contact_person, phone FROM suppliers WHERE id=?",
                             (order.get("supplier_id"),)).fetchone() if order.get("supplier_id") else None
    order["supplier"] = dict(sup) if sup else None
    order["supplier_name"] = sup["name"] if sup else None
    order["items"] = []
    for row in connection.execute(
        """SELECT oi.*, p.product_code, p.product_name, p.unit
           FROM purchase_order_items oi
           LEFT JOIN products p ON p.id = oi.product_id
           WHERE oi.order_id=? ORDER BY oi.id""",
        (order_id,),
    ).fetchall():
        item = dict(row)
        item["is_new_product"] = item["product_id"] is None
        # A proposal has no catalogue entry yet, so show what was requested.
        item["product_name"] = item["product_name"] or item["new_product_name"] or "(new product)"
        item["product_code"] = item["product_code"] or item["new_product_code"] or "NEW"
        item["unit"] = item["unit"] or item["new_product_unit"] or "pcs"
        order["items"].append(item)
    order["total_cost"] = round(sum(i["quantity"] * float(i["unit_cost"]) for i in order["items"]), 2)
    order["total_units"] = sum(i["quantity"] for i in order["items"])
    order["total_received"] = sum(i["received_quantity"] for i in order["items"])
    order["total_damaged"] = sum(int(i.get("damaged_quantity") or 0) for i in order["items"])
    order["outstanding"] = order["total_units"] - order["total_received"]
    # Short = not delivered at all (damaged pieces did arrive).
    order["total_short"] = max(0, order["outstanding"] - order["total_damaged"]) if order["status"] in ("RECEIVED", "PARTIAL") else 0
    # Columns matching the PO register sheet, collapsed to one line each.
    order["purchase_items"] = " / ".join(
        f"{i['product_name']}{' (new)' if i['is_new_product'] else ''}" for i in order["items"])
    order["has_new_products"] = any(i["is_new_product"] for i in order["items"])
    order["qty_text"] = " / ".join(f"{i['quantity']} pcs" for i in order["items"])
    order["received_qty_text"] = " / ".join(
        f"{i['received_quantity']} pcs" for i in order["items"])
    return order


def _fiscal_year(when: str) -> str:
    """Nepali fiscal year label, e.g. 2026-07-17 -> 8384."""
    year, month = int(when[:4]), int(when[5:7])
    bs = year + 57 if month >= 7 else year + 56
    return f"{str(bs)[-2:]}{str(bs + 1)[-2:]}"


@router.get("/orders")
def list_orders(status: str | None = None, supply_type: str | None = None,
                date_from: str | None = None, date_to: str | None = None,
                delivery_from: str | None = None, delivery_to: str | None = None,
                received_from: str | None = None, received_to: str | None = None,
                page: int | None = PageParam, page_size: int = PageSizeParam,
                user: dict = Depends(requires("warehouse"))):
    connection = get_connection()
    try:
        conditions, params = [], []
        if status:
            conditions.append("status=?")
            params.append(status.strip().upper())
        if supply_type:
            conditions.append("supply_type=?")
            params.append(supply_type.strip())
        if date_from:
            conditions.append("order_placement_date >= ?")
            params.append(validate_date(date_from, "from date"))
        if date_to:
            conditions.append("order_placement_date <= ?")
            params.append(validate_date(date_to, "to date"))
        if delivery_from:
            conditions.append("COALESCE(delivery_date, expected_delivery_date) >= ?")
            params.append(validate_date(delivery_from, "delivery from date"))
        if delivery_to:
            conditions.append("COALESCE(delivery_date, expected_delivery_date) <= ?")
            params.append(validate_date(delivery_to, "delivery to date"))
        if received_from:
            conditions.append("received_date >= ?")
            params.append(validate_date(received_from, "received from date"))
        if received_to:
            conditions.append("received_date <= ?")
            params.append(validate_date(received_to, "received to date"))
        where = ("WHERE " + " AND ".join(conditions)) if conditions else ""
        if page:
            return paginate_sql(connection, f"SELECT id FROM purchase_orders {where} ORDER BY id DESC",
                                params, page, page_size, mapper=lambda r: _order(connection, r["id"]))
        rows = connection.execute(
            f"SELECT id FROM purchase_orders {where} ORDER BY id DESC LIMIT 500", params
        ).fetchall()
        return [_order(connection, r["id"]) for r in rows]
    finally:
        connection.close()


ORDER_NOTIFY_ROLES = ("inventory", "inventory_supervisor")


def _notify_order_request(connection, order, requester):
    """7.24: a new order request goes to every inventory user's bell
    (the one who raised it excepted). Returns how many were notified."""
    from comms_core import iso, utc_now
    lines = []
    for item in order.get("items") or []:
        name = item.get("product_name") or item.get("new_product_name") or "Product"
        lines.append(f"{name} {item.get('quantity')} pcs" + (" (new product)" if item.get("is_new_product") else ""))
    body = (f"{requester['name']} requested {order.get('total_units', 0)} pcs ({order.get('supply_type')}): "
            + "; ".join(lines[:8]) + (f"; and {len(lines) - 8} more" if len(lines) > 8 else "")
            + (f". Remarks: {order['remarks']}" if order.get("remarks") else "")
            + ". Open Main Inventory > Approvals to review it.")[:1000]
    title = f"New order request {order['order_no']}"
    marks = ",".join("?" * len(ORDER_NOTIFY_ROLES))
    users = connection.execute(
        f"SELECT id FROM users WHERE active=1 AND role IN ({marks}) AND employee_id<>?",
        (*ORDER_NOTIFY_ROLES, requester["employee_id"])).fetchall()
    now = iso(utc_now())
    count = 0
    for u in users:
        count += connection.execute(
            """INSERT OR IGNORE INTO user_notifications
               (user_id,idempotency_key,incident_id,product_id,kind,severity,title,body,created_at)
               VALUES (?,?,NULL,NULL,'ORDER_REQUEST',NULL,?,?,?)""",
            (u["id"], f"ORDER_REQUEST:{order['id']}:{u['id']}", title, body, now)).rowcount
    return count


@router.post("/orders")
def create_order(data: OrderIn, user: dict = Depends(requires("warehouse"))):
    if not data.items:
        raise HTTPException(status_code=400, detail="Add at least one product to the order.")
    existing_ids = [i.product_id for i in data.items if i.product_id]
    if len(set(existing_ids)) != len(existing_ids):
        raise HTTPException(status_code=400, detail="The same product cannot be listed twice.")
    if data.supply_type not in SUPPLY_TYPES:
        raise HTTPException(status_code=400, detail="Supply type must be OBS or Inflight.")

    placement = validate_date(data.order_placement_date or now_iso(), "order placement date")
    expected = (validate_date(data.expected_delivery_date, "expected delivery date")
                if data.expected_delivery_date else None)
    if expected and expected < placement:
        raise HTTPException(status_code=400, detail="Delivery date cannot precede the placement date.")

    code = data.po_code.strip().upper() or "ANC"
    fiscal = (data.fiscal_year or _fiscal_year(placement)).strip()

    connection = get_connection()
    try:
        sequence = connection.execute(
            "SELECT COUNT(*) c FROM purchase_orders WHERE po_code=? AND fiscal_year=?",
            (code, fiscal),
        ).fetchone()["c"] + 1
        po_number = f"{sequence:03d}"
        order_no = f"{code}/{po_number}"

        cur = connection.execute(
            """INSERT INTO purchase_orders
                   (order_no,po_code,po_number,fiscal_year,supply_type,order_placement_date,
                    expected_delivery_date,requested_by,requested_at,status,remarks,supplier_id)
               VALUES (?,?,?,?,?,?,?,?,?, 'PENDING', ?, ?)""",
            (order_no, code, po_number, fiscal, data.supply_type, placement, expected,
             user["employee_id"], now_iso(), (data.remarks or "").strip() or None, data.supplier_id),
        )
        order_id = cur.lastrowid
        if data.supplier_id and not connection.execute(
                "SELECT 1 FROM suppliers WHERE id=? AND active=1", (data.supplier_id,)).fetchone():
            raise HTTPException(status_code=400, detail="Unknown supplier.")
        for item in data.items:
            if item.product_id:
                product = connection.execute(
                    "SELECT cost FROM products WHERE id=? AND active=1", (item.product_id,)
                ).fetchone()
                if not product:
                    raise HTTPException(status_code=400, detail="A selected product is not active.")
                connection.execute(
                    """INSERT INTO purchase_order_items(order_id,product_id,quantity,unit_cost)
                       VALUES (?,?,?,?)""",
                    (order_id, item.product_id, item.quantity,
                     item.unit_cost or float(product["cost"] or 0)),
                )
                continue

            name = (item.new_product_name or "").strip()
            pcode = (item.new_product_code or "").strip().upper()
            if not name or not pcode:
                raise HTTPException(
                    status_code=400,
                    detail="A new product needs both a code and a name.",
                )
            if connection.execute(
                "SELECT 1 FROM products WHERE product_code=?", (pcode,)
            ).fetchone():
                raise HTTPException(
                    status_code=400,
                    detail=f"Product code {pcode} already exists. Add it as an existing product.",
                )
            connection.execute(
                """INSERT INTO purchase_order_items
                       (order_id,product_id,quantity,unit_cost,new_product_code,new_product_name,
                        new_product_category,new_product_unit,new_selling_price,new_reorder_level)
                   VALUES (?,NULL,?,?,?,?,?,?,?,?)""",
                (order_id, item.quantity, item.unit_cost, pcode, name,
                 (item.new_product_category or "General").strip(),
                 (item.new_product_unit or "pcs").strip(),
                 item.new_selling_price or 0, item.new_reorder_level or 20),
            )
        connection.commit()
        result = _order(connection, order_id)
        notified = _notify_order_request(connection, result, user)
        connection.commit()
        result["notified"] = notified
    finally:
        connection.close()

    log_action(user, "ORDER", "REQUEST_ORDER",
               f"Raised {order_no} ({data.supply_type}) for {result['total_units']} pcs.",
               "purchase_order", order_id, metadata={"items": [i.model_dump() for i in data.items]})
    return result


@router.put("/orders/{order_id}/review")
def review_order(order_id: int, data: OrderReview, user: dict = Depends(requires("warehouse_approve"))):
    """Approve the order. Stock is added when it is received, not when approved."""
    connection = get_connection()
    try:
        order = _order(connection, order_id)
        if order["status"] != "PENDING":
            raise HTTPException(status_code=400, detail=f"This order is already {order['status'].lower()}.")
        # An approver may approve their own request (7.5); the audit log records who did both.
        if not data.approve and not (data.review_remarks or "").strip():
            raise HTTPException(status_code=400, detail="Remarks are required when rejecting an order.")

        status = "APPROVED" if data.approve else "REJECTED"
        created = []
        if data.approve:
            # Proposed products become real catalogue entries only now.
            for item in order["items"]:
                if not item["is_new_product"]:
                    continue
                cur = connection.execute(
                    """INSERT INTO products
                           (product_code,product_name,category,unit,selling_price,cost,
                            reorder_level,active)
                       VALUES (?,?,?,?,?,?,?,1)""",
                    (item["new_product_code"], item["new_product_name"],
                     item["new_product_category"] or "General",
                     item["new_product_unit"] or "pcs",
                     float(item["new_selling_price"] or 0), float(item["unit_cost"] or 0),
                     int(item["new_reorder_level"] or 20)),
                )
                product_id = cur.lastrowid
                connection.execute(
                    "INSERT OR IGNORE INTO main_inventory(product_id,quantity,updated_at) "
                    "VALUES (?,0,?)",
                    (product_id, now_iso()),
                )
                connection.execute(
                    "UPDATE purchase_order_items SET product_id=? WHERE id=?",
                    (product_id, item["id"]),
                )
                created.append(item["new_product_name"])

        connection.execute(
            "UPDATE purchase_orders SET status=?, reviewed_by=?, reviewed_at=?, review_remarks=? WHERE id=?",
            (status, user["employee_id"], now_iso(), (data.review_remarks or "").strip() or None, order_id),
        )
        result = _order(connection, order_id)
        # 7.24: the agreed prices go into the price history; the supplier gets the PO
        # by e-mail; the person who raised the order is told.
        import suppliers
        emailed = None
        if data.approve:
            for item in result["items"]:
                if item["product_id"]:
                    suppliers.record_price(connection, result.get("supplier_id"), item["product_id"], item["unit_cost"],
                                           "PO", result["order_no"], user["employee_id"])
            emailed = suppliers.email_po(connection, result, result.get("supplier"), user["employee_id"])
        suppliers.notify_requester(connection, result, status, user)
        connection.commit()
        result = _order(connection, order_id)
        result["email_job"] = emailed
    finally:
        connection.close()

    log_action(user, "ORDER", f"{status}_ORDER",
               f"{status.title()} order {order['order_no']}."
               + (f" Created product(s): {', '.join(created)}." if created else "")
               + (f" Remarks: {data.review_remarks}" if data.review_remarks else ""),
               "purchase_order", order_id)
    return result


@router.put("/orders/{order_id}/receive")
def receive_order(order_id: int, data: OrderReceipt,
                  user: dict = Depends(requires("warehouse_approve"))):
    """Record what actually arrived. Received pieces post to main inventory."""
    received_date = validate_date(data.received_date, "received date")
    location = data.received_location.strip()
    if not location:
        raise HTTPException(status_code=400, detail="Received location is required.")

    connection = get_connection()
    try:
        order = _order(connection, order_id)
        if any(i["is_new_product"] for i in order["items"]):
            raise HTTPException(
                status_code=400,
                detail="This order still has unapproved new products. Approve it first.",
            )
        if order["status"] not in {"APPROVED", "PARTIAL"}:
            raise HTTPException(
                status_code=400,
                detail="Only an approved order can be received.",
            )
        by_product = {i["product_id"]: i for i in order["items"]}
        moved = []
        for entry in data.items:
            item = by_product.get(entry.product_id)
            if not item:
                raise HTTPException(status_code=400, detail="A product is not on this order.")
            delta = entry.received_quantity - item["received_quantity"]
            damaged = int(entry.damaged_quantity or 0)
            if entry.received_quantity + damaged > item["quantity"]:
                raise HTTPException(
                    status_code=400,
                    detail=f"{item['product_name']}: received {entry.received_quantity} pcs"
                           + (f" + {damaged} damaged" if damaged else "")
                           + f" exceeds the ordered {item['quantity']} pcs.",
                )
            if damaged != int(item.get("damaged_quantity") or 0):
                connection.execute("UPDATE purchase_order_items SET damaged_quantity=? WHERE order_id=? AND product_id=?",
                                   (damaged, order_id, entry.product_id))
                moved.append(f"{item['product_name']} damaged {damaged}")
            if delta == 0:
                continue
            move_stock(connection, entry.product_id, delta, "ORDER_RECEIPT",
                       f"{order['order_no']} @ {location}", user["employee_id"],
                       batch=_batch(entry.batch_no, entry.expiry_date) if delta > 0 else None)
            connection.execute(
                "UPDATE purchase_order_items SET received_quantity=? WHERE order_id=? AND product_id=?",
                (entry.received_quantity, order_id, entry.product_id),
            )
            moved.append(f"{item['product_name']} {delta:+d}")

        totals = connection.execute(
            # 7.24: everything arrived (damaged pieces included) = received; damage is claimed separately.
            "SELECT SUM(quantity) q, SUM(received_quantity + COALESCE(damaged_quantity,0)) r FROM purchase_order_items WHERE order_id=?",
            (order_id,),
        ).fetchone()
        status = "RECEIVED" if int(totals["r"] or 0) >= int(totals["q"] or 0) else "PARTIAL"
        connection.execute(
            """UPDATE purchase_orders SET status=?, received_date=?, received_location=?,
                   delivery_date=?, remarks=COALESCE(?, remarks), invoice_no=COALESCE(?, invoice_no) WHERE id=?""",
            # The actual delivery date is the date the goods were received.
            (status, received_date, location, received_date,
             (data.remarks or "").strip() or None, (data.invoice_no or "").strip() or None, order_id),
        )
        import suppliers
        suppliers.notify_requester(connection, _order(connection, order_id), status, user)
        connection.commit()
        result = _order(connection, order_id)
    finally:
        connection.close()

    log_action(user, "ORDER", "RECEIVE_ORDER",
               f"{order['order_no']} received at {location} on {received_date}: "
               f"{', '.join(moved) or 'no change'}. Status {status}.",
               "purchase_order", order_id)
    return result


@router.put("/orders/{order_id}")
def edit_order(order_id: int, data: OrderEdit, user: dict = Depends(requires("warehouse_approve"))):
    """Correct a PO register row. Inventory Supervisor only, remarks mandatory."""
    if not data.edit_remarks.strip():
        raise HTTPException(status_code=400, detail="Remarks are mandatory when editing a PO.")

    connection = get_connection()
    try:
        order = _order(connection, order_id)
        if data.supply_type and data.supply_type not in SUPPLY_TYPES:
            raise HTTPException(status_code=400, detail="Supply type must be OBS or Inflight.")

        connection.execute(
            """UPDATE purchase_orders SET
                   supply_type=COALESCE(?,supply_type),
                   order_placement_date=COALESCE(?,order_placement_date),
                   expected_delivery_date=COALESCE(?,expected_delivery_date),
                   received_location=COALESCE(?,received_location),
                   remarks=COALESCE(?,remarks),
                   edited_by=?, edited_at=?, edit_remarks=?
               WHERE id=?""",
            (data.supply_type,
             validate_date(data.order_placement_date, "placement date") if data.order_placement_date else None,
             validate_date(data.expected_delivery_date, "delivery date")
             if data.expected_delivery_date else None,
             (data.received_location or "").strip() or None,
             (data.remarks or "").strip() or None,
             user["employee_id"], now_iso(), data.edit_remarks.strip(), order_id),
        )

        if data.items is not None:
            for entry in data.items:
                existing = next((i for i in order["items"] if i["product_id"] == entry.product_id), None)
                if existing and entry.quantity < existing["received_quantity"]:
                    raise HTTPException(
                        status_code=400,
                        detail=f"{existing['product_name']}: {existing['received_quantity']} pcs are "
                               f"already received, so the order cannot drop below that.",
                    )
                if existing:
                    connection.execute(
                        "UPDATE purchase_order_items SET quantity=?, unit_cost=? WHERE id=?",
                        (entry.quantity, entry.unit_cost or existing["unit_cost"], existing["id"]),
                    )
                else:
                    connection.execute(
                        "INSERT INTO purchase_order_items(order_id,product_id,quantity,unit_cost) "
                        "VALUES (?,?,?,?)",
                        (order_id, entry.product_id, entry.quantity, entry.unit_cost),
                    )
        connection.commit()
        result = _order(connection, order_id)
    finally:
        connection.close()

    log_action(user, "ORDER", "EDIT_ORDER",
               f"Edited {order['order_no']}. Remarks: {data.edit_remarks.strip()}",
               "purchase_order", order_id, status="EDITED")
    return result


@router.get("/main-inventory/movements")
def movements(product_id: int | None = None, limit: int = 200,
              reason: str | None = None,
              page: int | None = PageParam, page_size: int = PageSizeParam,
              user: dict = Depends(requires("warehouse"))):
    connection = get_connection()
    try:
        # 7.15: a post-flight return links back to its stock return, so the
        # ledger can open it and show which iPad returned what.
        sql = """SELECT t.*, p.product_code, p.product_name,
                        rc.id AS reconciliation_id, rc.status AS reconciliation_status,
                        (SELECT COUNT(*) FROM reconciliation_items ri WHERE ri.reconciliation_id=rc.id AND ri.variance<>0) AS variance_lines,
                        (SELECT ri.variance FROM reconciliation_items ri WHERE ri.reconciliation_id=rc.id AND ri.product_id=t.product_id) AS line_variance
                 FROM main_inventory_txn t JOIN products p ON p.id = t.product_id
                 LEFT JOIN reconciliations rc ON t.reason IN ('OBS_RETURN','OBS_RETURN_ADJ')
                      AND rc.flight_id = COALESCE(t.flight_id, (SELECT f.id FROM flights f
                                          WHERE t.reference LIKE 'Trip ' || f.flight_number || ' ' || f.flight_date || '%'
                                            AND f.direction <> 'RETURN' ORDER BY f.id LIMIT 1))"""
        params, conditions = [], []
        if product_id:
            conditions.append("t.product_id=?")
            params.append(product_id)
        if reason:
            conditions.append("t.reason=?")
            params.append(reason.strip().upper())
        if conditions:
            sql += " WHERE " + " AND ".join(conditions)
        if page:
            return paginate_sql(connection, sql + " ORDER BY t.id DESC", params, page, page_size)
        sql += " ORDER BY t.id DESC LIMIT ?"
        params.append(min(limit, 500))
        return [dict(r) for r in connection.execute(sql, params).fetchall()]
    finally:
        connection.close()


# --------------------------------------------------------------------------- #
# 7.24: suppliers, reorder suggestions, price history, PO PDF and e-mail
# --------------------------------------------------------------------------- #
class SupplierIn(BaseModel):
    name: str = Field(min_length=2, max_length=120)
    contact_person: str | None = Field(default=None, max_length=120)
    phone: str | None = Field(default=None, max_length=40)
    email: str | None = Field(default=None, max_length=200)
    address: str | None = Field(default=None, max_length=300)
    notes: str | None = Field(default=None, max_length=500)
    active: bool = True


class SupplierProductIn(BaseModel):
    product_id: int
    price: float | None = Field(default=None, ge=0, le=10_000_000)
    lead_time_days: int | None = Field(default=None, ge=0, le=365)
    preferred: bool = False


class SupplierProductsIn(BaseModel):
    products: list[SupplierProductIn] = Field(max_length=2000)


def _clean_supplier(data: SupplierIn):
    import re
    email = (data.email or "").strip() or None
    if email and not re.fullmatch(r"[^@\s]+@[^@\s]+\.[^@\s]+", email):
        raise HTTPException(status_code=400, detail="That e-mail address does not look right.")
    return {"name": data.name.strip(), "contact_person": (data.contact_person or "").strip() or None,
            "phone": (data.phone or "").strip() or None, "email": email,
            "address": (data.address or "").strip() or None, "notes": (data.notes or "").strip() or None,
            "active": 1 if data.active else 0}


@router.get("/suppliers")
def list_suppliers(include_inactive: bool = False, user: dict = Depends(requires("warehouse"))):
    import suppliers
    connection = get_connection()
    try:
        return suppliers.suppliers(connection, include_inactive)
    finally:
        connection.close()


@router.post("/suppliers")
def create_supplier(data: SupplierIn, user: dict = Depends(requires("warehouse_approve"))):
    import sqlite3
    import suppliers
    row = _clean_supplier(data)
    connection = get_connection()
    try:
        suppliers.initialize(connection)
        try:
            sid = connection.execute(
                """INSERT INTO suppliers(name,contact_person,phone,email,address,notes,active,created_by,created_at)
                   VALUES (?,?,?,?,?,?,?,?,?)""",
                (*row.values(), user["employee_id"], now_iso())).lastrowid
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=400, detail="A supplier with that name already exists.")
        connection.commit()
        result = next(s for s in suppliers.suppliers(connection, True) if s["id"] == sid)
    finally:
        connection.close()
    log_action(user, "SUPPLIERS", "CREATE_SUPPLIER", f"Supplier {row['name']} added.", "supplier", sid)
    return result


@router.put("/suppliers/{supplier_id}")
def update_supplier(supplier_id: int, data: SupplierIn, user: dict = Depends(requires("warehouse_approve"))):
    import sqlite3
    import suppliers
    row = _clean_supplier(data)
    connection = get_connection()
    try:
        suppliers.initialize(connection)
        if not connection.execute("SELECT 1 FROM suppliers WHERE id=?", (supplier_id,)).fetchone():
            raise HTTPException(status_code=404, detail="Supplier not found.")
        try:
            connection.execute(
                """UPDATE suppliers SET name=?, contact_person=?, phone=?, email=?, address=?, notes=?, active=?,
                   updated_by=?, updated_at=? WHERE id=?""", (*row.values(), user["employee_id"], now_iso(), supplier_id))
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=400, detail="A supplier with that name already exists.")
        connection.commit()
        result = next(s for s in suppliers.suppliers(connection, True) if s["id"] == supplier_id)
    finally:
        connection.close()
    log_action(user, "SUPPLIERS", "UPDATE_SUPPLIER", f"Supplier {row['name']} updated.", "supplier", supplier_id)
    return result


@router.put("/suppliers/{supplier_id}/products")
def set_supplier_products(supplier_id: int, data: SupplierProductsIn, user: dict = Depends(requires("warehouse_approve"))):
    """The products a supplier supplies, with price and lead time (replaces the list)."""
    import suppliers
    connection = get_connection()
    try:
        suppliers.initialize(connection)
        sup = connection.execute("SELECT * FROM suppliers WHERE id=?", (supplier_id,)).fetchone()
        if not sup:
            raise HTTPException(status_code=404, detail="Supplier not found.")
        keep = []
        for p in data.products:
            if not connection.execute("SELECT 1 FROM products WHERE id=?", (p.product_id,)).fetchone():
                raise HTTPException(status_code=400, detail="Unknown product.")
            keep.append(p.product_id)
            connection.execute(
                """INSERT INTO supplier_products(supplier_id,product_id,price,lead_time_days,preferred,updated_by,updated_at)
                   VALUES (?,?,?,?,?,?,?) ON CONFLICT(supplier_id,product_id) DO UPDATE SET price=excluded.price,
                   lead_time_days=excluded.lead_time_days, preferred=excluded.preferred,
                   updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
                (supplier_id, p.product_id, p.price, p.lead_time_days, 1 if p.preferred else 0, user["employee_id"], now_iso()))
            if p.preferred:
                # One preferred supplier per product.
                connection.execute("UPDATE supplier_products SET preferred=0 WHERE product_id=? AND supplier_id<>?",
                                   (p.product_id, supplier_id))
            suppliers.record_price(connection, supplier_id, p.product_id, p.price, "PRICE_LIST", sup["name"], user["employee_id"])
        marks = ",".join("?" * len(keep)) or "NULL"
        connection.execute(f"DELETE FROM supplier_products WHERE supplier_id=? AND product_id NOT IN ({marks})",
                           (supplier_id, *keep))
        connection.commit()
        result = next(s for s in suppliers.suppliers(connection, True) if s["id"] == supplier_id)
    finally:
        connection.close()
    log_action(user, "SUPPLIERS", "SUPPLIER_PRODUCTS", f"{sup['name']}: {len(keep)} product(s) with prices.", "supplier", supplier_id)
    return result


@router.get("/orders/reorder-suggestions")
def reorder_suggestions(user: dict = Depends(requires("warehouse"))):
    import suppliers
    connection = get_connection()
    try:
        return suppliers.reorder_suggestions(connection)
    finally:
        connection.close()


@router.get("/products/{product_id}/cost-history")
def product_cost_history(product_id: int, user: dict = Depends(requires("warehouse"))):
    import suppliers
    connection = get_connection()
    try:
        product = connection.execute("SELECT id, product_name, product_code, cost FROM products WHERE id=?", (product_id,)).fetchone()
        if not product:
            raise HTTPException(status_code=404, detail="Product not found.")
        rows = suppliers.price_history(connection, product_id)
        return {"product": dict(product), "history": rows,
                "first": rows[0]["price"] if rows else None, "latest": rows[-1]["price"] if rows else None,
                "change_pct": round((rows[-1]["price"] - rows[0]["price"]) / rows[0]["price"] * 100, 1)
                if len(rows) > 1 and rows[0]["price"] else None}
    finally:
        connection.close()


@router.get("/orders/{order_id}/pdf")
def order_pdf(order_id: int, user: dict = Depends(requires("warehouse"))):
    from fastapi.responses import Response
    import suppliers
    connection = get_connection()
    try:
        order = _order(connection, order_id)
        pdf = suppliers.po_pdf(order, order.get("supplier"))
    finally:
        connection.close()
    name = f"PO-{order['order_no'].replace('/', '-')}.pdf"
    return Response(pdf, media_type="application/pdf", headers={"Content-Disposition": f'attachment; filename="{name}"'})


@router.post("/orders/{order_id}/email")
def email_order(order_id: int, user: dict = Depends(requires("warehouse_approve"))):
    """Send (again) the approved PO to its supplier."""
    import suppliers
    connection = get_connection()
    try:
        order = _order(connection, order_id)
        if order["status"] not in ("APPROVED", "PARTIAL", "RECEIVED"):
            raise HTTPException(status_code=400, detail="Only an approved order is sent to the supplier.")
        if not order.get("supplier"):
            raise HTTPException(status_code=400, detail="This order has no supplier.")
        if not order["supplier"].get("email"):
            raise HTTPException(status_code=400, detail="The supplier has no e-mail address.")
        job = suppliers.email_po(connection, order, order["supplier"], user["employee_id"])
        if not job:
            raise HTTPException(status_code=400, detail="E-mail is not set up (SMTP Settings).")
        connection.commit()
    finally:
        connection.close()
    log_action(user, "ORDER", "EMAIL_PO", f"{order['order_no']} e-mailed to {order['supplier']['email']}.", "purchase_order", order_id)
    return {"queued": job, "to": order["supplier"]["email"]}
