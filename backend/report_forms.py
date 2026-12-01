"""Definitions of the cabin report forms the crew complete after a sector.

Each form mirrors a controlled paper form from the airline's manuals, heading
for heading, so a printed copy and a screen copy carry the same information in
the same order. The schema is served to the client, which renders the form from
it; nothing about a form's layout is written into the application.

Field types the client renders:
    text      single line
    textarea  multi-line, `lines` gives the printed line count
    date      calendar entry
    time      clock entry
    check     one tick box
    checks    several tick boxes, any number may be ticked
    choice    several options, one may be chosen
    checklist tick boxes arranged under group headings
    rows      a fixed number of numbered rows with named columns
    note      static text reproduced from the form (distribution lines, etc.)

`prefill` names a value the system already knows, so the crew do not key it
again: flight_number, flight_date, sector, destination, origin, aircraft_type,
aircraft, staff_name, staff_no.
"""

# --------------------------------------------------------------------------- #
# Lost and Found — Cabin Safety Procedure Manual, Section 12, Appendix 12
# --------------------------------------------------------------------------- #
LOST_AND_FOUND = {
    "type": "LOST_AND_FOUND",
    "title": "Lost and Found",
    "manual": "Cabin Safety Procedure Manual",
    "manual_section": "Section 12",
    "appendix": "12.12 Appendix 12 Lost And Found",
    "form_code": "H9/CCD/L&F/19",
    "sections": [
        {
            "title": "Item(s) Description",
            "fields": [
                {
                    "type": "rows", "key": "items", "label": "Item(s) Description",
                    "columns": [{"key": "description", "label": "Item(s) Description"}],
                    "count": 4,
                },
            ],
        },
        {
            "title": "Found (Location): On-board",
            "fields": [
                {"type": "text", "key": "location_at_station", "label": "Location at Station"},
                {"type": "text", "key": "flight_no", "label": "Flight No.", "prefill": "flight_number"},
                {"type": "text", "key": "seat_no", "label": "Seat No."},
                {"type": "text", "key": "sector", "label": "Sector", "prefill": "sector"},
            ],
        },
        {
            "title": "Located by Department (Items found by)",
            "fields": [
                {"type": "text", "key": "located_department", "label": "Located by Department"},
                {"type": "text", "key": "located_staff_name", "label": "Staff Name"},
                {"type": "text", "key": "located_staff_no", "label": "Staff No."},
                {"type": "text", "key": "located_signature", "label": "Signature"},
            ],
        },
        {
            "title": "Handed over to Department",
            "fields": [
                {"type": "text", "key": "handed_department", "label": "Handed over to Department"},
                {"type": "text", "key": "handed_staff_name", "label": "Staff Name"},
                {"type": "text", "key": "handed_staff_no", "label": "Staff No."},
                {"type": "text", "key": "handed_signature", "label": "Signature"},
            ],
        },
        {
            "title": "Distribution",
            "fields": [
                {"type": "note", "text": "White: Aviation Security Department"},
                {"type": "note", "text": "Yellow: CCD"},
                {"type": "note", "text": "Blue: Ground Staff"},
            ],
        },
    ],
}

# --------------------------------------------------------------------------- #
# Cabin Safety Report — Cabin Crew Manual, Section 13, Appendix 8
# --------------------------------------------------------------------------- #
CABIN_SAFETY = {
    "type": "CABIN_SAFETY",
    "title": "Cabin Safety Report",
    "manual": "Cabin Crew Manual",
    "manual_section": "Section 13",
    "appendix": "13.8 Appendix 8 Cabin Safety Report",
    "form_code": "H9/CCD/CSR/08",
    "sections": [
        {
            "title": "Flight",
            "fields": [
                {"type": "text", "key": "flight_no", "label": "Flight No.", "prefill": "flight_number"},
                {"type": "date", "key": "date", "label": "Date", "prefill": "flight_date"},
                {"type": "text", "key": "sector", "label": "Sector", "prefill": "sector"},
                {"type": "text", "key": "purser", "label": "Purser"},
                {"type": "text", "key": "captain", "label": "Captain"},
                {"type": "text", "key": "ac_type", "label": "A / C Type", "prefill": "aircraft_type"},
                {"type": "text", "key": "ac_reg", "label": "A / C Reg", "prefill": "aircraft"},
            ],
        },
        {
            "title": "Phases of Flight",
            "description": "Please tick as appropriate",
            "fields": [
                {
                    "type": "checks", "key": "phase", "label": "Phases of Flight",
                    "options": ["Parked", "Pushed-back", "Taxi", "Take-off",
                                "Climb", "Cruise", "Descent", "Landing"],
                },
            ],
        },
        {
            "title": "Incident",
            "description": "Please tick as appropriate. * If applicable. # In case of injury",
            "fields": [
                {
                    "type": "checks", "key": "incident", "label": "Incident",
                    "options": ["Slide Deployment", "Smoking", "Electronic Devices",
                                "Crew Incapacitation", "Unruly Pax", "Baggage"],
                },
                {
                    "type": "checks", "key": "injury_flags", "label": "Crew / Pax Injury",
                    "options": ["Crew / Pax Injury", "* Crew Ceased Duty",
                                "* Medical Assistance on Arrival"],
                },
                {
                    "type": "choice", "key": "turbulence", "label": "Turbulence",
                    "options": ["Expected", "Unexpected"],
                },
                {
                    "type": "choice", "key": "seatbelt_sign_on",
                    "label": "Seat-belt sign was “ON”", "options": ["Yes", "No"],
                },
                {
                    "type": "choice", "key": "crew_told_to_be_seated",
                    "label": "Cabin crew were told to be seated", "options": ["Yes", "No"],
                },
                {
                    "type": "choice", "key": "severity", "label": "Severity",
                    "options": ["Mild", "Severe"],
                },
                {"type": "text", "key": "others_specify", "label": "Others Specify"},
            ],
        },
        {
            "title": "Place of Incident",
            "description": "Please tick as appropriate",
            "fields": [
                {
                    "type": "checks", "key": "place", "label": "Place of Incident",
                    "options": ["A/C Door", "Cabin", "Toilet", "Pax Seat",
                                "Aisle", "Galley", "O/H Bin", "Crew Seat"],
                },
            ],
        },
        {
            "title": "For Injuries",
            "description": "Please tick",
            "fields": [
                {
                    "type": "checks", "key": "injury_area", "label": "For Injuries",
                    "options": ["Head / Face / Body", "Arm / Elbow", "Hand / Finger",
                                "Leg / Ankle", "Foot / Toe"],
                },
            ],
        },
        {
            "title": "For Contacts",
            "fields": [
                {"type": "text", "key": "pax_name", "label": "Passenger"},
                {"type": "text", "key": "pax_passport_no", "label": "Passport No."},
                {"type": "text", "key": "pax_contact", "label": "Contact"},
                {"type": "textarea", "key": "pax_address", "label": "Address", "lines": 2},
                {"type": "text", "key": "crew_staff_no", "label": "Crew: Staff No."},
                {"type": "text", "key": "witness_contact", "label": "Witness: Contact"},
                {"type": "textarea", "key": "witness_address", "label": "Witness: Address", "lines": 2},
            ],
        },
        {
            "title": "Description of Incident",
            "fields": [
                {
                    "type": "textarea", "key": "description",
                    "label": "Description of Incident", "lines": 8,
                },
            ],
        },
        {
            "title": "Declaration",
            "fields": [
                {
                    "type": "choice", "key": "caan_mandatory",
                    "label": "CAAN Mandatory (MOR)", "options": ["Yes", "No"],
                },
                {"type": "text", "key": "purser_signature", "label": "Purser Signature"},
                {"type": "text", "key": "captain_signature", "label": "Captain Signature"},
            ],
        },
    ],
}

# --------------------------------------------------------------------------- #
# Voyage Report Details — Cabin Crew Manual, Section 13, Appendix 5
# --------------------------------------------------------------------------- #
VOYAGE_REPORT = {
    "type": "VOYAGE_REPORT",
    "title": "Voyage Report Details",
    "manual": "Cabin Crew Manual",
    "manual_section": "Section 13",
    "appendix": "13.5 Appendix 5 - Voyage Report Details",
    "form_code": "H9/CCD/VRD/05",
    "sections": [
        {
            "title": "Flight",
            "fields": [
                {"type": "text", "key": "flt_no", "label": "FLT NO", "prefill": "flight_number"},
                {"type": "text", "key": "destination", "label": "DESTINATION", "prefill": "destination"},
                {"type": "date", "key": "date", "label": "DATE", "prefill": "flight_date"},
                {"type": "text", "key": "purser_name", "label": "PURSER NAME"},
                {"type": "text", "key": "staff_no", "label": "STAFF NO"},
            ],
        },
        {
            "title": "Matters reported",
            "fields": [
                {
                    "type": "checks", "key": "matters", "label": "Matters",
                    "options": ["PASSENGER ISSUES", "CATERING", "GROUND HANDLING",
                                "ENGINEERING", "DUTY FREE", "OTHER MATTERS"],
                },
            ],
        },
        {
            "title": "Passengers Details",
            "fields": [
                {"type": "text", "key": "pax_name", "label": "PAX NAME"},
                {"type": "text", "key": "seat_number", "label": "SEAT NUMBER"},
                {"type": "text", "key": "ff_number", "label": "FF NUMBER"},
            ],
        },
        {
            "title": "Report",
            "fields": [
                {"type": "textarea", "key": "facts", "label": "FACTS", "lines": 8},
                {"type": "textarea", "key": "action", "label": "ACTION", "lines": 8},
                {"type": "textarea", "key": "result", "label": "RESULT", "lines": 8},
            ],
        },
        {
            "title": "Signatures",
            "fields": [
                {"type": "text", "key": "purser_signature", "label": "PURSER SIGNATURE"},
                {"type": "text", "key": "crew_name", "label": "CREW NAME"},
                {"type": "text", "key": "crew_staff_no", "label": "STAFF NO"},
                {
                    "type": "text", "key": "cabin_crew_signature",
                    "label": "CABIN CREW SIGNATURE (if mentioned)",
                },
            ],
        },
    ],
}

# --------------------------------------------------------------------------- #
# Aircraft Security Check List — Aircraft Operators Security Programme, App. J
# --------------------------------------------------------------------------- #
SECURITY_CHECK = {
    "type": "SECURITY_CHECK",
    "title": "Aircraft Security Check List",
    "manual": "Aircraft Operators Security Programme (Restricted)",
    "manual_section": "Appendix – J",
    "appendix": "Appendix – J  Aircraft Security Check, Check List",
    "form_code": "HA-ASD-J-111",
    "statement": ("This Aircraft has been searched in accordance with the requirement of "
                  "Himalaya Airlines Security Department"),
    "sections": [
        {
            "title": "Flight",
            "fields": [
                {"type": "text", "key": "flight_no", "label": "Flight No", "prefill": "flight_number"},
                {"type": "date", "key": "date", "label": "Date", "prefill": "flight_date"},
                {"type": "text", "key": "acft_reg", "label": "Acft. Reg", "prefill": "aircraft"},
                {"type": "text", "key": "inbound_from", "label": "Inbound From"},
                {"type": "text", "key": "station", "label": "Station", "prefill": "origin"},
                {"type": "text", "key": "destination", "label": "Destination", "prefill": "destination"},
                {"type": "time", "key": "start_time", "label": "Start Time"},
                {"type": "time", "key": "end_time", "label": "End Time"},
                {
                    "type": "note",
                    "text": ("PURSER must fill this form and provide it to the "
                             "Pilot-in-Command for his Signature"),
                },
            ],
        },
        {
            "title": "Areas searched",
            "fields": [
                {
                    "type": "checklist", "key": "checks", "label": "Areas searched",
                    "groups": [
                        {
                            "title": "AREA",
                            "items": [
                                "Flight Deck (if left unattended)",
                                "Floor Area",
                                "Seats, Life Jackets, Pockets",
                                "Underneath Seats",
                                "Storage Compartments",
                            ],
                        },
                        {
                            "title": "GALLEYS",
                            "items": [
                                "Waste Bins & Trash Compactors (Inside & Behind)",
                                "Storage Compartments and Cupboard",
                                "Sinks / Ovens / Chillers / Refrigerators",
                                "Service Equipment (Bun warmer, Coffee maker, Jugs, etc)",
                                "Jump seats & Surrounding area",
                            ],
                        },
                        {
                            "title": "PASSENGER CABIN",
                            "items": [
                                "Seat back (including tray tables and literature pockets)",
                                "Seats (including under seats and between window seats and fuselage)",
                                "Life jackets compartment",
                                "Overhead lockers",
                                "Closets, cupboards and storage compartments",
                                "Floor Area (including area between fuselage and window seats)",
                                "Coat storage and other storage compartments",
                                "Jump Seats (Including life jacket storage area)",
                                "Emergency Equipment Storage Area",
                            ],
                        },
                        {
                            "title": "LAVATORIES",
                            "items": [
                                "W/C Bowl",
                                "Under Sink",
                                "Storage Cabinets",
                                "Waste Bin (Inside & Behind)",
                            ],
                        },
                        {
                            "title": "CARGO HOLDS",
                            "items": [
                                "Cargo Holds checked by Ground Staff as confirmed by signature",
                            ],
                        },
                    ],
                },
            ],
        },
        {
            "title": "Signatures",
            "fields": [
                {"type": "text", "key": "purser_name", "label": "PURSER NAME"},
                {"type": "text", "key": "purser_signature", "label": "PURSER Signature"},
                {"type": "text", "key": "purser_staff_no", "label": "Staff No"},
                {"type": "text", "key": "pic_name", "label": "PIC's NAME"},
                {"type": "text", "key": "pic_signature", "label": "PIC's Signature"},
                {"type": "text", "key": "pic_staff_no", "label": "PIC's Staff No"},
            ],
        },
        {
            "title": "Distribution",
            "fields": [
                {
                    "type": "note",
                    "text": ("Cabin Crew uses the same Checklist for the Aircraft Security "
                             "Search in Case of In-Flight Bomb threat"),
                },
                {"type": "note", "text": "1. White – Pilot in Command"},
                {"type": "note", "text": "2. Yellow - Cabin Crew"},
                {"type": "note", "text": "3. Blue - Ground Operation"},
            ],
        },
    ],
}

# Order is the order the crew work through them after a sector.
BUILTIN_FORMS = [SECURITY_CHECK, CABIN_SAFETY, VOYAGE_REPORT, LOST_AND_FOUND]
# Kept for older imports: the four built-in forms.
REPORT_FORMS = BUILTIN_FORMS


# --------------------------------------------------------------------------- #
# 7.21: the form library. Every form the crew may fill is a row in
# report_form_library: the four built-in forms above, the appendices of the
# Cabin Crew Manual (Section 13), and forms the administrator adds. The
# administrator switches each one on or off for the crew, marks whether it is
# needed for every sector, replaces its document (PDF), edits its fields, or
# removes it. Reports already filed keep their form.
# --------------------------------------------------------------------------- #
import json as _json
import threading as _threading
import time as _time
from pathlib import Path as _Path

LIBRARY_DIR = _Path(__file__).resolve().parent / "form_library"
FIELD_TYPES = {"text", "textarea", "date", "time", "check", "checks", "choice", "checklist", "rows", "grid", "note"}

LIBRARY_SCHEMA = """
CREATE TABLE IF NOT EXISTS report_form_library (
    type TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    form_code TEXT,
    manual TEXT,
    appendix TEXT,
    appendix_no INTEGER,
    category TEXT NOT NULL DEFAULT 'Other',
    definition TEXT,
    builtin INTEGER NOT NULL DEFAULT 0,
    reference INTEGER NOT NULL DEFAULT 0,
    enabled INTEGER NOT NULL DEFAULT 0,
    required INTEGER NOT NULL DEFAULT 0,
    archived INTEGER NOT NULL DEFAULT 0,
    sort INTEGER NOT NULL DEFAULT 0,
    pdf_file TEXT,
    pdf_name TEXT,
    updated_by TEXT,
    updated_at TEXT
);
"""

_cache = {"at": 0.0, "rows": None}
_lock = _threading.Lock()
CACHE_SECONDS = 20


def invalidate_forms():
    with _lock:
        _cache["rows"] = None


def initialize_form_library(connection):
    """Creates the library and adds what is not there yet: the built-in forms
    (switched on as before) and the appendices of the manual (switched off)."""
    connection.executescript(LIBRARY_SCHEMA)
    have = {r[0] for r in connection.execute("SELECT type FROM report_form_library")}
    # The built-in forms keep the on/off choice made before 7.21.
    chosen = None
    try:
        row = connection.execute("SELECT value FROM app_settings WHERE key=?", (CREW_FORMS_KEY,)).fetchone()
        if row and row[0]:
            chosen = set(_json.loads(row[0]))
    except Exception:  # noqa: BLE001
        chosen = None
    seed = {}
    try:
        seed = _json.loads((LIBRARY_DIR / "appendices.json").read_text(encoding="utf-8"))
    except Exception:  # noqa: BLE001 - the library still works without the seed
        seed = {"forms": [], "builtin": []}
    pdf_for = {b["type"]: b for b in seed.get("builtin", [])}
    for i, form in enumerate(BUILTIN_FORMS):
        if form["type"] in have:
            continue
        b = pdf_for.get(form["type"], {})
        on = 1 if chosen is None or form["type"] in chosen else 0
        connection.execute(
            """INSERT INTO report_form_library(type,title,form_code,manual,appendix,appendix_no,category,definition,builtin,
                   reference,enabled,required,sort,pdf_file,pdf_name) VALUES (?,?,?,?,?,?,?,?,1,0,?,1,?,?,?)""",
            (form["type"], form["title"], form["form_code"], form.get("manual"), form.get("appendix"), b.get("appendix_no"),
             "Flight operations", None, on, i, ("seed:" + b["pdf"]) if b.get("pdf") else None,
             f"{form['title']}.pdf" if b.get("pdf") else None))
    for i, form in enumerate(seed.get("forms", [])):
        if form["type"] in have:
            continue
        definition = {k: form[k] for k in ("sections", "statement") if k in form}
        connection.execute(
            """INSERT INTO report_form_library(type,title,form_code,manual,appendix,appendix_no,category,definition,builtin,
                   reference,enabled,required,sort,pdf_file,pdf_name) VALUES (?,?,?,?,?,?,?,?,0,?,0,0,?,?,?)""",
            (form["type"], form["title"], form.get("form_code"), form.get("manual"), form.get("appendix"),
             form.get("appendix_no"), form.get("category") or "Other", _json.dumps(definition, ensure_ascii=False),
             1 if form.get("reference") else 0, 100 + int(form.get("appendix_no") or i),
             ("seed:" + form["pdf"]) if form.get("pdf") else None, f"{form['title']}.pdf" if form.get("pdf") else None))
    connection.commit()
    invalidate_forms()


def _rows():
    with _lock:
        if _cache["rows"] is not None and _time.time() - _cache["at"] < CACHE_SECONDS:
            return _cache["rows"]
    from database import get_connection
    connection = get_connection()
    try:
        try:
            rows = [dict(r) for r in connection.execute("SELECT * FROM report_form_library ORDER BY sort, appendix_no, title")]
        except Exception:  # noqa: BLE001 - library not created yet (very first start)
            initialize_form_library(connection)
            rows = [dict(r) for r in connection.execute("SELECT * FROM report_form_library ORDER BY sort, appendix_no, title")]
    finally:
        connection.close()
    builtin = {f["type"]: f for f in BUILTIN_FORMS}
    out = []
    for r in rows:
        base = builtin.get(r["type"])
        definition = None
        if r["definition"]:
            try:
                definition = _json.loads(r["definition"])
            except ValueError:
                definition = None
        form = dict(base) if base else {"type": r["type"], "sections": []}
        if definition:
            form.update(definition)
        form.update({
            "type": r["type"], "title": r["title"], "form_code": r["form_code"] or form.get("form_code") or "",
            "manual": r["manual"] or form.get("manual") or "", "appendix": r["appendix"] or form.get("appendix") or "",
            "appendix_no": r["appendix_no"], "category": r["category"], "builtin": bool(r["builtin"]),
            "reference": bool(r["reference"]), "enabled": bool(r["enabled"]), "required": bool(r["required"]),
            "archived": bool(r["archived"]), "sort": r["sort"], "has_pdf": bool(r["pdf_file"]), "pdf_name": r["pdf_name"],
            "pdf_file": r["pdf_file"], "updated_by": r["updated_by"], "updated_at": r["updated_at"],
        })
        form.setdefault("sections", [])
        out.append(form)
    with _lock:
        _cache["rows"], _cache["at"] = out, _time.time()
    return out


def public_form(form):
    return {k: v for k, v in form.items() if k != "pdf_file"}


def all_forms(include_archived=False):
    return [f for f in _rows() if include_archived or not f["archived"]]


def all_types():
    """Every form type a report may have (also removed forms, for old reports)."""
    return [f["type"] for f in _rows()]


def form_for(report_type: str):
    wanted = (report_type or "").strip().upper()
    for f in _rows():
        if f["type"] == wanted:
            return f
    return None


def field_index(report_type: str):
    """Every field of a form, keyed by its key, for validating a submission."""
    form = form_for(report_type)
    if not form:
        return {}
    index = {}
    for section in form["sections"]:
        for field in section["fields"]:
            if field["type"] != "note" and field.get("key"):
                index[field["key"]] = field
    return index


# --------------------------------------------------------------------------- #
# Which forms the crew see (7.13, 7.21)
# --------------------------------------------------------------------------- #
CREW_FORMS_KEY = "crew_report_types"


def enabled_report_types(connection=None) -> list[str]:
    """The forms switched on for the crew that are filled in (not documents)."""
    return [f["type"] for f in all_forms() if f["enabled"] and not f["reference"]]


def visible_forms(connection=None) -> list[dict]:
    """Everything switched on for the crew, documents included."""
    return [f for f in all_forms() if f["enabled"]]


def required_report_types(connection=None) -> list[str]:
    """The forms every sector needs before it counts as "all forms handled"."""
    return [f["type"] for f in all_forms() if f["enabled"] and f["required"] and not f["reference"]]


def set_enabled_report_types(connection, types: list[str], by: str) -> list[str]:
    from datetime import datetime
    now = datetime.now().replace(microsecond=0).isoformat()
    wanted = {t.strip().upper() for t in types}
    for f in all_forms():
        on = 1 if f["type"] in wanted else 0
        if bool(on) != f["enabled"]:
            connection.execute("UPDATE report_form_library SET enabled=?, updated_by=?, updated_at=? WHERE type=?",
                               (on, by, now, f["type"]))
    connection.commit()
    invalidate_forms()
    return enabled_report_types()


# Built-in type list, kept for older imports.
REPORT_TYPES = [form["type"] for form in BUILTIN_FORMS]
FORMS_BY_TYPE = {form["type"]: form for form in BUILTIN_FORMS}


def validate_definition(sections) -> list:
    """An administrator's edited form: known field types, unique keys."""
    import re
    if not isinstance(sections, list) or len(sections) > 60:
        raise ValueError("The form needs a list of sections.")
    keys = set()
    out = []
    for s in sections:
        if not isinstance(s, dict):
            raise ValueError("Each section needs a title and fields.")
        fields = []
        for f in (s.get("fields") or [])[:200]:
            kind = str(f.get("type") or "text")
            if kind not in FIELD_TYPES:
                raise ValueError(f"Unknown field type: {kind}.")
            item = {"type": kind}
            if kind == "note":
                item["text"] = str(f.get("text") or "")[:2000]
                fields.append(item)
                continue
            label = str(f.get("label") or "").strip()[:300] or "Field"
            key = re.sub(r"[^a-z0-9_]+", "_", str(f.get("key") or label).lower()).strip("_")[:40] or "field"
            base, n = key, 2
            while key in keys:
                key, n = f"{base}_{n}", n + 1
            keys.add(key)
            item.update({"key": key, "label": label})
            if f.get("prefill"):
                item["prefill"] = str(f["prefill"])[:40]
            if kind == "textarea":
                item["lines"] = max(1, min(20, int(f.get("lines") or 4)))
            if kind in ("checks", "choice"):
                item["options"] = [str(o)[:200] for o in (f.get("options") or []) if str(o).strip()][:60] or ["Yes", "No"]
            if kind == "checklist":
                item["groups"] = [{"title": str(g.get("title") or "")[:200],
                                   "items": [str(i)[:400] for i in (g.get("items") or []) if str(i).strip()][:300]}
                                  for g in (f.get("groups") or [])][:40]
            if kind in ("rows", "grid"):
                cols = []
                for c in (f.get("columns") or [])[:12]:
                    col = {"key": re.sub(r"[^a-z0-9_]+", "_", str(c.get("key") or c.get("label") or "col").lower()).strip("_")[:30] or "col",
                           "label": str(c.get("label") or "")[:120]}
                    if c.get("options"):
                        col["options"] = [str(o)[:60] for o in c["options"] if str(o).strip()][:20]
                    cols.append(col)
                item["columns"] = cols or [{"key": "value", "label": "Value"}]
            if kind == "rows":
                item["count"] = max(1, min(60, int(f.get("count") or 5)))
            if kind == "grid":
                item["groups"] = [{"title": str(g.get("title") or "")[:200],
                                   "items": [str(i)[:400] for i in (g.get("items") or []) if str(i).strip()][:300]}
                                  for g in (f.get("groups") or [])][:40]
            fields.append(item)
        out.append({"title": str(s.get("title") or "").strip()[:200] or "Section", "fields": fields,
                    **({"description": str(s["description"])[:500]} if s.get("description") else {})})
    return out


def draft_from_text(text: str) -> list:
    """A first set of fields from a form's text (an uploaded PDF): every
    "Label:" or "Label ____" becomes a field; the administrator then checks it."""
    import re
    fields, seen = [], set()
    for raw in text.splitlines():
        line = re.sub(r"\s{2,}", "  ", raw.strip())
        if not line or len(line) > 160:
            continue
        for part in re.split(r"\s{2,}", line):
            m = re.match(r"^([A-Za-z][A-Za-z0-9 ./&'’()#-]{1,60}?)\s*(?::|_{3,}|\.{4,}|…{2,})", part)
            if not m:
                continue
            label = m.group(1).strip(" .-")
            low = label.lower()
            if low in seen or low in ("page no", "issue", "rev", "date of issue"):
                continue
            seen.add(low)
            kind = "date" if "date" in low else ("time" if "time" in low else "text")
            if any(w in low for w in ("details", "description", "remarks", "comments", "action", "facts", "address")):
                kind = "textarea"
            fields.append({"type": kind, "label": label})
    if not fields:
        fields = [{"type": "textarea", "label": "Details", "lines": 6}]
    fields.append({"type": "textarea", "label": "Remarks", "lines": 3})
    return validate_definition([{"title": "Form", "fields": fields}])
