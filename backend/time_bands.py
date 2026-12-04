"""7.22: revenue by time of day (Morning / Day / Night) and by passenger segment.

Time band of a flight: its scheduled departure time (flights.departure_time,
"HH:MM", entered by Inventory). Without one, the time of its first sale; with
neither, "No time".

Passenger segment of a sale: from the currency the passenger paid in (NPR ->
Domestic, INR -> Indian, CNY -> Chinese, USD/EUR/GBP/AUD -> Western, AED/QAR/
SAR/KWD/OMR/BHD -> Gulf, anything else -> Other). Names and currencies are
placeholders the administrator can change.

Target of a flight = its passengers x the RPP target of its month (7.24: or
the route / time-band target Management set for it, route_targets.py), so
Variation = actual - target and Variation % = variation / target.
Only OBS sales are used: the manual records before the OBS start have no
departure time or payment currency.
"""

import json
import re
from datetime import date, timedelta

DEFAULT_BANDS = [
    {"key": "MORNING", "label": "Morning", "start": "05:00"},
    {"key": "DAY", "label": "Day", "start": "12:00"},
    {"key": "NIGHT", "label": "Night", "start": "18:00"},
]
DEFAULT_SEGMENTS = [
    {"key": "DOMESTIC", "label": "Domestic", "currencies": ["NPR"]},
    {"key": "INDIAN", "label": "Indian", "currencies": ["INR"]},
    {"key": "CHINESE", "label": "Chinese", "currencies": ["CNY", "RMB"]},
    {"key": "WESTERN", "label": "Western", "currencies": ["USD", "EUR", "GBP", "AUD", "CAD", "CHF"]},
    {"key": "GULF", "label": "Gulf", "currencies": ["AED", "QAR", "SAR", "KWD", "OMR", "BHD"]},
    {"key": "OTHER", "label": "Other", "currencies": []},
]
NO_TIME = {"key": "NONE", "label": "No time"}
TIME_RE = re.compile(r"^([01]\d|2[0-3]):[0-5]\d$")


def clean_time(value):
    text = (value or "").strip()
    if not text:
        return None
    if re.match(r"^\d:\d\d$", text):
        text = "0" + text
    if not TIME_RE.match(text):
        raise ValueError("Enter the time as HH:MM, for example 07:30.")
    return text


def _setting(connection, key, default):
    row = connection.execute("SELECT value FROM app_settings WHERE key=?", (key,)).fetchone()
    if not row:
        return default
    try:
        return json.loads(row["value"])
    except (TypeError, ValueError):
        return default


def settings(connection):
    bands = _setting(connection, "time_bands", DEFAULT_BANDS)
    segments = _setting(connection, "passenger_segments", DEFAULT_SEGMENTS)
    return {"bands": bands, "segments": segments}


def save_settings(connection, bands, segments):
    """Validate and store; returns the stored settings."""
    if not 2 <= len(bands) <= 6:
        raise ValueError("Use between 2 and 6 time bands.")
    out_bands, seen = [], set()
    for b in bands:
        label = " ".join(str(b.get("label") or "").split())[:30]
        start = clean_time(b.get("start"))
        if not label or not start:
            raise ValueError("Every time band needs a name and a start time.")
        if start in seen:
            raise ValueError("Two time bands start at the same time.")
        seen.add(start)
        key = re.sub(r"[^A-Z0-9]+", "_", (b.get("key") or label).upper()).strip("_")[:20] or f"B{len(out_bands)}"
        out_bands.append({"key": key, "label": label, "start": start})
    out_bands.sort(key=lambda b: b["start"])
    if len({b["key"] for b in out_bands}) != len(out_bands):
        raise ValueError("Two time bands have the same name.")
    if not 2 <= len(segments) <= 12:
        raise ValueError("Use between 2 and 12 passenger segments.")
    out_segs, used = [], {}
    for s in segments:
        label = " ".join(str(s.get("label") or "").split())[:30]
        if not label:
            raise ValueError("Every passenger segment needs a name.")
        key = re.sub(r"[^A-Z0-9]+", "_", (s.get("key") or label).upper()).strip("_")[:20] or f"S{len(out_segs)}"
        currencies = []
        for c in s.get("currencies") or []:
            code = re.sub(r"[^A-Z]", "", str(c).upper())[:3]
            if len(code) != 3:
                continue
            if code in used:
                raise ValueError(f"{code} is in both {used[code]} and {label}.")
            used[code] = label
            currencies.append(code)
        out_segs.append({"key": key, "label": label, "currencies": currencies})
    if len({s["key"] for s in out_segs}) != len(out_segs):
        raise ValueError("Two passenger segments have the same name.")
    for key, value in (("time_bands", out_bands), ("passenger_segments", out_segs)):
        connection.execute("INSERT INTO app_settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                           (key, json.dumps(value)))
    return {"bands": out_bands, "segments": out_segs}


def band_of(time_text, bands):
    """The band a "HH:MM" falls in; bands wrap round midnight (Night 18:00-04:59)."""
    if not time_text:
        return NO_TIME["key"]
    hhmm = time_text[:5]
    ordered = sorted(bands, key=lambda b: b["start"])
    current = ordered[-1]  # before the first start = the last band (wraps past midnight)
    for b in ordered:
        if hhmm >= b["start"]:
            current = b
    return current["key"]


def band_ranges(bands):
    ordered = sorted(bands, key=lambda b: b["start"])
    out = {}
    for i, b in enumerate(ordered):
        nxt = ordered[(i + 1) % len(ordered)]["start"]
        h, m = map(int, nxt.split(":"))
        end = (h * 60 + m - 1) % (24 * 60)
        out[b["key"]] = f"{b['start']}\u2013{end // 60:02d}:{end % 60:02d}"
    return out


def segment_of(currency, segments):
    code = (currency or "NPR").upper()
    other = None
    for s in segments:
        if code in s["currencies"]:
            return s["key"]
        if not s["currencies"]:
            other = s["key"]
    return other or segments[-1]["key"]


def _flights(connection, start, end, station=None, flight_number=None, live=None):
    conditions = ["f.flight_date BETWEEN ? AND ?"]
    params = [start, end]
    if station:
        conditions.append("(f.origin=? OR f.destination=?)")
        params += [station, station]
    if flight_number:
        conditions.append("f.flight_number=?")
        params.append(flight_number)
    if live and live[0]:
        conditions.append(live[0])
        params += live[1]
    rows = connection.execute(
        f"""SELECT f.id, f.flight_number, f.flight_date, f.origin, f.destination, f.passengers,
                   f.departure_time,
                   (SELECT MIN(substr(s.transaction_time, 12, 5)) FROM sales s WHERE s.flight_id=f.id) AS first_sale,
                   COALESCE((SELECT SUM(s.npr_amount) FROM sales s WHERE s.flight_id=f.id AND s.sale_type='NORMAL'),0) AS revenue
            FROM flights f WHERE {' AND '.join(conditions)} ORDER BY f.flight_date, f.departure_time""", params).fetchall()
    return [dict(r) for r in rows]


def _blank(key, label):
    return {"key": key, "label": label, "flights": 0, "passengers": 0, "actual": 0.0, "target": 0.0}


def _finish(row):
    row["actual"] = round(row["actual"], 2)
    row["target"] = round(row["target"], 2)
    row["variation"] = round(row["actual"] - row["target"], 2)
    row["variation_pct"] = round(row["variation"] / row["target"] * 100, 1) if row["target"] else None
    row["rpp"] = round(row["actual"] / row["passengers"], 2) if row["passengers"] else 0.0
    row["target_rpp"] = round(row["target"] / row["passengers"], 2) if row["passengers"] else None
    return row


def _month_rpp(connection):
    from routers.analytics import targets_for
    import calendar
    cache = {}

    def rpp(month):
        if month not in cache:
            y, m = int(month[:4]), int(month[5:7])
            last = calendar.monthrange(y, m)[1]
            cache[month] = targets_for(connection, f"{month}-01", f"{month}-{last:02d}")["target_rpp"]
        return cache[month]
    return rpp


def stats(connection, start, end, station=None, flight_number=None, trend_start=None, trend_end=None):
    """Time bands, flight-by-flight (number + time), passenger segments and the
    monthly trend by time band for [start, end]."""
    from routers.analytics import _live_condition
    conf = settings(connection)
    bands, segments = conf["bands"], conf["segments"]
    labels = {b["key"]: b["label"] for b in bands}
    labels[NO_TIME["key"]] = NO_TIME["label"]
    ranges = band_ranges(bands)
    live = _live_condition(connection)
    target_rpp = _month_rpp(connection)
    # 7.24: a route / time-band target set by Management wins over the month's RPP.
    import route_targets
    find = route_targets.resolver(connection)

    def collect(a, b):
        out = []
        for f in _flights(connection, a, b, station, flight_number, live):
            time = f["departure_time"] or f["first_sale"]
            f["time"] = time
            f["time_source"] = "scheduled" if f["departure_time"] else "first sale" if f["first_sale"] else None
            f["band"] = band_of(time, bands)
            found = find(f["flight_date"], route_targets.route_of(f["origin"], f["destination"]), f["band"])
            f["target"], _ = route_targets.flight_target(f["passengers"], target_rpp(f["flight_date"][:7]), found)
            out.append(f)
        return out

    flights = collect(start, end)
    by_band = {b["key"]: _blank(b["key"], b["label"]) for b in sorted(bands, key=lambda b: b["start"])}
    by_flight = {}
    for f in flights:
        if f["band"] not in by_band:
            by_band[f["band"]] = _blank(f["band"], labels.get(f["band"], f["band"]))
        key = (f["flight_number"], f["origin"], f["destination"], f["departure_time"] or f["band"])
        row = by_flight.setdefault(key, {**_blank(f["band"], labels.get(f["band"], f["band"])),
                                         "flight_number": f["flight_number"], "sector": f"{f['origin']}-{f['destination']}",
                                         "time": f["departure_time"], "times": set()})
        if f["time"]:
            row["times"].add(f["time"][:5])
        for r in (by_band[f["band"]], row):
            r["flights"] += 1
            r["passengers"] += int(f["passengers"] or 0)
            r["actual"] += float(f["revenue"] or 0)
            r["target"] += f["target"]
    band_rows = [_finish(r) for r in by_band.values() if r["flights"] or r["key"] != NO_TIME["key"]]
    for r in band_rows:
        r["range"] = ranges.get(r["key"])
    flight_rows = []
    for r in by_flight.values():
        times = sorted(r.pop("times"))
        r["time"] = r["time"] or (f"~{times[0]}" if times else None)
        flight_rows.append(_finish(r))
    flight_rows.sort(key=lambda r: (r["time"] or "99", r["flight_number"]))

    # Passenger segments, this period against the period of the same length before it.
    def seg_totals(a, b):
        ids = [f["id"] for f in collect(a, b)]
        totals = {}
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            for r in connection.execute(
                    f"""SELECT COALESCE(transaction_currency,'NPR') AS currency, SUM(npr_amount) AS revenue,
                               COUNT(DISTINCT order_ref) AS tx, SUM(quantity) AS units
                        FROM sales WHERE sale_type='NORMAL' AND flight_id IN ({','.join('?' * len(chunk))})
                        GROUP BY 1""", chunk):
                key = segment_of(r["currency"], segments)
                t = totals.setdefault(key, {"revenue": 0.0, "transactions": 0, "units": 0, "currencies": set()})
                t["revenue"] += float(r["revenue"] or 0)
                t["transactions"] += int(r["tx"] or 0)
                t["units"] += int(r["units"] or 0)
                t["currencies"].add(r["currency"])
        return totals

    d0, d1 = date.fromisoformat(start), date.fromisoformat(end)
    span = (d1 - d0).days + 1
    prev_end = d0 - timedelta(days=1)
    prev_start = prev_end - timedelta(days=span - 1)
    now, before = seg_totals(start, end), seg_totals(prev_start.isoformat(), prev_end.isoformat())
    total = sum(t["revenue"] for t in now.values())
    seg_rows = []
    for s in segments:
        t = now.get(s["key"], {"revenue": 0.0, "transactions": 0, "units": 0, "currencies": set()})
        p = before.get(s["key"], {"revenue": 0.0})
        seg_rows.append({
            "key": s["key"], "label": s["label"], "currencies": s["currencies"] or ["all others"],
            "seen_currencies": sorted(t["currencies"]),
            "revenue": round(t["revenue"], 2), "transactions": t["transactions"], "units": t["units"],
            "share": round(t["revenue"] / total * 100, 1) if total else 0.0,
            "avg_sale": round(t["revenue"] / t["transactions"], 2) if t["transactions"] else 0.0,
            "previous": round(p["revenue"], 2),
            "variation": round(t["revenue"] - p["revenue"], 2),
            "variation_pct": round((t["revenue"] - p["revenue"]) / p["revenue"] * 100, 1) if p["revenue"] else None,
        })

    # Monthly trend by time band.
    ts, te = trend_start or start, trend_end or end
    months = []
    y, m = int(ts[:4]), int(ts[5:7])
    while f"{y:04d}-{m:02d}" <= te[:7] and len(months) < 36:
        months.append(f"{y:04d}-{m:02d}")
        m += 1
        if m > 12:
            y, m = y + 1, 1
    cells = {(mo, b): _blank(b, labels.get(b, b)) for mo in months for b in by_band}
    for f in collect(ts, te):
        key = (f["flight_date"][:7], f["band"])
        if key not in cells:
            cells[key] = _blank(f["band"], labels.get(f["band"], f["band"]))
        c = cells[key]
        c["flights"] += 1
        c["passengers"] += int(f["passengers"] or 0)
        c["actual"] += float(f["revenue"] or 0)
        c["target"] += f["target"]
    # Leave out the empty months before the first flight and the months still to come.
    has = {mo for (mo, _), c in cells.items() if c["flights"]}
    today = date.today().isoformat()[:7]
    while months and months[0] not in has:
        months.pop(0)
    while months and months[-1] > today and months[-1] not in has:
        months.pop()
    band_keys = [k for k in by_band if k != NO_TIME["key"] or any(cells.get((mo, k), {}).get("flights") for mo in months)]
    trend = [{"month": mo, "bands": {b: _finish(dict(cells[(mo, b)])) for b in band_keys if (mo, b) in cells}} for mo in months]

    return {
        "from": start, "to": end, "bands": band_rows, "flights": flight_rows, "segments": seg_rows,
        "segment_previous": {"from": prev_start.isoformat(), "to": prev_end.isoformat()},
        "trend": trend, "trend_bands": [{"key": k, "label": labels.get(k, k)} for k in band_keys],
        "settings": {"bands": [{**b, "range": ranges[b["key"]]} for b in sorted(bands, key=lambda b: b["start"])],
                     "segments": segments},
        "untimed_flights": sum(1 for f in flights if not f["time"]),
        "first_sale_timed": sum(1 for f in flights if f["time_source"] == "first sale"),
    }
