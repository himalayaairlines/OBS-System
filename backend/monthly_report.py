"""7.24: the monthly management report, as a PDF, e-mailed to the board.

Once a month (from the 1st, for the month before) the worker builds the
report and queues it, with the PDF attached, to every active Management and
administrator account that has an e-mail address. It goes once per month;
if e-mail is not set up yet it waits until it is. Management can also
download it for any month, or send it again, from the CEO view.

Contents: revenue against budget, passengers and revenue per passenger against
target, margin and commission; year to date and the year-end forecast;
routes, products and top sellers; cash differences, stock, expiring batches,
stock returns and supplier performance; the problems to act on.
"""

import calendar
import uuid
from datetime import date, datetime, timedelta, timezone
from io import BytesIO

RECIPIENT_ROLES = ("management", "admin")


def initialize(connection):
    connection.execute(
        """CREATE TABLE IF NOT EXISTS monthly_reports (
               month TEXT PRIMARY KEY, sent_at TEXT, recipients TEXT, sent_by TEXT)""")


def previous_month(today=None):
    today = today or date.today()
    first = today.replace(day=1)
    return (first - timedelta(days=1)).isoformat()[:7]


def recipients(connection):
    marks = ",".join("?" * len(RECIPIENT_ROLES))
    return [dict(r) for r in connection.execute(
        f"""SELECT id, name, email FROM users WHERE active=1 AND role IN ({marks})
            AND email IS NOT NULL AND TRIM(email) <> '' ORDER BY name""", RECIPIENT_ROLES)]


def data(connection, month):
    from routers.analytics import period_stats
    from routers.executive import problems
    from routers.planning import _budget_rows, _forecast
    y, m = int(month[:4]), int(month[5:7])
    start, end = f"{month}-01", f"{month}-{calendar.monthrange(y, m)[1]:02d}"
    st = period_stats(connection, start, end, with_bands=False)
    rows = _budget_rows(connection, y)
    mrow = next(r for r in rows if r["month"] == month)
    budget = mrow["budget"]["revenue"]
    ytd_rows = [r for r in rows if r["month"] <= month]
    ytd_rev = sum((r["actual"] or {}).get("revenue", 0) for r in ytd_rows)
    ytd_budget = sum(r["budget"]["revenue"] or 0 for r in ytd_rows)
    fc = {line["key"]: line for line in _forecast(rows)["lines"]}
    cash_open = connection.execute(
        """SELECT COUNT(*) FROM cash_alerts a JOIN flights f ON f.id=a.flight_id
           WHERE a.closed_at IS NULL AND f.flight_date BETWEEN ? AND ?""", (start, end)).fetchone()[0]
    stock = connection.execute(
        """SELECT COUNT(*) AS products, COALESCE(SUM(COALESCE(m.quantity,0) * COALESCE(p.cost,0)),0) AS value,
                  SUM(CASE WHEN COALESCE(m.quantity,0)=0 THEN 1 ELSE 0 END) AS out_of_stock,
                  SUM(CASE WHEN COALESCE(m.quantity,0)>0 AND COALESCE(m.quantity,0)<=p.reorder_level THEN 1 ELSE 0 END) AS low
           FROM products p LEFT JOIN main_inventory m ON m.product_id=p.id WHERE p.active=1""").fetchone()
    import batches
    expiring = batches.expiring(connection)
    returns = connection.execute(
        """SELECT COUNT(*) AS total, SUM(CASE WHEN r.status='APPROVED' THEN 1 ELSE 0 END) AS approved,
                  SUM(CASE WHEN r.status='PENDING' THEN 1 ELSE 0 END) AS pending
           FROM reconciliations r JOIN flights f ON f.id=r.flight_id WHERE f.flight_date BETWEEN ? AND ?""", (start, end)).fetchone()
    import suppliers
    sups = [s for s in suppliers.suppliers(connection) if s["performance"]["orders"]]
    month_view = {"pace_achievement": round(st["revenue"] / budget * 100, 1) if budget else None,
                  "gap": round(st["revenue"] - budget, 2) if budget else None}
    return {
        "month": month, "label": f"{calendar.month_name[m]} {y}", "stats": st, "budget": budget,
        "achievement": month_view["pace_achievement"], "gap": month_view["gap"],
        "ytd_revenue": round(ytd_rev, 2), "ytd_budget": round(ytd_budget, 2),
        "forecast": fc["revenue"]["budget_plan"], "forecast_budget": fc["revenue"]["budget"],
        "contribution_forecast": fc["contribution"]["budget_plan"],
        "cash_open": cash_open, "stock": dict(stock), "expiring": expiring,
        "returns": dict(returns), "suppliers": sups,
        "problems": problems(connection, date.today(), {"pace_achievement": None}),
    }


def pdf(connection, month) -> bytes:
    from xml.sax.saxutils import escape
    from reportlab.lib import colors
    from reportlab.lib.pagesizes import A4
    from reportlab.lib.styles import ParagraphStyle
    from reportlab.lib.units import mm
    from reportlab.platypus import Paragraph, SimpleDocTemplate, Spacer, Table, TableStyle
    from menu_pdf import _font
    d = data(connection, month)
    st = d["stats"]
    font, _ = _font()
    blue = colors.HexColor("#0B4F8A")
    buf = BytesIO()
    doc = SimpleDocTemplate(buf, pagesize=A4, leftMargin=16 * mm, rightMargin=16 * mm, topMargin=14 * mm, bottomMargin=14 * mm,
                            title=f"OBS management report {d['label']}")
    base = ParagraphStyle("b", fontName=font, fontSize=9.5, leading=12.5)
    small = ParagraphStyle("s", parent=base, fontSize=8.5, textColor=colors.HexColor("#5B6778"))
    h1 = ParagraphStyle("h1", parent=base, fontSize=17, leading=21, textColor=blue)
    h2 = ParagraphStyle("h2", parent=base, fontSize=12, leading=15, textColor=blue, spaceBefore=10, spaceAfter=4)
    white = ParagraphStyle("w", parent=base, textColor=colors.white)
    P = lambda v, s=base: Paragraph(escape("" if v is None else str(v)), s)  # noqa: E731
    npr = lambda v: "-" if v is None else f"NPR {float(v):,.0f}"  # noqa: E731
    pct = lambda v: "-" if v is None else f"{v}%"  # noqa: E731

    def table(head, rows, widths):
        t = Table([[P(h, white) for h in head]] + [[P(c) for c in r] for r in rows], colWidths=[w * mm for w in widths], repeatRows=1)
        t.setStyle(TableStyle([("BACKGROUND", (0, 0), (-1, 0), blue), ("GRID", (0, 0), (-1, -1), 0.4, colors.HexColor("#C9D2DE")),
                               ("ROWBACKGROUNDS", (0, 1), (-1, -1), [colors.white, colors.HexColor("#F0F3F7")]),
                               ("VALIGN", (0, 0), (-1, -1), "MIDDLE")]))
        return t

    story = [P("Himalaya Airlines · Onboard Sales (OBS)", small), P(f"Management report · {d['label']}", h1),
             P(f"Generated {datetime.now().strftime('%Y-%m-%d %H:%M')}", small), Spacer(1, 6)]
    story += [P("Headline", h2), table(["Measure", "Actual", "Budget / target", "Achieved"], [
        ["Revenue", npr(st["revenue"]), npr(d["budget"]), pct(d["achievement"])],
        ["Passengers", f"{st['passengers']:,}", "", ""],
        ["Revenue per passenger", npr(st["rpp"]), npr(st["target_rpp"]), pct(st["achievement"]) if st["passengers"] else "-"],
        ["Flights", st["flights"], "", ""],
        ["Gross margin (revenue less cost of goods)", npr(st["margin"]), "", ""],
        ["Crew commission", npr(st["commission"]), "", ""],
        ["Year to date", npr(d["ytd_revenue"]), npr(d["ytd_budget"]),
         pct(round(d["ytd_revenue"] / d["ytd_budget"] * 100, 1)) if d["ytd_budget"] else "-"],
        ["Year-end forecast", npr(d["forecast"]), npr(d["forecast_budget"]),
         pct(round(d["forecast"] / d["forecast_budget"] * 100, 1)) if d["forecast_budget"] else "-"],
    ], [72, 36, 36, 34])]
    if d["problems"]:
        story += [P("To act on", h2)] + [P(f"• {p['title']}. {p['detail']}") for p in d["problems"][:6]]
    if st["stations"]:
        story += [P("Routes", h2), table(["Route", "Flights", "Passengers", "Revenue", "Per passenger"],
                  [[s["route"], s["flights"], f"{s['passengers']:,}", npr(s["revenue"]), npr(s["rpp"])] for s in st["stations"][:10]],
                  [52, 22, 30, 38, 36])]
    if st["products"]:
        story += [P("Best-selling products", h2), table(["Product", "Units", "Revenue"],
                  [[p["name"], p["units"], npr(p["revenue"])] for p in st["products"][:10]], [100, 30, 48])]
    if st["crew"]:
        story += [P("Top sellers (crew)", h2), table(["Crew member", "Flights", "Revenue"],
                  [[f"{c['name']} ({c['crew_code']})", c["flights"], npr(c["revenue"])] for c in st["crew"][:5]], [100, 30, 48])]
    s = d["stock"]
    story += [P("Cash, stock and returns", h2), table(["Item", "Figure"], [
        ["Cash sheets with an open difference (this month's flights)", d["cash_open"]],
        ["Stock value in the warehouse", npr(s["value"])],
        ["Products out of stock / at or below reorder level", f"{int(s['out_of_stock'] or 0)} / {int(s['low'] or 0)}"],
        ["Batches expired or expiring within 30 days", len(d["expiring"])],
        ["Stock returns (approved / waiting)", f"{int(d['returns']['approved'] or 0)} / {int(d['returns']['pending'] or 0)}"],
    ], [130, 48])]
    if d["suppliers"]:
        story += [P("Suppliers", h2), table(["Supplier", "Orders", "On time", "Delivered", "Damaged pcs"],
                  [[x["name"], x["performance"]["orders"], pct(x["performance"]["on_time_pct"]),
                    pct(x["performance"]["fill_rate_pct"]), x["performance"]["damaged_units"]] for x in d["suppliers"]],
                  [64, 24, 28, 30, 32])]
    story += [Spacer(1, 10), P("Figures from the OBS system. Revenue per passenger uses the passenger counts entered for each sector.", small)]
    doc.build(story)
    return buf.getvalue()


def send(connection, month, who="SYSTEM"):
    """Queue the report to every Management / administrator address. Returns the recipients' e-mails."""
    import mailer
    initialize(connection)
    cfg = mailer.load_smtp(connection)
    if not (cfg.get("enabled") and cfg.get("host") and cfg.get("sender_email")):
        raise RuntimeError("E-mail is not set up (SMTP Settings).")
    people = recipients(connection)
    if not people:
        raise RuntimeError("No Management or administrator account has an e-mail address.")
    content = pdf(connection, month)
    label = f"{calendar.month_name[int(month[5:7])]} {month[:4]}"
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    for person in people:
        text = (f"Dear {person['name']},\n\nAttached is the OBS management report for {label}.\n\n"
                "Regards,\nHimalaya Airlines · Onboard Sales")
        html_body = (f"<p>Dear {person['name']},</p><p>Attached is the OBS management report for <b>{label}</b>: "
                     "revenue against budget, routes, products, cash, stock, returns and suppliers.</p>"
                     "<p>Regards,<br>Himalaya Airlines · Onboard Sales</p>")
        job = connection.execute(
            """INSERT INTO notification_jobs
               (idempotency_key,kind,user_id,recipient_email,recipient_name,subject,body_text,body_html,
                status,max_attempts,next_attempt_at,created_by,created_at)
               VALUES (?,'DIGEST',?,?,?,?,?,?,'PENDING',6,?,?,?)""",
            (f"MONTHLY:{month}:{person['id']}:{uuid.uuid4()}", person["id"], person["email"], person["name"],
             f"OBS management report {label}", text, html_body, now, who, now)).lastrowid
        connection.execute("INSERT INTO notification_attachments(job_id,filename,mime,content) VALUES (?,?,?,?)",
                           (job, f"OBS-management-report-{month}.pdf", "application/pdf", content))
    emails = [p["email"] for p in people]
    connection.execute(
        """INSERT INTO monthly_reports(month,sent_at,recipients,sent_by) VALUES (?,?,?,?)
           ON CONFLICT(month) DO UPDATE SET sent_at=excluded.sent_at, recipients=excluded.recipients, sent_by=excluded.sent_by""",
        (month, now, ", ".join(emails), who))
    return emails


def send_due(connection, today=None):
    """Called by the worker: last month's report, once, when e-mail is ready.
    OBS_MONTHLY_REPORT=0 turns the automatic sending off (the tests do)."""
    import os
    if os.getenv("OBS_MONTHLY_REPORT", "1").strip() == "0":
        return None
    initialize(connection)
    month = previous_month(today)
    if connection.execute("SELECT 1 FROM monthly_reports WHERE month=?", (month,)).fetchone():
        return None
    try:
        sent = send(connection, month)
    except RuntimeError:
        return None          # e-mail not set up or nobody to send to: try again next cycle
    connection.commit()
    return {"month": month, "to": sent}
