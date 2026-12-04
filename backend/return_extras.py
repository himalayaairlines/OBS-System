"""7.24: photos on a stock return, and returns left waiting too long.

Photos (a damaged item, a broken seal) are kept against the trip, so the crew
can add them before or after the return is submitted and Inventory sees them
when it reviews. Images only, at most MAX_BYTES each and MAX_PHOTOS a trip.

A return still PENDING OVERDUE_HOURS after it was submitted is flagged on the
return and every inventory user gets one notification about it.
"""

from datetime import datetime, timezone

OVERDUE_HOURS = 48
MAX_BYTES = 6 * 1024 * 1024
MAX_PHOTOS = 20
IMAGE_TYPES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp", "image/heic": ".heic"}


def initialize(connection):
    connection.execute(
        """CREATE TABLE IF NOT EXISTS return_photos (
               id INTEGER PRIMARY KEY AUTOINCREMENT,
               flight_id INTEGER NOT NULL,
               caption TEXT, mime TEXT NOT NULL, content BLOB NOT NULL, size INTEGER,
               uploaded_by TEXT, uploaded_at TEXT NOT NULL)""")


def _now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def photos(connection, root_id):
    initialize(connection)
    return [dict(r) for r in connection.execute(
        "SELECT id, caption, mime, size, uploaded_by, uploaded_at FROM return_photos WHERE flight_id=? ORDER BY id",
        (root_id,))]


def add_photo(connection, root_id, content: bytes, mime: str, caption, who):
    initialize(connection)
    count = connection.execute("SELECT COUNT(*) FROM return_photos WHERE flight_id=?", (root_id,)).fetchone()[0]
    if count >= MAX_PHOTOS:
        raise ValueError(f"At most {MAX_PHOTOS} photos per trip.")
    if mime not in IMAGE_TYPES:
        raise ValueError("Only photos (JPEG, PNG, WebP or HEIC) can be attached.")
    if not content or len(content) > MAX_BYTES:
        raise ValueError(f"A photo must be under {MAX_BYTES // (1024 * 1024)} MB.")
    return connection.execute(
        "INSERT INTO return_photos(flight_id,caption,mime,content,size,uploaded_by,uploaded_at) VALUES (?,?,?,?,?,?,?)",
        (root_id, (caption or "").strip()[:200] or None, mime, content, len(content), who, _now())).lastrowid


def sniff(content: bytes):
    """The image type from the file's first bytes (the name and browser's claim are not trusted)."""
    if content[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if content[:8] == b"\x89PNG\r\n\x1a\n":
        return "image/png"
    if content[:4] == b"RIFF" and content[8:12] == b"WEBP":
        return "image/webp"
    if content[4:12] in (b"ftypheic", b"ftypheix", b"ftypmif1", b"ftypmsf1"):
        return "image/heic"
    return None


def age_hours(submitted_at):
    if not submitted_at:
        return None
    try:
        t = datetime.fromisoformat(str(submitted_at).replace("Z", "+00:00"))
    except ValueError:
        return None
    if not t.tzinfo:
        t = t.replace(tzinfo=timezone.utc)
    return round((datetime.now(timezone.utc) - t).total_seconds() / 3600, 1)


def notify_overdue(connection):
    """One notification per overdue return, to every inventory user."""
    from comms_core import iso, utc_now
    users = connection.execute(
        "SELECT id FROM users WHERE active=1 AND role IN ('inventory','inventory_supervisor')").fetchall()
    count = 0
    for r in connection.execute(
            """SELECT r.id, r.submitted_at, f.flight_number, f.flight_date, f.origin, f.destination FROM reconciliations r
               JOIN flights f ON f.id=r.flight_id WHERE r.status='PENDING'""").fetchall():
        hours = age_hours(r["submitted_at"])
        if hours is None or hours <= OVERDUE_HOURS:
            continue
        title = f"Stock return {r['flight_number']} waiting {int(hours)} hours"
        body = (f"{r['flight_number']} {r['origin']}-{r['destination']} {r['flight_date']}: the crew's stock return has not "
                f"been approved for more than {OVERDUE_HOURS} hours. The leftover stock is not back in the warehouse figures.")
        for u in users:
            count += connection.execute(
                """INSERT OR IGNORE INTO user_notifications
                   (user_id,idempotency_key,incident_id,product_id,kind,severity,title,body,created_at)
                   VALUES (?,?,NULL,NULL,'RETURN_OVERDUE',NULL,?,?,?)""",
                (u["id"], f"RETURN_OVERDUE:{r['id']}:{u['id']}", title, body, iso(utc_now()))).rowcount
    return count
