"""Per-flight (OBS) inventory and post-flight reconciliation.

Loading a product onto a flight moves stock out of main inventory
automatically. When the crew declare what came back and the inventory
supervisor approves, that quantity returns to main inventory.
"""

import logging

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from pydantic import BaseModel, Field

import carts as cart_book
import seals as seal_book
import trip_flow
from database import CREW_ROLES, get_connection
from paging import PageParam, PageSizeParam, paginate_list, paginate_sql
from routers.warehouse import move_stock
from security import (
    current_user, log_action, now_iso, permissions_for, requires,
    trip_legs, trip_root,
)

router = APIRouter(tags=["obs"])
logger = logging.getLogger("obs")


class LoadLine(BaseModel):
    product_id: int
    loaded_quantity: int = Field(ge=0)


class LoadRequest(BaseModel):
    flight_id: int
    lines: list[LoadLine]
    remarks: str | None = None
    # 7.24: which cart these quantities are for (1 or 2); None = the whole trolley.
    cart: int | None = Field(default=None, ge=1, le=2)
    # 7.21: the warehouse seal number of each case, case 1 first. None = unchanged.
    seals: list[str | None] | None = Field(default=None, max_length=seal_book.MAX_CASES)


class WastageUpdate(BaseModel):
    wasted_quantity: int = Field(ge=0)
    remarks: str


class ReconLine(BaseModel):
    product_id: int
    declared_remaining: int = Field(ge=0)


class ReconSubmit(BaseModel):
    """The crew's physical count of what came off the aircraft.

    The system knows what *should* be left. What the crew type here is what is
    actually in the trolley, and the difference between the two is the variance
    the inventory user reviews.
    """

    flight_id: int
    lines: list[ReconLine] = []
    remarks: str | None = None
    # 7.21: crew closing seal numbers, {case_no: seal}; one crew member types them.
    seals: dict[str, str | None] = {}
    # 7.24: the count of one cart (1 or 2); the trip's return is the carts added up.
    cart: int | None = Field(default=None, ge=1, le=2)


class ReconAdjust(BaseModel):
    product_id: int
    declared_remaining: int = Field(ge=0)
    remarks: str


class ReconReview(BaseModel):
    approve: bool
    review_remarks: str | None = None


def _inventory_rows(connection, flight_id):
    rows = connection.execute(
        """SELECT i.*, p.product_code, p.product_name, p.category, p.unit, p.selling_price,
                  COALESCE(m.quantity,0) AS main_stock
           FROM inventory i
           JOIN products p ON p.id = i.product_id
           LEFT JOIN main_inventory m ON m.product_id = p.id
           WHERE i.flight_id=? ORDER BY p.category, p.product_name""",
        (flight_id,),
    ).fetchall()
    result = []
    # 7.24: Cart 1 and Cart 2, when the trip was loaded per cart.
    per_cart = cart_book.cart_stock(connection, flight_id, trip_legs(connection, flight_id))
    for row in rows:
        item = dict(row)
        item["remaining_quantity"] = (
            item["loaded_quantity"] - item["sold_quantity"]
            - item["returned_quantity"] - item["wasted_quantity"]
        )
        if per_cart:
            item["carts"] = {str(c): v for c, v in per_cart.get(item["product_id"], {}).items()} or \
                {str(c): {"loaded": 0, "sold": 0, "remaining": 0} for c in cart_book.CARTS}
        result.append(item)
    return result


@router.get("/inventory/{flight_id}")
def flight_inventory(flight_id: int, user: dict = Depends(current_user)):
    connection = get_connection()
    try:
        if not connection.execute("SELECT 1 FROM flights WHERE id=?", (flight_id,)).fetchone():
            raise HTTPException(status_code=404, detail="Flight not found.")
        # Both legs of a round trip read the same trolley.
        return _inventory_rows(connection, trip_root(connection, flight_id))
    finally:
        connection.close()


@router.post("/inventory/load")
def load_flight(data: LoadRequest, user: dict = Depends(requires("inventory"))):
    """Set the loaded quantity per product, moving the delta from main inventory."""
    connection = get_connection()
    try:
        root_id = trip_root(connection, data.flight_id)
        flight = connection.execute("SELECT * FROM flights WHERE id=?", (root_id,)).fetchone()
        if not flight:
            raise HTTPException(status_code=404, detail="Flight not found.")
        if flight["status"] == "CLOSED":
            raise HTTPException(status_code=400, detail="This flight is closed and cannot be reloaded.")

        changes = []
        if data.cart is None and cart_book.loaded_carts(connection, root_id):
            raise HTTPException(status_code=400, detail="This trip is loaded per cart: choose Cart 1 or Cart 2.")
        lines = data.lines
        if data.cart is not None:
            # 7.24: the quantities are this cart's; the trolley total is both carts.
            per_cart = cart_book.cart_stock(connection, root_id, trip_legs(connection, root_id))
            total_lines = []
            for line in data.lines:
                cell = per_cart.get(line.product_id, {}).get(data.cart, {"sold": 0})
                if line.loaded_quantity < cell.get("sold", 0):
                    name = connection.execute("SELECT product_name FROM products WHERE id=?", (line.product_id,)).fetchone()
                    raise HTTPException(status_code=400, detail=f"{name['product_name'] if name else 'Product'}: "
                                        f"{cell['sold']} already sold from Cart {data.cart}, so its load cannot drop below that.")
                other = sum(int(v.get("loaded", 0)) for c, v in per_cart.get(line.product_id, {}).items() if c != data.cart)
                connection.execute(
                    """INSERT INTO cart_loads(flight_id,cart,product_id,loaded_quantity,updated_by,updated_at) VALUES (?,?,?,?,?,?)
                       ON CONFLICT(flight_id,cart,product_id) DO UPDATE SET loaded_quantity=excluded.loaded_quantity,
                       updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
                    (root_id, data.cart, line.product_id, line.loaded_quantity, user["employee_id"], now_iso()))
                total_lines.append(LoadLine(product_id=line.product_id, loaded_quantity=other + line.loaded_quantity))
            lines = total_lines
        for line in lines:
            product = connection.execute(
                "SELECT * FROM products WHERE id=? AND active=1", (line.product_id,)
            ).fetchone()
            if not product:
                raise HTTPException(status_code=400, detail="A selected product is not active.")

            existing = connection.execute(
                "SELECT * FROM inventory WHERE flight_id=? AND product_id=?",
                (root_id, line.product_id),
            ).fetchone()
            current_loaded = int(existing["loaded_quantity"]) if existing else 0
            consumed = 0
            if existing:
                consumed = (existing["sold_quantity"] + existing["returned_quantity"]
                            + existing["wasted_quantity"])
            if line.loaded_quantity < consumed:
                raise HTTPException(
                    status_code=400,
                    detail=f"{product['product_name']}: {consumed} unit(s) are already accounted for, "
                           f"so the load cannot drop below that.",
                )

            delta = line.loaded_quantity - current_loaded
            if delta:
                # Positive delta leaves the warehouse; negative returns to it.
                move_stock(connection, line.product_id, -delta, "OBS_LOAD",
                           f"Flight {flight['flight_number']} {flight['flight_date']} {flight['origin']}-{flight['destination']}",
                           user["employee_id"], stock_date=flight["flight_date"], flight_id=flight["id"])
                changes.append((product["product_name"], delta))

            if existing:
                connection.execute(
                    "UPDATE inventory SET loaded_quantity=?, entered_by=?, entered_at=? WHERE id=?",
                    (line.loaded_quantity, user["employee_id"], now_iso(), existing["id"]),
                )
            else:
                connection.execute(
                    """INSERT INTO inventory(flight_id,product_id,loaded_quantity,entered_by,entered_at)
                       VALUES (?,?,?,?,?)""",
                    (root_id, line.product_id, line.loaded_quantity,
                     user["employee_id"], now_iso()),
                )
        seals_changed = data.seals is not None and seal_book.save_warehouse(
            connection, root_id, data.seals, user["employee_id"], keep_none=True)
        connection.commit()
        result = _inventory_rows(connection, root_id)
        seal_text = ", ".join(f"{r['place']} {r['warehouse_seal']}"
                              for r in seal_book.seals_for(connection, root_id) if r["warehouse_seal"])
    finally:
        connection.close()

    if seals_changed:
        log_action(user, "OBS INVENTORY", "WAREHOUSE_SEAL",
                   f"Warehouse seal for {flight['flight_number']} ({flight['flight_date']}): {seal_text or 'cleared'}.",
                   "flight", root_id)
    if changes or data.cart:
        summary = ", ".join(f"{name} {delta:+d}" for name, delta in changes) or "no change to the trolley total"
        log_action(user, "OBS INVENTORY", "LOAD_FLIGHT",
                   f"Loaded {flight['flight_number']} ({flight['flight_date']})"
                   + (f", Cart {data.cart}: " + ", ".join(f"product {l.product_id} = {l.loaded_quantity}" for l in data.lines) + ". Trolley " if data.cart else ": ")
                   + f"{summary}.", "flight", data.flight_id, metadata={"remarks": data.remarks, "cart": data.cart})
    return result


@router.put("/inventory/{inventory_id}/wastage")
def record_wastage(inventory_id: int, data: WastageUpdate,
                   user: dict = Depends(requires("inventory"))):
    if not data.remarks.strip():
        raise HTTPException(status_code=400, detail="Remarks are required when recording wastage.")
    connection = get_connection()
    try:
        row = connection.execute("SELECT * FROM inventory WHERE id=?", (inventory_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Inventory line not found.")
        ceiling = row["loaded_quantity"] - row["sold_quantity"] - row["returned_quantity"]
        if data.wasted_quantity > ceiling:
            raise HTTPException(status_code=400, detail=f"Wastage cannot exceed {ceiling} unit(s).")
        connection.execute(
            "UPDATE inventory SET wasted_quantity=?, entered_by=?, entered_at=? WHERE id=?",
            (data.wasted_quantity, user["employee_id"], now_iso(), inventory_id),
        )
        connection.commit()
    finally:
        connection.close()
    log_action(user, "OBS INVENTORY", "RECORD_WASTAGE",
               f"Recorded {data.wasted_quantity} unit(s) of wastage. Remarks: {data.remarks}",
               "inventory", inventory_id)
    return {"status": "success"}


# --------------------------------------------------------------------------- #
# Reconciliation — one per trip, covering every leg
# --------------------------------------------------------------------------- #
def _trip_devices(connection, root_id, required=False):
    """The crew logins on the trip's sectors. `required`: only those the
    trip waits for (7.21: on-board additions that never used it left out)."""
    import rostered
    accounts = []
    for leg in trip_legs(connection, root_id):
        rows = rostered.required_on_leg(connection, leg) if required else rostered.all_on_leg(connection, leg)
        for account in rows:
            if account and account not in accounts:
                accounts.append(account)
    return accounts


def _trip_label(connection, root_id):
    rows = connection.execute(
        """SELECT id, flight_number, direction, origin, destination, flight_date, status
           FROM flights WHERE id=? OR linked_flight_id=? ORDER BY direction ASC""",
        (root_id, root_id),
    ).fetchall()
    return [dict(r) for r in rows]


def _recon(connection, recon_id=None, flight_id=None):
    """The trip's leftover position.

    Quantities are worked out by the system: loaded once for the trip, minus
    everything sold on either leg, minus wastage. A supervisor can override a
    line if the physical count disagrees, and that override is kept with its
    remarks rather than replacing the computed figure.
    """
    if recon_id is not None:
        row = connection.execute("SELECT * FROM reconciliations WHERE id=?", (recon_id,)).fetchone()
    else:
        root = trip_root(connection, flight_id)
        row = connection.execute(
            "SELECT * FROM reconciliations WHERE flight_id=?", (root,)
        ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="Stock return not found.")

    recon = dict(row)
    root_id = recon["flight_id"]
    legs = _trip_label(connection, root_id)
    recon["legs"] = legs
    outbound = legs[0] if legs else {}
    recon["flight_number"] = " / ".join(l["flight_number"] for l in legs)
    recon["flight_date"] = outbound.get("flight_date")
    recon["origin"] = outbound.get("origin")
    recon["destination"] = outbound.get("destination")
    recon["round_trip"] = len(legs) > 1

    recon["devices"] = _trip_devices(connection, root_id, required=True)
    device_rows = {r["device"]: dict(r) for r in connection.execute(
        "SELECT * FROM stock_return_devices WHERE reconciliation_id=?", (recon["id"],)).fetchall()}
    recon["submitted_devices"] = [d for d in recon["devices"] if d in device_rows] \
        + [d for d in device_rows if d not in recon["devices"]]
    recon["waiting_for"] = [] if "*" in device_rows else [d for d in recon["devices"] if d not in device_rows]
    recon["device_remarks"] = {d: r.get("remarks") for d, r in device_rows.items()}
    by_device = {}
    for r in connection.execute(
            "SELECT device, product_id, declared_remaining FROM stock_return_device_items WHERE reconciliation_id=?",
            (recon["id"],)):
        by_device.setdefault(r["product_id"], {})[r["device"]] = int(r["declared_remaining"])

    overrides = {
        r["product_id"]: dict(r)
        for r in connection.execute(
            "SELECT * FROM reconciliation_items WHERE reconciliation_id=?", (recon["id"],)
        ).fetchall()
    }

    items = []
    for line in _inventory_rows(connection, root_id):
        override = overrides.get(line["product_id"])
        # Once approved, the returned units are already off the trolley figure;
        # the expectation the count is judged against must not shrink by them.
        expected = int(line["remaining_quantity"]) + (int(line.get("returned_quantity") or 0) if recon["status"] == "APPROVED" else 0)
        # What the crew counted, unless a supervisor has since corrected it.
        if override is not None:
            declared = int(override["declared_remaining"])
        else:
            declared = expected
        items.append({
            "product_id": line["product_id"],
            "product_code": line["product_code"],
            "product_name": line["product_name"],
            "unit": line["unit"],
            "loaded_quantity": line["loaded_quantity"],
            "sold_quantity": line["sold_quantity"],
            "wasted_quantity": line["wasted_quantity"],
            "expected_remaining": expected,
            "declared_remaining": declared,
            "variance": declared - expected,
            "counted": override is not None,
            "overridden": bool(override and override["override_by"]),
            "override_by": override["override_by"] if override else None,
            "override_remarks": override["override_remarks"] if override else None,
            "by_device": by_device.get(line["product_id"], {}),
        })
    # 7.24: the carts of the trip and who counted each.
    recon["carts"] = cart_book.loaded_carts(connection, root_id)
    recon["cart_status"] = {
        str(c): ({"submitted": True, "by": device_rows[f"CART{c}"].get("submitted_by"), "at": device_rows[f"CART{c}"].get("submitted_at"),
                  "remarks": device_rows[f"CART{c}"].get("remarks")}
                 if f"CART{c}" in device_rows else {"submitted": False})
        for c in recon["carts"]}
    if recon["carts"]:
        recon["waiting_for"] = [f"Cart {c}" for c in recon["carts"] if f"CART{c}" not in device_rows]
        stock = {line["product_id"]: line.get("carts") or {} for line in _inventory_rows(connection, root_id)}
        for item in items:
            item["carts"] = stock.get(item["product_id"], {})
    recon["items"] = items
    recon["total_expected"] = sum(i["expected_remaining"] for i in items)
    recon["total_declared"] = sum(i["declared_remaining"] for i in items)
    recon["total_variance"] = sum(i["variance"] for i in items)
    recon["has_variance"] = any(i["variance"] != 0 for i in items)
    # 7.24: seals checked against the crew's closing seals, photos, and how long it has waited.
    recon["seals"] = seal_book.seals_for(connection, root_id)
    recon["seal_issues"] = seal_book.issues(recon["seals"])
    recon["seal_checked"] = any(r.get("check_seal") for r in recon["seals"])
    import return_extras
    recon["photos"] = return_extras.photos(connection, root_id)
    recon["age_hours"] = return_extras.age_hours(recon.get("submitted_at")) if recon.get("status") == "PENDING" else None
    recon["overdue"] = bool(recon["age_hours"] and recon["age_hours"] > return_extras.OVERDUE_HOURS)
    return recon


@router.get("/reconciliations")
def list_reconciliations(status: str | None = None,
                         page: int | None = PageParam, page_size: int = PageSizeParam,
                         user: dict = Depends(requires("sync"))):
    connection = get_connection()
    try:
        sql = "SELECT r.id FROM reconciliations r"
        params, conditions = [], []
        if status:
            conditions.append("r.status=?")
            params.append(status.strip().upper())
        if "logs" not in permissions_for(user["role"]) and user["role"] in CREW_ROLES:
            conditions.append(
                """r.flight_id IN (SELECT flight_id FROM flight_assignments
                                   WHERE crew_account=?)"""
            )
            params.append(user["employee_id"])
        if conditions:
            sql += " WHERE " + " AND ".join(conditions)
        if page:
            return paginate_sql(connection, sql + " ORDER BY r.id DESC", params, page, page_size,
                                mapper=lambda r: _recon(connection, recon_id=r["id"]))
        sql += " ORDER BY r.id DESC LIMIT 200"
        return [_recon(connection, recon_id=r["id"])
                for r in connection.execute(sql, params).fetchall()]
    finally:
        connection.close()


@router.get("/reconciliations/pending")
def my_pending_return(user: dict = Depends(requires("sync"))):
    """The trip this device still has to confirm, if any.

    The crew do not pick a flight: a trip falls due once every one of its legs
    has been finished, and there is only ever one waiting.
    """
    connection = get_connection()
    try:
        rows = connection.execute(
            """SELECT DISTINCT a.flight_id FROM flight_assignments a
               JOIN flights f ON f.id = a.flight_id
               WHERE a.crew_account=?
                 AND f.status IN ('OPEN','FLOWN')
                 AND f.flight_date >= date('now','-5 day')""",
            (user["employee_id"],),
        ).fetchall()

        roots = {trip_root(connection, row["flight_id"]) for row in rows}
        if user["role"] in CREW_ROLES:
            # Only the trip this iPad is working now (7.11): the earliest trip of
            # the day not yet finished with "Finish whole flight". Older trips
            # and the next one on the roster stay off the page.
            from routers.flights import _crew_visible_rows
            visible = {trip_root(connection, r["id"]) for r in _crew_visible_rows(connection, user["employee_id"])
                       if not r["my_completed_at"]}
            roots &= visible

        pending = []
        for root_id in roots:
            # One unusable trip must not take the whole page down with it, so
            # each is assembled on its own and logged if it fails.
            try:
                entry = _pending_entry(connection, root_id, user)
            except Exception:  # noqa: BLE001 - reported, not fatal
                logger.exception("Could not build the stock return for flight %s", root_id)
                continue
            if entry:
                pending.append(entry)

        pending.sort(key=lambda r: r["flight_date"] or "", reverse=True)
        return pending
    finally:
        connection.close()


def _pending_entry(connection, root_id, user):
    """One trip's outstanding stock return, or None if it is not due."""
    legs = _trip_label(connection, root_id)
    if not legs:
        return None
    devices = _trip_devices(connection, root_id)
    own = user["employee_id"] if user["employee_id"] in devices else None
    # 7.12: due once THIS iPad has finished every leg (Management: once the leg is FLOWN).
    if own and own not in trip_flow.leg_devices(connection, legs[-1]["id"]):
        return None  # 7.21: the crew of the last sector declare the final stock return
    mine = trip_flow.my_leg_ids(connection, legs, own)
    if any(not trip_flow.leg_finished_for(connection, leg, own) for leg in legs if leg["id"] in mine):
        return None  # still flying, or nothing to report

    existing = connection.execute(
        "SELECT id FROM reconciliations WHERE flight_id=?", (root_id,)
    ).fetchone()

    if existing:
        recon = _recon(connection, recon_id=existing["id"])
        if recon["status"] == "APPROVED":
            return None
    else:
        devices = _trip_devices(connection, root_id, required=True)
        items = [
            {
                "product_id": line["product_id"],
                "product_code": line["product_code"],
                "product_name": line["product_name"],
                "unit": line["unit"],
                "loaded_quantity": line["loaded_quantity"],
                "sold_quantity": line["sold_quantity"],
                "wasted_quantity": line["wasted_quantity"],
                "expected_remaining": line["remaining_quantity"],
                "declared_remaining": line["remaining_quantity"],
                "variance": 0,
                "counted": False,
                "overridden": False,
                "carts": line.get("carts") or {},
            }
            for line in _inventory_rows(connection, root_id)
        ]
        recon = {
            "id": None,
            "flight_id": root_id,
            "status": "NOT_SUBMITTED",
            "legs": legs,
            "round_trip": len(legs) > 1,
            "flight_number": " / ".join(leg["flight_number"] for leg in legs),
            "flight_date": legs[0]["flight_date"],
            "origin": legs[0]["origin"],
            "destination": legs[0]["destination"],
            "devices": devices,
            "submitted_devices": [], "waiting_for": list(devices), "device_remarks": {},
            "review_remarks": None,
            "items": items,
            "total_expected": sum(i["expected_remaining"] for i in items),
            "total_declared": sum(i["expected_remaining"] for i in items),
            "total_variance": 0,
            "has_variance": False,
        }
        recon["carts"] = cart_book.loaded_carts(connection, root_id)
        recon["cart_status"] = {str(c): {"submitted": False} for c in recon["carts"]}
        if recon["carts"]:
            recon["waiting_for"] = [f"Cart {c}" for c in recon["carts"]]

    recon["seals"] = seal_book.seals_for(connection, root_id)
    recon["my_carts"] = [int(c) for c, st in (recon.get("cart_status") or {}).items() if st.get("by") == user["employee_id"]]
    recon["submitted"] = recon["status"] not in ("NOT_SUBMITTED", "WAITING")
    recon["my_submitted"] = user["employee_id"] in recon.get("submitted_devices", [])
    # 7.18: every phone sells from the same trolley. Once their sales are on
    # the server the figures above already count all of them (10 loaded,
    # 2 + 1 sold on two phones -> 3 sold, 7 left). Show who sold what and
    # which phones have not synced yet, so the crew know the figure is final.
    leg_ids = [leg["id"] for leg in legs]
    marks = ",".join("?" * len(leg_ids))
    sold = {}
    for r in connection.execute(
            f"""SELECT product_id, crew_id, SUM(quantity) AS qty FROM sales
                WHERE flight_id IN ({marks}) AND sale_type IN ('NORMAL','COMPLEMENTARY') AND product_id IS NOT NULL
                GROUP BY product_id, crew_id""", leg_ids):
        sold.setdefault(r["product_id"], {})[r["crew_id"]] = int(r["qty"] or 0)
    for item in recon["items"]:
        item["sold_by_device"] = sold.get(item["product_id"], {})
    required = _trip_devices(connection, root_id, required=True)
    synced = [d for d in required if all(trip_flow.leg_finished_for(connection, leg, d) for leg in legs
                                         if d in trip_flow.leg_devices(connection, leg["id"]))]
    recon["synced_devices"] = synced
    recon["not_synced"] = [d for d in required if d not in synced]
    recon["all_synced"] = not recon["not_synced"]
    return recon


@router.post("/reconciliations")
def submit_reconciliation(
    data: ReconSubmit,
    user: dict = Depends(requires("reconcile_submit")),
):
    """Declare what physically came off the aircraft at the end of the trip.

    7.11: two iPads work the trip and each holds part of the trolley, so each
    device declares what IT can see; the trip's remaining stock is the sum of
    the devices. The return waits (status WAITING) until every assigned iPad
    has declared, then goes to the Inventory user (PENDING). A device
    that sends no lines at all confirms the system figure less what the other
    device declared. A supervisor or manager submitting is taken as the final
    total (device "*").
    """
    connection = get_connection()
    try:
        root_id = trip_root(connection, data.flight_id)
        legs = _trip_label(connection, root_id)
        if not legs:
            raise HTTPException(status_code=404, detail="Flight not found.")
        devices = _trip_devices(connection, root_id)
        own_device = user["employee_id"] if user["employee_id"] in devices else None
        if own_device and user["role"] in CREW_ROLES \
                and own_device not in trip_flow.leg_devices(connection, legs[-1]["id"]):
            raise HTTPException(status_code=400, detail="The crew of the last sector declare the final stock return.")
        mine = trip_flow.my_leg_ids(connection, legs, own_device)
        for l in legs:
            # 7.12: this iPad must have finished its own selling on every leg;
            # the other iPad's progress does not hold it up. 7.21: only the
            # sectors this login is assigned to.
            if l["id"] in mine and not trip_flow.leg_finished_for(connection, l, own_device):
                raise HTTPException(
                    status_code=400,
                    detail="Finish every sector of the trip before declaring the stock return.",
                )

        if devices and user["employee_id"] not in devices \
                and "reconcile_approve" not in permissions_for(user["role"]):
            raise HTTPException(
                status_code=403, detail="This device did not work that trip.",
            )

        # 7.21: the crew closing seal numbers. Whoever types them first is kept
        # unless they are typed again; an empty box leaves them as they are.
        sealed = seal_book.save_crew(connection, root_id, data.seals, user["employee_id"])
        if sealed:
            connection.commit()
            log_action(user, "OBS INVENTORY", "CREW_SEAL",
                       f"Crew closing seal for {legs[0]['flight_number']} ({legs[0]['flight_date']}): "
                       + ", ".join(f"{seal_book.place(c)} {seal_book.clean(data.seals.get(str(c)))}" for c in sealed) + ".",
                       "flight", root_id)

        header = connection.execute(
            "SELECT * FROM reconciliations WHERE flight_id=?", (root_id,)
        ).fetchone()
        if header and header["status"] == "APPROVED":
            raise HTTPException(
                status_code=400,
                detail="This stock return has been approved and can no longer be changed.",
            )
        is_device = user["employee_id"] in devices
        device = user["employee_id"] if is_device else "*"
        same_submitter = False
        carts_loaded = cart_book.loaded_carts(connection, root_id)
        if data.cart is not None:
            # 7.24: one count per cart, by whichever crew member counted it.
            if data.cart not in carts_loaded:
                raise HTTPException(status_code=400, detail=f"Cart {data.cart} was not loaded on this trip.")
            device = f"CART{data.cart}"
            mine_row = connection.execute(
                "SELECT * FROM stock_return_devices WHERE reconciliation_id=? AND device=?",
                (header["id"], device)).fetchone() if header else None
            if mine_row and header["status"] in ("PENDING", "WAITING") and mine_row["submitted_by"] \
                    and mine_row["submitted_by"] != user["employee_id"] and "reconcile_approve" not in permissions_for(user["role"]):
                current = _recon(connection, recon_id=header["id"])
                theirs = {i["product_id"]: int(i["by_device"].get(device, 0)) for i in current["items"]}
                typed = {line.product_id: line.declared_remaining for line in data.lines}
                mine = {pid: int(typed.get(pid, theirs[pid] if not typed else 0)) for pid in theirs}
                if mine != theirs:
                    names = {i["product_id"]: i["product_name"] for i in current["items"]}
                    text = lambda v: ", ".join(f"{names[p]} {q}" for p, q in v.items() if q) or "nothing left"  # noqa: E731
                    trip_flow.record_conflict(connection, root_id, user["employee_id"], f"stock_return_cart{data.cart}",
                                              text(theirs), mine_row["submitted_by"], text(mine), now_iso())
                    connection.commit()
                    current["conflict"] = True
                current["my_submitted"] = True
                return current
            same_submitter = bool(mine_row) or "reconcile_approve" in permissions_for(user["role"])
        elif is_device and user["role"] == "crew" and carts_loaded:
            raise HTTPException(status_code=400, detail="This trip has two carts: submit the return of each cart.")
        elif is_device and user["role"] == "crew":
            # 7.18: one trolley, one count. Whichever crew member counts it
            # submits the return for the trip ("*"). A second, different count
            # from another phone is kept as a difference for Management; the
            # first stands. The same person may correct theirs until approval.
            device = "*"
            if header and header["status"] in ("PENDING", "WAITING"):
                if header["submitted_by"] == user["employee_id"]:
                    same_submitter = True
                else:
                    current = _recon(connection, recon_id=header["id"])
                    theirs = {i["product_id"]: int(i["declared_remaining"]) for i in current["items"]}
                    typed = {line.product_id: line.declared_remaining for line in data.lines}
                    mine = {pid: int(typed.get(pid, theirs[pid] if not typed else 0)) for pid in theirs}
                    if mine != theirs:
                        names = {i["product_id"]: i["product_name"] for i in current["items"]}
                        text = lambda v: ", ".join(f"{names[p]} {q}" for p, q in v.items() if q) or "nothing left"  # noqa: E731
                        trip_flow.record_conflict(connection, root_id, user["employee_id"], "stock_return",
                                                  text(theirs), header["submitted_by"], text(mine), now_iso())
                        connection.commit()
                        current["conflict"] = True
                    current["my_submitted"] = True
                    return current
        # Once every iPad has declared it waits for the Inventory user;
        # the crew count again only if it is sent back.
        if header and header["status"] == "PENDING" and not same_submitter \
                and "reconcile_approve" not in permissions_for(user["role"]):
            raise HTTPException(
                status_code=400,
                detail="The stock return has already been submitted and is waiting for approval.",
            )

        now = now_iso()
        if header:
            recon_id = header["id"]
            if header["status"] == "REJECTED":
                # Sent back: every device counts again.
                connection.execute("DELETE FROM stock_return_devices WHERE reconciliation_id=?", (recon_id,))
                connection.execute("DELETE FROM stock_return_device_items WHERE reconciliation_id=?", (recon_id,))
        else:
            cur = connection.execute(
                """INSERT INTO reconciliations(flight_id,submitted_by,submitted_at,status)
                   VALUES (?,?,?,'WAITING')""",
                (root_id, user["employee_id"], now),
            )
            recon_id = cur.lastrowid

        expected_by_product = {
            line["product_id"]: line for line in _inventory_rows(connection, root_id)
        }
        if data.cart is not None:
            per_cart = cart_book.cart_stock(connection, root_id, trip_legs(connection, root_id))
            for pid, line in expected_by_product.items():
                line = dict(line)
                line["remaining_quantity"] = max(0, int(per_cart.get(pid, {}).get(data.cart, {}).get("remaining", 0)))
                expected_by_product[pid] = line
            # A count for the whole trolley is replaced by the per-cart counts.
            connection.execute("DELETE FROM stock_return_device_items WHERE reconciliation_id=? AND device NOT LIKE 'CART%'", (recon_id,))
            connection.execute("DELETE FROM stock_return_devices WHERE reconciliation_id=? AND device NOT LIKE 'CART%'", (recon_id,))
        # This device's own lines. No lines at all = confirm the system figure
        # less what the other device(s) already declared.
        others = {}
        for r in connection.execute(
                "SELECT device, product_id, declared_remaining FROM stock_return_device_items "
                "WHERE reconciliation_id=? AND device<>?", (recon_id, device)):
            others[r["product_id"]] = others.get(r["product_id"], 0) + int(r["declared_remaining"])
        if data.cart is not None:
            others = {}
        elif device == "*":
            others = {}
            connection.execute("DELETE FROM stock_return_device_items WHERE reconciliation_id=?", (recon_id,))
            connection.execute("DELETE FROM stock_return_devices WHERE reconciliation_id=?", (recon_id,))
        typed = {line.product_id: line.declared_remaining for line in data.lines}
        connection.execute(
            """INSERT INTO stock_return_devices(reconciliation_id,device,submitted_at,remarks,submitted_by) VALUES (?,?,?,?,?)
               ON CONFLICT(reconciliation_id,device) DO UPDATE SET submitted_at=excluded.submitted_at,
               remarks=excluded.remarks, submitted_by=excluded.submitted_by""",
            (recon_id, device, now, (data.remarks or "").strip() or None, user["employee_id"]))
        for product_id, line in expected_by_product.items():
            expected = line["remaining_quantity"]
            mine = typed.get(product_id, max(0, expected - others.get(product_id, 0)) if not typed else 0)
            connection.execute(
                """INSERT INTO stock_return_device_items(reconciliation_id,device,product_id,declared_remaining)
                   VALUES (?,?,?,?) ON CONFLICT(reconciliation_id,device,product_id)
                   DO UPDATE SET declared_remaining=excluded.declared_remaining""",
                (recon_id, device, product_id, mine))

        # The trip's declared figure is the sum of the devices.
        submitted = {r["device"] for r in connection.execute(
            "SELECT device FROM stock_return_devices WHERE reconciliation_id=?", (recon_id,))}
        required = _trip_devices(connection, root_id, required=True)
        if data.cart is not None:
            complete = all(f"CART{c}" in submitted for c in carts_loaded)
        else:
            complete = "*" in submitted or (bool(required) and all(d in submitted for d in required))
        connection.execute(
            """UPDATE reconciliations SET status=?, submitted_by=?, submitted_at=?, review_remarks=NULL WHERE id=?""",
            ("PENDING" if complete else "WAITING", user["employee_id"], now, recon_id))
        totals = {}
        for r in connection.execute(
                "SELECT product_id, SUM(declared_remaining) q FROM stock_return_device_items "
                "WHERE reconciliation_id=? GROUP BY product_id", (recon_id,)):
            totals[r["product_id"]] = int(r["q"] or 0)
        if data.cart is not None:
            expected_by_product = {line["product_id"]: line for line in _inventory_rows(connection, root_id)}
            if not complete:
                # Until every cart is in, a cart not yet counted stands at the system figure.
                per_cart = cart_book.cart_stock(connection, root_id, trip_legs(connection, root_id))
                for c in carts_loaded:
                    if f"CART{c}" not in submitted:
                        for pid in expected_by_product:
                            totals[pid] = totals.get(pid, 0) + max(0, int(per_cart.get(pid, {}).get(c, {}).get("remaining", 0)))
        for product_id, line in expected_by_product.items():
            expected = line["remaining_quantity"]
            declared = totals.get(product_id, expected)
            connection.execute(
                """INSERT INTO reconciliation_items
                       (reconciliation_id,product_id,loaded_quantity,sold_quantity,
                        expected_remaining,declared_remaining,variance)
                   VALUES (?,?,?,?,?,?,?)
                   ON CONFLICT(reconciliation_id,product_id) DO UPDATE SET
                       loaded_quantity=excluded.loaded_quantity,
                       sold_quantity=excluded.sold_quantity,
                       expected_remaining=excluded.expected_remaining,
                       declared_remaining=excluded.declared_remaining,
                       variance=excluded.variance""",
                (recon_id, product_id, line["loaded_quantity"], line["sold_quantity"],
                 expected, declared, declared - expected),
            )
        connection.commit()
        result = _recon(connection, recon_id)
        result["my_submitted"] = True
    finally:
        connection.close()

    variance_note = (f"{result['total_variance']:+d} unit(s) against the system figure."
                     if result["has_variance"] else "No variance.")
    waiting = (f" Waiting for {', '.join(result['waiting_for'])}." if result.get("waiting_for") else "")
    log_action(user, "RECONCILIATION", "DECLARE_STOCK_RETURN",
               f"Stock return declared for {result['flight_number']} by {device if device != '*' else user['employee_id']}: "
               f"{result['total_declared']} unit(s) returning so far. {variance_note}{waiting}"
               + (f" Remarks: {data.remarks.strip()}" if (data.remarks or '').strip() else ""),
               "flight", root_id,
               metadata={"total_declared": result["total_declared"],
                         "total_expected": result["total_expected"],
                         "variance": result["total_variance"],
                         "remarks": (data.remarks or "").strip() or None})
    return result


@router.put("/reconciliations/{recon_id}/adjust")
def adjust_reconciliation(recon_id: int, data: ReconAdjust,
                          user: dict = Depends(requires("reconcile_approve"))):
    """Correct a system figure that does not match the physical count."""
    if not data.remarks.strip():
        raise HTTPException(status_code=400, detail="Remarks are mandatory when changing a figure.")
    connection = get_connection()
    try:
        recon = _recon(connection, recon_id=recon_id)
        line = next((i for i in recon["items"] if i["product_id"] == data.product_id), None)
        if not line:
            raise HTTPException(status_code=404, detail="That product was not loaded on this trip.")
        approved = recon["status"] == "APPROVED"
        # After approval the returned units are already off the trolley figure,
        # so the system expectation is loaded less sold less wasted.
        expected = (int(line["loaded_quantity"]) - int(line["sold_quantity"]) - int(line.get("wasted_quantity") or 0)
                    if approved else int(line["expected_remaining"]))
        if approved:
            # 7.15: the return has already gone back into the warehouse, so a
            # correction moves the difference in the ledger as well.
            old_credit = max(0, min(int(line["declared_remaining"]), expected))
            new_credit = max(0, min(int(data.declared_remaining), expected))
            delta = new_credit - old_credit
            if delta:
                move_stock(connection, data.product_id, delta, "OBS_RETURN_ADJ",
                           f"Trip {recon['flight_number']} {recon['flight_date']} — corrected by {user['employee_id']}: {data.remarks.strip()}",
                           user["employee_id"], stock_date=recon["flight_date"], flight_id=recon["flight_id"])
                connection.execute(
                    "UPDATE inventory SET returned_quantity = returned_quantity + ? WHERE flight_id=? AND product_id=?",
                    (delta, recon["flight_id"], data.product_id))

        connection.execute(
            """INSERT INTO reconciliation_items
                   (reconciliation_id,product_id,loaded_quantity,sold_quantity,
                    expected_remaining,declared_remaining,variance,
                    override_by,override_at,override_remarks)
               VALUES (?,?,?,?,?,?,?,?,?,?)
               ON CONFLICT(reconciliation_id,product_id) DO UPDATE SET
                   declared_remaining=excluded.declared_remaining,
                   expected_remaining=excluded.expected_remaining,
                   variance=excluded.variance,
                   override_by=excluded.override_by, override_at=excluded.override_at,
                   override_remarks=excluded.override_remarks""",
            (recon_id, data.product_id, line["loaded_quantity"], line["sold_quantity"],
             expected, data.declared_remaining,
             data.declared_remaining - expected,
             user["employee_id"], now_iso(), data.remarks.strip()),
        )
        connection.commit()
        result = _recon(connection, recon_id=recon_id)
    finally:
        connection.close()

    log_action(user, "RECONCILIATION", "ADJUST_STOCK_RETURN",
               f"{line['product_name']}: system said {line['expected_remaining']}, "
               f"recorded {data.declared_remaining}" + (" (after approval; warehouse stock moved accordingly)" if approved else "")
               + f". Remarks: {data.remarks.strip()}",
               "flight", recon["flight_id"], status="EDITED")
    return result


@router.get("/reconciliations/{recon_id}")
def get_reconciliation(recon_id: int, user: dict = Depends(requires("sync"))):
    """One stock return in full: which iPad on which sector returned what,
    the merged total, and the lines that do not add up (7.15)."""
    connection = get_connection()
    try:
        recon = _recon(connection, recon_id=recon_id)
        legs = _trip_label(connection, recon["flight_id"])
        assignments = {}
        for leg in legs:
            for r in connection.execute("SELECT crew_account FROM flight_assignments WHERE flight_id=? ORDER BY id", (leg["id"],)):
                assignments.setdefault(r["crew_account"], []).append(f"{leg['flight_number']} {leg['origin']}-{leg['destination']}")
        recon["legs"] = legs
        recon["device_sectors"] = assignments
        recon["variance_lines"] = [i for i in recon["items"] if i["variance"] != 0]
        return recon
    finally:
        connection.close()


@router.put("/reconciliations/{recon_id}/review")
def review_reconciliation(recon_id: int, data: ReconReview,
                          user: dict = Depends(requires("reconcile_approve"))):
    connection = get_connection()
    try:
        recon = _recon(connection, recon_id=recon_id)
        if recon["status"] in {"APPROVED", "REJECTED"}:
            raise HTTPException(status_code=400, detail=f"Already {recon['status'].lower()}.")
        if not data.approve and not (data.review_remarks or "").strip():
            raise HTTPException(status_code=400, detail="Remarks are required when rejecting.")
        if data.approve and recon.get("seal_issues") and not (data.review_remarks or "").strip():
            raise HTTPException(status_code=400, detail="A seal does not match: " + "; ".join(
                i["message"] for i in recon["seal_issues"]) + ". Explain it in the remarks before approving.")
        if data.approve and recon["total_variance"] > 0 and not (data.review_remarks or "").strip():
            raise HTTPException(
                status_code=400,
                detail="More stock was counted than the system expected. Explain the difference "
                       "in the remarks before approving.",
            )

        status = "APPROVED" if data.approve else "REJECTED"
        root_id = recon["flight_id"]

        # Claim the review first, in one statement. Without this two
        # supervisors approving at the same moment would both pass the status
        # check above and both credit the warehouse.
        claimed = connection.execute(
            """UPDATE reconciliations SET status=?, reviewed_by=?, reviewed_at=?, review_remarks=?
               WHERE id=? AND status='PENDING'""",
            (status, user["employee_id"], now_iso(),
             (data.review_remarks or "").strip() or None, recon_id),
        )
        if claimed.rowcount == 0:
            connection.rollback()
            raise HTTPException(
                status_code=409,
                detail="This stock return has just been reviewed by someone else.",
            )

        if data.approve:
            reference = f"Trip {recon['flight_number']} {recon['flight_date']}"
            for item in recon["items"]:
                connection.execute(
                    """INSERT INTO reconciliation_items
                           (reconciliation_id,product_id,loaded_quantity,sold_quantity,
                            expected_remaining,declared_remaining,variance)
                       VALUES (?,?,?,?,?,?,?)
                       ON CONFLICT(reconciliation_id,product_id) DO UPDATE SET
                           loaded_quantity=excluded.loaded_quantity,
                           sold_quantity=excluded.sold_quantity,
                           expected_remaining=excluded.expected_remaining,
                           declared_remaining=excluded.declared_remaining,
                           variance=excluded.variance""",
                    (recon_id, item["product_id"], item["loaded_quantity"], item["sold_quantity"],
                     item["expected_remaining"], item["declared_remaining"], item["variance"]),
                )
                # Never credit back more than physically left the warehouse on
                # this trip: anything above that is a counting error, not stock.
                quantity = max(0, min(int(item["declared_remaining"]),
                                      int(item["expected_remaining"])))
                if quantity > 0:
                    connection.execute(
                        """UPDATE inventory SET returned_quantity = returned_quantity + ?
                           WHERE flight_id=? AND product_id=?""",
                        (quantity, root_id, item["product_id"]),
                    )
                    # Writes to main_inventory_txn, so every returned unit is
                    # traceable in the warehouse movement ledger.
                    move_stock(connection, item["product_id"], quantity, "OBS_RETURN",
                               reference, user["employee_id"], stock_date=recon["flight_date"], flight_id=recon["flight_id"])

            for leg in trip_legs(connection, root_id):
                connection.execute("UPDATE flights SET status='CLOSED' WHERE id=?", (leg,))
            connection.execute(
                "UPDATE inventory SET inventory_locked=1 WHERE flight_id=?", (root_id,))

        connection.commit()
        result = _recon(connection, recon_id=recon_id)
    except HTTPException:
        connection.rollback()
        raise
    finally:
        connection.close()

    log_action(user, "RECONCILIATION", f"{status}_STOCK_RETURN",
               f"{status.title()} the stock return for {recon['flight_number']}: "
               f"{recon['total_declared']} unit(s) back to main inventory."
               + (f" Remarks: {data.review_remarks}" if data.review_remarks else ""),
               "flight", recon["flight_id"])
    return result


# --------------------------------------------------------------------------- #
# 7.18: how much to load, per route
# --------------------------------------------------------------------------- #
# Suggested load = the average a trip to that station sold over its last
# trips plus a 25% margin, rounded up. Inventory can save a "standard load"
# per station that replaces the suggestion, and can always change the
# numbers before saving the load.
PLAN_TRIPS = 8
PLAN_MARGIN = 1.25

PLAN_SCHEMA = """
CREATE TABLE IF NOT EXISTS stock_plans (
    station TEXT NOT NULL,
    product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    quantity INTEGER NOT NULL,
    updated_by TEXT, updated_at TEXT,
    PRIMARY KEY (station, product_id)
);
"""


def _station(connection, root):
    from routers.analytics import hub_of, station_of
    rows = [dict(r) for r in connection.execute("SELECT origin, destination FROM flights ORDER BY id DESC LIMIT 400")]
    return station_of(dict(root), hub_of(rows) if rows else "KTM")[0]


LOAD_PLAN_SCHEMA = """
CREATE TABLE IF NOT EXISTS load_plans (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    route TEXT NOT NULL DEFAULT '*',
    aircraft_type TEXT NOT NULL DEFAULT '*',
    notes TEXT, updated_by TEXT, updated_at TEXT
);
CREATE TABLE IF NOT EXISTS load_plan_lines (
    plan_id INTEGER NOT NULL REFERENCES load_plans(id) ON DELETE CASCADE,
    product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    cart INTEGER NOT NULL DEFAULT 1,
    quantity INTEGER NOT NULL,
    PRIMARY KEY (plan_id, product_id, cart)
);
"""


def _load_plans(connection, route=None, aircraft_type=None):
    """7.24: standard load plans; with a route/aircraft, only those that fit it, best match first."""
    connection.executescript(LOAD_PLAN_SCHEMA)
    plans = [dict(r) for r in connection.execute("SELECT * FROM load_plans ORDER BY route, aircraft_type, name")]
    lines = {}
    for r in connection.execute(
            """SELECT l.*, p.product_name FROM load_plan_lines l JOIN products p ON p.id=l.product_id
               ORDER BY l.cart, p.category, p.product_name"""):
        lines.setdefault(r["plan_id"], []).append(dict(r))
    out = []
    for p in plans:
        p["lines"] = lines.get(p["id"], [])
        p["units"] = {str(c): sum(x["quantity"] for x in p["lines"] if x["cart"] == c) for c in (1, 2)}
        if route is not None:
            if p["route"] not in ("*", route) or p["aircraft_type"] not in ("*", (aircraft_type or "").upper()):
                continue
            p["match"] = (p["route"] != "*") * 2 + (p["aircraft_type"] != "*")
        out.append(p)
    if route is not None:
        out.sort(key=lambda p: -p["match"])
    return out


@router.get("/stock-plan/{flight_id}")
def stock_plan(flight_id: int, user: dict = Depends(requires("inventory"))):
    """What to load. 7.24: from the trips on the same route (and time of day, when there
    are enough), as a rate per passenger scaled to this trip's passengers; plus the
    standard load plans that fit the route and aircraft."""
    import math
    import time_bands
    connection = get_connection()
    try:
        connection.executescript(PLAN_SCHEMA)
        root_id = trip_root(connection, flight_id)
        root = connection.execute("SELECT * FROM flights WHERE id=?", (root_id,)).fetchone()
        if not root:
            raise HTTPException(status_code=404, detail="Flight not found.")
        station = _station(connection, root)
        route = f"{root['origin']}-{root['destination']}"
        bands = time_bands.settings(connection)["bands"]
        band = time_bands.band_of(root["departure_time"], bands)
        loaded = "EXISTS (SELECT 1 FROM inventory i WHERE i.flight_id=flights.id AND i.loaded_quantity > 0)"
        base = f"""SELECT id, origin, destination, flight_date, departure_time FROM flights
                   WHERE (direction <> 'RETURN' OR linked_flight_id IS NULL) AND id <> ? AND flight_date <= ? AND {loaded}"""
        same_route = connection.execute(base + " AND origin=? AND destination=? ORDER BY flight_date DESC, id DESC LIMIT 40",
                                        (root_id, root["flight_date"], root["origin"], root["destination"])).fetchall()
        same_band = [r for r in same_route if time_bands.band_of(r["departure_time"], bands) == band] if root["departure_time"] else []
        if len(same_band) >= 3:
            candidates, basis = same_band[:PLAN_TRIPS], f"the last {min(len(same_band), PLAN_TRIPS)} {route} trip(s) in the {band.title()} band"
        elif len(same_route) >= 3:
            candidates, basis = same_route[:PLAN_TRIPS], f"the last {min(len(same_route), PLAN_TRIPS)} {route} trip(s)"
        else:
            candidates = connection.execute(
                base + " AND (origin=? OR destination=?) ORDER BY flight_date DESC, id DESC LIMIT ?",
                (root_id, root["flight_date"], station, station, PLAN_TRIPS)).fetchall()
            basis = f"the last {len(candidates)} trip(s) to {station}"
        trip_ids = [r["id"] for r in candidates]

        def trip_pax(tid):
            legs = trip_legs(connection, tid)
            marks = ",".join("?" * len(legs))
            return int(connection.execute(f"SELECT COALESCE(SUM(passengers),0) FROM flights WHERE id IN ({marks})",
                                          legs).fetchone()[0] or 0)
        pax_by_trip = {t: trip_pax(t) for t in trip_ids}
        this_pax = trip_pax(root_id)
        history_pax = sum(pax_by_trip.values())
        per_pax = bool(this_pax and history_pax and all(pax_by_trip.values()))
        sold = {}
        if trip_ids:
            marks = ",".join("?" * len(trip_ids))
            for r in connection.execute(
                    f"SELECT flight_id, product_id, sold_quantity FROM inventory WHERE flight_id IN ({marks})", trip_ids):
                sold.setdefault(r["product_id"], {})[r["flight_id"]] = int(r["sold_quantity"] or 0)
        standards = {r["product_id"]: dict(r) for r in connection.execute(
            "SELECT * FROM stock_plans WHERE station=?", (station,))}
        lines = []
        for p in connection.execute(
                """SELECT p.id, p.product_name, p.unit, COALESCE(m.quantity,0) AS warehouse FROM products p
                   LEFT JOIN main_inventory m ON m.product_id=p.id WHERE p.active=1 ORDER BY p.category, p.product_name"""):
            history = [sold.get(p["id"], {}).get(t, 0) for t in trip_ids]
            avg = sum(history) / len(history) if history else 0.0
            rate = (sum(history) / history_pax) if per_pax else None
            expected = rate * this_pax if per_pax else avg
            suggested = int(math.ceil(expected * PLAN_MARGIN - 1e-9)) if expected else 0
            standard = standards.get(p["id"])
            lines.append({
                "product_id": p["id"], "product_name": p["product_name"], "unit": p["unit"],
                "warehouse": int(p["warehouse"] or 0), "avg_sold": round(avg, 1),
                "max_sold": max(history) if history else 0, "suggested": suggested,
                "per_100_pax": round(rate * 100, 2) if rate is not None else None,
                "standard": standard["quantity"] if standard else None,
                "recommended": standard["quantity"] if standard else suggested,
            })
        return {"flight_id": root_id, "station": station, "route": route, "band": band,
                "aircraft_type": root["aircraft_type"], "passengers": this_pax,
                "trips_used": len(trip_ids), "basis": basis, "per_passenger": per_pax,
                "trip_dates": [r["flight_date"] for r in candidates], "margin_pct": round((PLAN_MARGIN - 1) * 100),
                "lines": lines, "load_plans": _load_plans(connection, route, root["aircraft_type"])}
    finally:
        connection.close()


class LoadPlanLine(BaseModel):
    product_id: int
    cart: int = Field(default=1, ge=1, le=2)
    quantity: int = Field(ge=0, le=100000)


class LoadPlanIn(BaseModel):
    id: int | None = None
    name: str = Field(min_length=1, max_length=60)
    route: str = Field(default="*", max_length=7)
    aircraft_type: str = Field(default="*", max_length=20)
    notes: str | None = Field(default=None, max_length=300)
    lines: list[LoadPlanLine] = Field(max_length=2000)


@router.get("/load-plans")
def list_load_plans(user: dict = Depends(requires("inventory"))):
    connection = get_connection()
    try:
        return _load_plans(connection)
    finally:
        connection.close()


@router.put("/load-plans")
def save_load_plan(data: LoadPlanIn, user: dict = Depends(requires("inventory"))):
    import re
    route = (data.route or "*").strip().upper()
    if route != "*" and not re.fullmatch(r"[A-Z]{3}-[A-Z]{3}", route):
        raise HTTPException(status_code=400, detail="Route must look like KTM-DXB, or * for every route.")
    aircraft = (data.aircraft_type or "*").strip().upper() or "*"
    lines = [l for l in data.lines if l.quantity > 0]
    if not lines:
        raise HTTPException(status_code=400, detail="A load plan needs at least one product with a quantity.")
    connection = get_connection()
    try:
        connection.executescript(LOAD_PLAN_SCHEMA)
        now = now_iso()
        if data.id:
            if not connection.execute("SELECT 1 FROM load_plans WHERE id=?", (data.id,)).fetchone():
                raise HTTPException(status_code=404, detail="Load plan not found.")
            connection.execute("UPDATE load_plans SET name=?, route=?, aircraft_type=?, notes=?, updated_by=?, updated_at=? WHERE id=?",
                               (data.name.strip(), route, aircraft, data.notes, user["employee_id"], now, data.id))
            plan_id = data.id
            connection.execute("DELETE FROM load_plan_lines WHERE plan_id=?", (plan_id,))
        else:
            plan_id = connection.execute(
                "INSERT INTO load_plans(name,route,aircraft_type,notes,updated_by,updated_at) VALUES (?,?,?,?,?,?)",
                (data.name.strip(), route, aircraft, data.notes, user["employee_id"], now)).lastrowid
        for l in lines:
            connection.execute(
                """INSERT INTO load_plan_lines(plan_id,product_id,cart,quantity) VALUES (?,?,?,?)
                   ON CONFLICT(plan_id,product_id,cart) DO UPDATE SET quantity=excluded.quantity""",
                (plan_id, l.product_id, l.cart, l.quantity))
        connection.commit()
        result = next(p for p in _load_plans(connection) if p["id"] == plan_id)
    finally:
        connection.close()
    log_action(user, "INVENTORY", "LOAD_PLAN", f"Load plan '{data.name}' ({route}, {aircraft}) saved: {len(lines)} line(s).",
               "load_plan", plan_id)
    return result


@router.delete("/load-plans/{plan_id}")
def delete_load_plan(plan_id: int, user: dict = Depends(requires("inventory"))):
    connection = get_connection()
    try:
        connection.executescript(LOAD_PLAN_SCHEMA)
        row = connection.execute("SELECT * FROM load_plans WHERE id=?", (plan_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Load plan not found.")
        connection.execute("DELETE FROM load_plan_lines WHERE plan_id=?", (plan_id,))
        connection.execute("DELETE FROM load_plans WHERE id=?", (plan_id,))
        connection.commit()
    finally:
        connection.close()
    log_action(user, "INVENTORY", "LOAD_PLAN_DELETE", f"Load plan '{row['name']}' removed.", "load_plan", plan_id)
    return {"deleted": plan_id}


class PlanLine(BaseModel):
    product_id: int
    quantity: int | None = Field(default=None, ge=0, le=100000)


class PlanIn(BaseModel):
    lines: list[PlanLine] = Field(max_length=2000)


@router.put("/stock-plan/station/{station}")
def save_stock_plan(station: str, data: PlanIn, user: dict = Depends(requires("inventory"))):
    code = station.strip().upper()
    if not (2 <= len(code) <= 9) or not all(c.isalpha() or c == "-" for c in code):
        raise HTTPException(status_code=400, detail="Unknown station.")
    connection = get_connection()
    try:
        connection.executescript(PLAN_SCHEMA)
        now = now_iso()
        for line in data.lines:
            if line.quantity is None:
                connection.execute("DELETE FROM stock_plans WHERE station=? AND product_id=?", (code, line.product_id))
            else:
                connection.execute(
                    """INSERT INTO stock_plans(station,product_id,quantity,updated_by,updated_at) VALUES (?,?,?,?,?)
                       ON CONFLICT(station,product_id) DO UPDATE SET quantity=excluded.quantity,
                           updated_by=excluded.updated_by, updated_at=excluded.updated_at""",
                    (code, line.product_id, line.quantity, user["employee_id"], now))
        connection.commit()
    finally:
        connection.close()
    log_action(user, "INVENTORY", "STANDARD_LOAD", f"Standard load for {code} saved ({len(data.lines)} line(s)).",
               "stock_plans", None)
    return {"station": code, "saved": len(data.lines)}


# --------------------------------------------------------------------------- #
# 7.21: seal detail — warehouse seal (Inventory) and crew closing seal per case
# --------------------------------------------------------------------------- #
def _seal_trip(connection, row):
    legs = _trip_label(connection, row["id"]) or []
    seals = seal_book.seals_for(connection, row["id"])
    return {
        "flight_id": row["id"],
        "flight_number": " / ".join(dict.fromkeys(l["flight_number"] for l in legs)) or row["flight_number"],
        "flight_date": row["flight_date"],
        "route": " ".join([legs[0]["origin"]] + [l["destination"] for l in legs]) if legs
        else f"{row['origin']} {row['destination']}",
        "origin": row["origin"], "destination": row["destination"],
        "status": row["status"],
        "cases": sum(1 for s in seals if s["warehouse_seal"] or s["crew_seal"]),
        "warehouse_sealed": sum(1 for s in seals if s["warehouse_seal"]),
        "crew_sealed": sum(1 for s in seals if s["crew_seal"]),
        "warehouse_count": sum(len(s["warehouse_numbers"]) for s in seals),
        "crew_count": sum(len(s["crew_numbers"]) for s in seals),
        "seals": seals,
    }


@router.get("/seals")
def list_seals(q: str | None = None, page: int | None = PageParam, page_size: int = PageSizeParam,
               user: dict = Depends(requires("inventory"))):
    """Every trip with its seal numbers, newest first."""
    connection = get_connection()
    try:
        seal_book.initialize_seals(connection)
        sql = ("SELECT f.* FROM flights f WHERE NOT (f.direction='RETURN' AND f.linked_flight_id IS NOT NULL)")
        params = []
        text = (q or "").strip()
        if text:
            like = f"%{text[:40]}%"
            sql += (" AND (f.flight_number LIKE ? OR f.origin LIKE ? OR f.destination LIKE ? OR f.flight_date LIKE ?"
                    " OR f.id IN (SELECT flight_id FROM trip_seals WHERE warehouse_seal LIKE ? OR crew_seal LIKE ?)"
                    " OR f.id IN (SELECT linked_flight_id FROM flights WHERE flight_number LIKE ?))")
            params += [like] * 7
        sql += " ORDER BY f.flight_date DESC, f.id DESC"
        return paginate_sql(connection, sql, params, page or 1, page_size,
                            mapper=lambda r: _seal_trip(connection, r))
    finally:
        connection.close()


@router.get("/seals/{flight_id}")
def trip_seals(flight_id: int, user: dict = Depends(current_user)):
    connection = get_connection()
    try:
        root_id = trip_root(connection, flight_id)
        row = connection.execute("SELECT * FROM flights WHERE id=?", (root_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Flight not found.")
        return _seal_trip(connection, row)
    finally:
        connection.close()


class CrewSealsIn(BaseModel):
    seals: dict[str, str | None] = {}


@router.put("/seals/{flight_id}/crew")
def save_crew_seals(flight_id: int, data: CrewSealsIn, user: dict = Depends(current_user)):
    """7.21: the crew closing seal on its own, e.g. after the stock return was
    submitted by a colleague. Crew of the trip, Inventory or Management."""
    perms = permissions_for(user["role"])
    connection = get_connection()
    try:
        root_id = trip_root(connection, flight_id)
        row = connection.execute("SELECT * FROM flights WHERE id=?", (root_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Flight not found.")
        if "inventory" not in perms:
            if "reconcile_submit" not in perms or user["employee_id"] not in _trip_devices(connection, root_id):
                raise HTTPException(status_code=403, detail="You do not have permission to perform this action.")
        sealed = seal_book.save_crew(connection, root_id, data.seals, user["employee_id"])
        connection.commit()
        result = _seal_trip(connection, row)
    finally:
        connection.close()
    if sealed:
        log_action(user, "OBS INVENTORY", "CREW_SEAL",
                   f"Crew closing seal for {row['flight_number']} ({row['flight_date']}): "
                   + ", ".join(f"{seal_book.place(c)} {seal_book.clean(data.seals.get(str(c)))}" for c in sealed) + ".",
                   "flight", root_id)
    return result


class WarehouseSealsIn(BaseModel):
    seals: list[str | None] = Field(default=[], max_length=seal_book.MAX_CASES)


@router.put("/seals/{flight_id}/warehouse")
def save_warehouse_seals(flight_id: int, data: WarehouseSealsIn, user: dict = Depends(requires("inventory"))):
    """7.24: the warehouse seals (FWD, AFT, Pouch, extras) entered on their own,
    apart from the load (Seal detail tab)."""
    connection = get_connection()
    try:
        root_id = trip_root(connection, flight_id)
        row = connection.execute("SELECT * FROM flights WHERE id=?", (root_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Flight not found.")
        changed = seal_book.save_warehouse(connection, root_id, data.seals, user["employee_id"])
        connection.commit()
        result = _seal_trip(connection, row)
    finally:
        connection.close()
    if changed:
        log_action(user, "OBS INVENTORY", "WAREHOUSE_SEAL",
                   f"Warehouse seals for {row['flight_number']} ({row['flight_date']}): "
                   + (", ".join(f"{x['place']} {x['warehouse_seal']}" for x in result["seals"] if x["warehouse_seal"]) or "cleared") + ".",
                   "flight", root_id)
    return result


# --------------------------------------------------------------------------- #
# 7.24: seals checked on return, and photos on a stock return
# --------------------------------------------------------------------------- #
@router.put("/seals/{flight_id}/check")
def check_seals(flight_id: int, data: CrewSealsIn, user: dict = Depends(requires("inventory"))):
    """Inventory types the seal numbers found on the trolley; they are compared with the crew's closing seals."""
    connection = get_connection()
    try:
        root_id = trip_root(connection, flight_id)
        row = connection.execute("SELECT * FROM flights WHERE id=?", (root_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Flight not found.")
        saved = seal_book.save_check(connection, root_id, data.seals, user["employee_id"])
        connection.commit()
        result = _seal_trip(connection, row)
        result["issues"] = seal_book.issues(result["seals"])
    finally:
        connection.close()
    if saved:
        log_action(user, "OBS INVENTORY", "SEAL_CHECK",
                   f"Seals checked on return for {row['flight_number']} ({row['flight_date']}): "
                   + ("; ".join(i["message"] for i in result["issues"]) or "all match") + ".", "flight", root_id,
                   status="FAILED" if result["issues"] else "SUCCESS")
    return result


def _may_see_trip(connection, user, root_id):
    perms = permissions_for(user["role"])
    if "inventory" in perms or "reconcile_approve" in perms or "logs" in perms:
        return True
    return user["employee_id"] in _trip_devices(connection, root_id)


@router.post("/returns/{flight_id}/photos")
async def add_return_photo(flight_id: int, file: UploadFile = File(...), caption: str = Form(default=""),
                           user: dict = Depends(current_user)):
    import return_extras
    content = await file.read(return_extras.MAX_BYTES + 1)
    mime = return_extras.sniff(content)
    if not mime:
        raise HTTPException(status_code=400, detail="Only photos (JPEG, PNG, WebP or HEIC) can be attached.")
    connection = get_connection()
    try:
        root_id = trip_root(connection, flight_id)
        if not connection.execute("SELECT 1 FROM flights WHERE id=?", (root_id,)).fetchone():
            raise HTTPException(status_code=404, detail="Flight not found.")
        if not _may_see_trip(connection, user, root_id):
            raise HTTPException(status_code=403, detail="You do not have permission to perform this action.")
        try:
            photo_id = return_extras.add_photo(connection, root_id, content, mime, caption, user["employee_id"])
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        connection.commit()
        result = return_extras.photos(connection, root_id)
    finally:
        connection.close()
    log_action(user, "RECONCILIATION", "RETURN_PHOTO", f"Photo added to the stock return of trip {root_id}"
               + (f": {caption.strip()[:80]}" if caption.strip() else "."), "flight", root_id, metadata={"photo_id": photo_id})
    return result


@router.get("/returns/{flight_id}/photos")
def list_return_photos(flight_id: int, user: dict = Depends(current_user)):
    import return_extras
    connection = get_connection()
    try:
        root_id = trip_root(connection, flight_id)
        if not _may_see_trip(connection, user, root_id):
            raise HTTPException(status_code=403, detail="You do not have permission to perform this action.")
        return return_extras.photos(connection, root_id)
    finally:
        connection.close()


@router.get("/return-photos/{photo_id}")
def get_return_photo(photo_id: int, user: dict = Depends(current_user)):
    from fastapi.responses import Response
    import return_extras
    connection = get_connection()
    try:
        return_extras.initialize(connection)
        row = connection.execute("SELECT * FROM return_photos WHERE id=?", (photo_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Photo not found.")
        if not _may_see_trip(connection, user, row["flight_id"]):
            raise HTTPException(status_code=403, detail="You do not have permission to perform this action.")
        return Response(bytes(row["content"]), media_type=row["mime"], headers={"Cache-Control": "private, max-age=3600"})
    finally:
        connection.close()
