"""7.24: the two sales carts (Cart 1 and Cart 2) of a trip.

Inventory loads each cart on its own; the trip's trolley figure
(inventory.loaded_quantity) stays the sum of the carts, so everything that
works on the whole trip keeps working. Each sale carries the cart it was
sold from (a sale from an older app without one counts against Cart 1), and
the final stock return is declared per cart; the trip's return is the two
carts added together.
"""

CARTS = (1, 2)


def initialize_carts(connection):
    connection.execute(
        """CREATE TABLE IF NOT EXISTS cart_loads (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               flight_id INTEGER NOT NULL,
               cart INTEGER NOT NULL,
               product_id INTEGER NOT NULL,
               loaded_quantity INTEGER NOT NULL DEFAULT 0,
               updated_by TEXT, updated_at TEXT,
               UNIQUE(flight_id, cart, product_id))""")
    if "cart" not in {r[1] for r in connection.execute("PRAGMA table_info(sales)")}:
        connection.execute("ALTER TABLE sales ADD COLUMN cart INTEGER")
    if "submitted_by" not in {r[1] for r in connection.execute("PRAGMA table_info(stock_return_devices)")}:
        connection.execute("ALTER TABLE stock_return_devices ADD COLUMN submitted_by TEXT")


def loaded_carts(connection, root_id):
    """The carts that have anything loaded on this trip, e.g. [1, 2] or []."""
    return [r["cart"] for r in connection.execute(
        "SELECT cart FROM cart_loads WHERE flight_id=? GROUP BY cart HAVING SUM(loaded_quantity) > 0 ORDER BY cart",
        (root_id,))]


def cart_stock(connection, root_id, leg_ids):
    """{product_id: {cart: {"loaded", "sold", "remaining"}}} for a trip."""
    out = {}
    for r in connection.execute("SELECT cart, product_id, loaded_quantity FROM cart_loads WHERE flight_id=?", (root_id,)):
        out.setdefault(r["product_id"], {}).setdefault(r["cart"], {"loaded": 0, "sold": 0})["loaded"] = int(r["loaded_quantity"])
    if not out:
        return {}
    marks = ",".join("?" * len(leg_ids))
    for r in connection.execute(
            f"""SELECT product_id, COALESCE(cart, 1) AS cart, SUM(quantity) AS q FROM sales
                WHERE flight_id IN ({marks}) AND product_id IS NOT NULL AND sale_type IN ('NORMAL','COMPLEMENTARY')
                GROUP BY product_id, COALESCE(cart, 1)""", list(leg_ids)):
        cell = out.setdefault(r["product_id"], {}).setdefault(int(r["cart"]), {"loaded": 0, "sold": 0})
        cell["sold"] += int(r["q"] or 0)
    for per in out.values():
        for cart in CARTS:
            cell = per.setdefault(cart, {"loaded": 0, "sold": 0})
            cell["remaining"] = cell["loaded"] - cell["sold"]
    return out
