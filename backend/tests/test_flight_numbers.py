"""7.18: the same flight number may fly more than once on a date.

Checks the rebuild of an old database (which had UNIQUE(flight_number,
flight_date, direction)) keeps every row and every reference, and that the
API then accepts a second flight with the same number on the same day.
"""
import os
import sqlite3
import tempfile
import unittest

import database


OLD_FLIGHTS = """
CREATE TABLE flights (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    flight_number TEXT NOT NULL,
    flight_date TEXT NOT NULL,
    origin TEXT NOT NULL,
    destination TEXT NOT NULL,
    direction TEXT NOT NULL DEFAULT 'OUTBOUND',
    status TEXT NOT NULL DEFAULT 'OPEN',
    UNIQUE(flight_number, flight_date, direction)
);
CREATE TABLE sales_x (
    id INTEGER PRIMARY KEY, flight_id INTEGER NOT NULL,
    FOREIGN KEY(flight_id) REFERENCES flights(id) ON DELETE CASCADE
);
"""


class RebuildOldDatabase(unittest.TestCase):
    def test_rebuild_keeps_rows_and_references(self):
        path = os.path.join(tempfile.mkdtemp(), "old.db")
        c = sqlite3.connect(path)
        c.row_factory = sqlite3.Row
        c.executescript(OLD_FLIGHTS)
        c.execute("ALTER TABLE flights ADD COLUMN original_destination TEXT")
        c.execute("INSERT INTO flights(flight_number,flight_date,origin,destination) VALUES ('H9 501','2026-12-01','KTM','DXB')")
        c.execute("INSERT INTO sales_x(id, flight_id) VALUES (1, 1), (2, 1)")
        c.commit()
        c.execute("PRAGMA foreign_keys = ON")
        with self.assertRaises(sqlite3.IntegrityError):
            c.execute("INSERT INTO flights(flight_number,flight_date,origin,destination) VALUES ('H9 501','2026-12-01','KTM','DXB')")
        c.rollback()

        self.assertTrue(database.drop_flight_number_uniqueness(c))
        self.assertFalse(database.drop_flight_number_uniqueness(c))     # runs once only
        self.assertEqual(c.execute("SELECT COUNT(*) FROM sales_x").fetchone()[0], 2)
        self.assertEqual(c.execute("SELECT flight_number FROM flights WHERE id=1").fetchone()[0], "H9 501")
        self.assertIn("original_destination", {r[1] for r in c.execute("PRAGMA table_info(flights)")})
        c.execute("INSERT INTO flights(flight_number,flight_date,origin,destination) VALUES ('H9 501','2026-12-01','KTM','DOH')")
        c.commit()
        self.assertEqual(c.execute("SELECT COUNT(*) FROM flights").fetchone()[0], 2)
        # References still enforced against the rebuilt table.
        self.assertEqual(c.execute("PRAGMA foreign_keys").fetchone()[0], 1)
        with self.assertRaises(sqlite3.IntegrityError):
            c.execute("INSERT INTO sales_x(id, flight_id) VALUES (3, 999)")
        c.close()


if __name__ == "__main__":
    unittest.main()
