"""7.18: everyday tools for every page — search, a user's saved views, and
export of any table to Excel or PDF."""

import json
import re
from datetime import datetime
from io import BytesIO

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import Response
from pydantic import BaseModel, Field

from database import CREW_ROLES, get_connection
from security import current_user, permissions_for

router = APIRouter(tags=["tools"])

PREF_SCHEMA = """
CREATE TABLE IF NOT EXISTS user_prefs (
    employee_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT,
    updated_at TEXT,
    PRIMARY KEY (employee_id, key)
);
"""
PREF_KEYS = {"start_page", "dashboard_filter", "compare_view", "language", "theme", "text_size", "logs_tab", "cash_filter"}


# ---------------------------------------------------------------- search -- #
@router.get("/search")
def search(q: str = Query(..., min_length=2, max_length=40), user: dict = Depends(current_user)):
    """Find a flight, crew member, product or user from anywhere in the app.
    Only what the signed-in role may open is returned."""
    perms = permissions_for(user["role"])
    needle = q.strip()
    like = f"%{needle.upper()}%"
    results = []
    connection = get_connection()
    try:
        if perms & {"sales_view", "inventory", "dashboard", "reports_view", "cash", "cash_view"}:
            rows = connection.execute(
                """SELECT id, flight_number, flight_date, origin, destination, status FROM flights
                   WHERE UPPER(flight_number) LIKE ? OR REPLACE(UPPER(flight_number),'-','') LIKE ?
                      OR origin=? OR destination=? OR flight_date=?
                   ORDER BY flight_date DESC LIMIT 8""",
                (like, like.replace("-", ""), needle.upper(), needle.upper(), needle)).fetchall()
            page = "crew" if "sales_view" in perms else ("cash" if perms & {"cash", "cash_view"} else "inventory")
            for r in rows:
                results.append({"type": "flight", "id": r["id"], "page": page,
                                "title": f"{r['flight_number']} · {r['origin']}→{r['destination']}",
                                "sub": f"{r['flight_date']} · {r['status']}"})
        if perms & {"logs", "crew_members", "groups"}:
            for r in connection.execute(
                    """SELECT id, name, crew_code, position FROM crew_members
                       WHERE UPPER(name) LIKE ? OR UPPER(crew_code) LIKE ? ORDER BY name LIMIT 6""", (like, like)):
                results.append({"type": "crew", "id": r["id"], "page": "logs" if "logs" in perms else "admin",
                                "title": r["name"], "sub": f"{r['crew_code']} · {r['position'] or 'Crew'}"})
        if perms & {"warehouse", "inventory"}:
            for r in connection.execute(
                    """SELECT p.id, p.product_name, p.product_code, COALESCE(m.quantity,0) AS qty FROM products p
                       LEFT JOIN main_inventory m ON m.product_id=p.id
                       WHERE UPPER(p.product_name) LIKE ? OR UPPER(p.product_code) LIKE ? ORDER BY p.product_name LIMIT 6""",
                    (like, like)):
                results.append({"type": "product", "id": r["id"], "page": "warehouse" if "warehouse" in perms else "inventory",
                                "title": r["product_name"], "sub": f"{r['product_code']} · {r['qty']} in the warehouse"})
        if "users" in perms:
            for r in connection.execute(
                    """SELECT id, employee_id, name, role FROM users
                       WHERE UPPER(employee_id) LIKE ? OR UPPER(name) LIKE ? OR UPPER(COALESCE(email,'')) LIKE ?
                       ORDER BY name LIMIT 6""", (like, like, like)):
                results.append({"type": "user", "id": r["id"], "page": "admin",
                                "title": f"{r['name']} ({r['employee_id']})", "sub": r["role"]})
    finally:
        connection.close()
    return {"q": needle, "results": results}


# ----------------------------------------------------------- preferences -- #
class PrefIn(BaseModel):
    key: str
    value: object = None


@router.get("/me/prefs")
def my_prefs(user: dict = Depends(current_user)):
    connection = get_connection()
    try:
        connection.executescript(PREF_SCHEMA)
        out = {}
        for r in connection.execute("SELECT key, value FROM user_prefs WHERE employee_id=?", (user["employee_id"],)):
            try:
                out[r["key"]] = json.loads(r["value"])
            except (TypeError, ValueError):
                out[r["key"]] = None
        return out
    finally:
        connection.close()


@router.put("/me/prefs")
def set_pref(data: PrefIn, user: dict = Depends(current_user)):
    if data.key not in PREF_KEYS:
        raise HTTPException(status_code=400, detail="Unknown setting.")
    text = json.dumps(data.value, ensure_ascii=False)
    if len(text) > 2000:
        raise HTTPException(status_code=400, detail="That setting is too large.")
    connection = get_connection()
    try:
        connection.executescript(PREF_SCHEMA)
        if data.value is None:
            connection.execute("DELETE FROM user_prefs WHERE employee_id=? AND key=?", (user["employee_id"], data.key))
        else:
            connection.execute(
                """INSERT INTO user_prefs(employee_id,key,value,updated_at) VALUES (?,?,?,?)
                   ON CONFLICT(employee_id,key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at""",
                (user["employee_id"], data.key, text, datetime.now().isoformat(timespec="seconds")))
        connection.commit()
    finally:
        connection.close()
    return my_prefs(user)


# ---------------------------------------------------------------- export -- #
Cell = str | int | float | None


class ExportIn(BaseModel):
    title: str = Field(min_length=1, max_length=120)
    format: str = Field(pattern="^(xlsx|pdf)$")
    columns: list[str] = Field(min_length=1, max_length=40)
    rows: list[list[Cell]] = Field(max_length=20000)
    subtitle: str | None = Field(default=None, max_length=200)


def _safe_name(title: str) -> str:
    return re.sub(r"[^A-Za-z0-9_-]+", "-", title).strip("-")[:60] or "export"


def _clean(value):
    """Text that starts like a formula is stored as text, so a spreadsheet
    never runs it (CSV/Excel injection)."""
    if isinstance(value, str) and value[:1] in ("=", "+", "-", "@") and not re.fullmatch(r"-?\d+(\.\d+)?", value):
        return "'" + value
    return value


@router.post("/export/table")
def export_table(data: ExportIn, user: dict = Depends(current_user)):
    """The table on screen as an Excel workbook or a PDF, exactly as shown."""
    stamp = datetime.now().strftime("%Y-%m-%d %H:%M")
    name = f"{_safe_name(data.title)}-{datetime.now():%Y%m%d-%H%M}"
    width = len(data.columns)
    rows = [[_clean(c) for c in (r + [None] * width)[:width]] for r in data.rows]
    if data.format == "xlsx":
        from openpyxl import Workbook
        from openpyxl.styles import Alignment, Font, PatternFill
        from openpyxl.utils import get_column_letter
        wb = Workbook()
        ws = wb.active
        ws.title = _safe_name(data.title)[:31] or "Export"
        ws.append([data.title])
        ws["A1"].font = Font(bold=True, size=14, color="0B4F8A")
        ws.append([f"{data.subtitle + ' · ' if data.subtitle else ''}Exported by {user['name']} on {stamp}"])
        ws["A2"].font = Font(italic=True, color="5B6778")
        ws.append([])
        ws.append(data.columns)
        for cell in ws[4]:
            cell.font = Font(bold=True, color="FFFFFF")
            cell.fill = PatternFill("solid", fgColor="0B4F8A")
            cell.alignment = Alignment(vertical="center", wrap_text=True)
        for r in rows:
            ws.append(r)
        ws.freeze_panes = "A5"
        for i, col in enumerate(data.columns, start=1):
            longest = max([len(str(col))] + [len(str(r[i - 1])) for r in rows[:500] if r[i - 1] is not None])
            ws.column_dimensions[get_column_letter(i)].width = min(48, max(10, longest + 2))
        buf = BytesIO()
        wb.save(buf)
        return Response(buf.getvalue(), media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                        headers={"Content-Disposition": f'attachment; filename="{name}.xlsx"'})
    from xml.sax.saxutils import escape
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4, landscape
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.lib.units import mm
    from reportlab.platypus import LongTable, Paragraph, SimpleDocTemplate, Spacer, TableStyle
    from menu_pdf import _font
    font, _ = _font()
    page = landscape(A4) if width > 5 else A4
    buf = BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=page, leftMargin=12 * mm, rightMargin=12 * mm, topMargin=12 * mm, bottomMargin=12 * mm,
                            title=data.title)
    cell = ParagraphStyle("c", fontName=font, fontSize=8 if width > 7 else 9, leading=10)
    head = ParagraphStyle("h", parent=cell, textColor=colors.white)
    p = lambda v, s=cell: Paragraph(escape("" if v is None else str(v)), s)  # noqa: E731
    table = LongTable([[p(c, head) for c in data.columns]] + [[p(v) for v in r] for r in rows], repeatRows=1)
    table.setStyle(TableStyle([
        ("BACKGROUND", (0, 0), (-1, 0), colors.HexColor("#0B4F8A")),
        ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, colors.HexColor("#F0F3F7")]),
        ("GRID", (0, 0), (-1, -1), 0.3, colors.HexColor("#C6CFDA")),
        ("VALIGN", (0, 0), (-1, -1), "TOP"),
    ]))
    title = ParagraphStyle("t", fontName=font, fontSize=15, leading=19, textColor=colors.HexColor("#0B4F8A"))
    meta = ParagraphStyle("m", fontName=font, fontSize=9, textColor=colors.HexColor("#5B6778"))
    doc.build([Paragraph(escape(data.title), title),
               Paragraph(escape(f"{data.subtitle + ' · ' if data.subtitle else ''}Himalaya Airlines OBS · exported by {user['name']} on {stamp}"), meta),
               Spacer(1, 6 * mm), table])
    return Response(buf.getvalue(), media_type="application/pdf",
                    headers={"Content-Disposition": f'attachment; filename="{name}.pdf"'})
