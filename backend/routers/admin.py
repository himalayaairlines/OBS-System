"""Admin: login accounts (Users & Access) plus the roster of crew people used to build groups.

Accounts are normally created by invitation: the administrator enters the
person's name, e-mail and role, and the person chooses a password from a
one-time e-mailed link. Shared OBS iPad accounts, which have no mailbox, can
still be created with a password set directly.
"""

from datetime import datetime, timedelta, timezone
from pathlib import Path
import re
import secrets
import sqlite3

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile
from fastapi.responses import FileResponse
from pydantic import BaseModel, Field

import account_mail
from auth_schema import UNUSABLE_PASSWORD
from crew_seed import CREW_POSITIONS
from database import DB_PATH, ROLES, get_connection
from comms_core import EMAIL_RE
from paging import MAX_PAGE_SIZE
from security import (
    auth_setting, current_user, hash_password, log_action, now_iso, password_problems,
    revoke_user_sessions, session_alive, requires, utc_text,
)

router = APIRouter(tags=["admin"])

STATUSES = ("ACTIVE", "INVITED", "UNVERIFIED", "LOCKED", "DISABLED")


def _utc():
    return datetime.now(timezone.utc).replace(microsecond=0)


def _iso(dt):
    return dt.strftime("%Y-%m-%dT%H:%M:%SZ")


def _parse(value):
    if not value:
        return None
    dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


class UserCreate(BaseModel):
    """A shared device account without a mailbox: the password is set here."""
    employee_id: str = Field(min_length=1, max_length=40)
    name: str = Field(min_length=1, max_length=120)
    password: str = Field(max_length=256)
    role: str
    email: str | None = Field(default=None, max_length=254)


class UserInvite(BaseModel):
    employee_id: str = Field(min_length=1, max_length=40)
    name: str = Field(min_length=1, max_length=120)
    email: str = Field(min_length=3, max_length=254)
    role: str
    two_factor: bool = False


class UserUpdate(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    role: str
    active: bool = True
    password: str | None = Field(default=None, max_length=256)
    # Omitted keeps the stored address; an empty string clears it.
    email: str | None = Field(default=None, max_length=254)
    two_factor: bool | None = None
    # With a new password: make the owner choose their own at next sign-in.
    # Omitted: yes for personal accounts, no for shared crew devices.
    require_change: bool | None = None


# Shared cabin devices: the administrator sets and keeps their password.
# 7.18: a crew member's own login ("crew") is personal, so it is not one.
SHARED_DEVICE_ROLES = ("crew_supervisor",)


class TwoFactorIn(BaseModel):
    enabled: bool


class CrewMemberIn(BaseModel):
    crew_code: str
    name: str
    position: str = "Cabin Crew"
    active: bool = True


class LockIn(BaseModel):
    reason: str | None = Field(default=None, max_length=300)


def _clean_email(value: str | None) -> str | None:
    value = (value or "").strip().lower()
    if not value:
        return None
    if not EMAIL_RE.match(value):
        raise HTTPException(status_code=400, detail="Enter a valid email address.")
    return value


def _email_free(connection, email, user_id=None):
    if email and connection.execute("SELECT 1 FROM users WHERE lower(email)=? AND id<>?",
                                    (email, user_id or -1)).fetchone():
        raise HTTPException(status_code=400, detail="Another account already uses that e-mail address.")


def account_status(row, lock_minutes: int, now=None) -> str:
    now = now or _utc()
    if not row["active"] and row["password"] != UNUSABLE_PASSWORD:
        return "DISABLED"
    if row["password"] == UNUSABLE_PASSWORD:
        return "INVITED" if row["active"] else "DISABLED"
    if row["locked_at"]:
        if row["lock_reason"] == "ADMIN":
            return "LOCKED"
        locked = _parse(row["locked_at"])
        if locked and now - locked < timedelta(minutes=lock_minutes):
            return "LOCKED"
    if row["email"] and not row["email_verified"]:
        return "UNVERIFIED"
    return "ACTIVE"


def _user_rows(connection):
    lock_minutes = int(auth_setting(connection, "lockout_minutes", "15"))
    now = _utc()
    sessions: dict[int, int] = {}
    for s in connection.execute("SELECT * FROM user_sessions WHERE revoked_at IS NULL").fetchall():
        if session_alive(s, now):
            sessions[s["user_id"]] = sessions.get(s["user_id"], 0) + 1
    out = []
    for r in connection.execute("SELECT * FROM users ORDER BY role, employee_id").fetchall():
        out.append({
            "id": r["id"], "employee_id": r["employee_id"], "name": r["name"], "role": r["role"],
            "email": r["email"], "active": bool(r["active"]), "created_at": utc_text(r["created_at"]),
            "status": account_status(r, lock_minutes, now), "email_verified": bool(r["email_verified"]),
            "two_factor": bool(r["two_factor"]), "last_login_at": utc_text(r["last_login_at"]),
            "last_login_ip": r["last_login_ip"], "sessions": sessions.get(r["id"], 0),
            "failed_attempts": r["failed_attempts"], "locked_at": utc_text(r["locked_at"]), "lock_reason": r["lock_reason"],
            "must_change_password": bool(r["must_change_password"]), "is_demo": bool(r["is_demo"]),
            "invited_at": utc_text(r["invited_at"]), "password_changed_at": utc_text(r["password_changed_at"]),
        })
    return out


def _one(connection, user_id):
    row = connection.execute("SELECT * FROM users WHERE id=?", (user_id,)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="User not found.")
    return dict(row)


def _view(user_id):
    connection = get_connection()
    try:
        return next(u for u in _user_rows(connection) if u["id"] == user_id)
    finally:
        connection.close()


def _last_admin_guard(connection, existing, new_role=None, new_active=True):
    if existing["role"] == "admin" and (new_role not in (None, "admin") or not new_active):
        remaining = connection.execute(
            "SELECT COUNT(*) c FROM users WHERE role='admin' AND active=1 AND id<>? AND password<>?",
            (existing["id"], UNUSABLE_PASSWORD)).fetchone()["c"]
        if remaining == 0:
            raise HTTPException(status_code=400, detail="At least one active administrator is required.")


def _check_two_factor(connection, email):
    if not email:
        raise HTTPException(status_code=400, detail="Two-factor sign-in needs an e-mail address on the account.")
    if not account_mail.smtp_ready(connection):
        raise HTTPException(status_code=400, detail="Switch on outgoing e-mail (SMTP settings) before enabling "
                                                    "two-factor sign-in, or the person could not sign in.")


# ----------------------------- login accounts ----------------------------- #
@router.get("/users")
def list_users(q: str | None = Query(None, max_length=100), role: str | None = None,
               status: str | None = Query(None, pattern="^(ACTIVE|INVITED|UNVERIFIED|LOCKED|DISABLED)$"),
               page: int | None = Query(None, ge=1), page_size: int = Query(25, ge=1, le=MAX_PAGE_SIZE),
               user: dict = Depends(requires("users"))):
    connection = get_connection()
    try:
        rows = _user_rows(connection)
    finally:
        connection.close()
    needle = (q or "").strip().lower()
    filtered = [r for r in rows
                if (not needle or needle in r["name"].lower() or needle in r["employee_id"].lower()
                    or needle in (r["email"] or ""))
                and (not role or r["role"] == role) and (not status or r["status"] == status)]
    # 7.18: latest sign-in first; accounts that never signed in come last.
    filtered.sort(key=lambda r: (r.get("last_login_at") or "", r["employee_id"]), reverse=True)
    filtered.sort(key=lambda r: not r.get("last_login_at"))
    if not page:
        return filtered
    total = len(filtered)
    pages = max(1, -(-total // page_size))
    page = min(page, pages)
    counts = {s: sum(1 for r in rows if r["status"] == s) for s in STATUSES}
    return {"items": filtered[(page - 1) * page_size: page * page_size], "total": total, "page": page,
            "page_size": page_size, "pages": pages, "has_prev": page > 1, "has_next": page < pages,
            "counts": counts}


@router.post("/users/invite")
def invite_user(data: UserInvite, user: dict = Depends(requires("users"))):
    from routers.auth import issue_link
    if data.role not in ROLES:
        raise HTTPException(status_code=400, detail="Unknown role.")
    employee_id = data.employee_id.strip().upper()
    email = _clean_email(data.email)
    connection = get_connection()
    try:
        _email_free(connection, email)
        if data.two_factor:
            _check_two_factor(connection, email)
        try:
            new_id = connection.execute(
                """INSERT INTO users(employee_id,name,password,role,active,created_at,email,two_factor,
                                     invited_at,invited_by,password_changed_at)
                   VALUES (?,?,?,?,1,?,?,?,?,?,NULL)""",
                (employee_id, data.name.strip(), UNUSABLE_PASSWORD, data.role, now_iso(), email,
                 int(data.two_factor), _iso(_utc()), user["employee_id"])).lastrowid
        except sqlite3.IntegrityError:
            raise HTTPException(status_code=400, detail="That Employee ID already exists.")
        job = issue_link(connection, _one(connection, new_id), "INVITE")
        connection.commit()
    finally:
        connection.close()
    status = account_mail.send_now(job)
    log_action(user, "USER MANAGEMENT", "INVITE_USER",
               f"Invited {employee_id} ({data.role}) at {email}; e-mail {status.lower()}.", "user", new_id,
               metadata={"account": employee_id, "delivery": status})
    out = _view(new_id)
    out["delivery"] = status
    return out


@router.post("/users")
def create_user(data: UserCreate, user: dict = Depends(requires("users"))):
    if data.role not in ROLES:
        raise HTTPException(status_code=400, detail="Unknown role.")
    employee_id = data.employee_id.strip().upper()
    email = _clean_email(data.email)
    problems = password_problems(data.password, {"name": data.name, "employee_id": employee_id, "email": email})
    if problems:
        raise HTTPException(status_code=400, detail=" ".join(problems))
    connection = get_connection()
    try:
        _email_free(connection, email)
        connection.execute(
            """INSERT INTO users(employee_id,name,password,role,active,created_at,email,password_changed_at)
               VALUES (?,?,?,?,1,?,?,?)""",
            (employee_id, data.name.strip(), hash_password(data.password), data.role, now_iso(), email,
             _iso(_utc())),
        )
        connection.commit()
        row = connection.execute("SELECT id FROM users WHERE employee_id=?", (employee_id,)).fetchone()
    except sqlite3.IntegrityError:
        raise HTTPException(status_code=400, detail="That Employee ID already exists.")
    finally:
        connection.close()
    log_action(user, "USER MANAGEMENT", "CREATE_USER",
               f"Created account {employee_id} with role {data.role}.", "user", row["id"],
               metadata={"account": employee_id})
    return _view(row["id"])


@router.put("/users/{user_id}")
def update_user(user_id: int, data: UserUpdate, user: dict = Depends(requires("users"))):
    if data.role not in ROLES:
        raise HTTPException(status_code=400, detail="Unknown role.")
    connection = get_connection()
    try:
        existing = _one(connection, user_id)
        _last_admin_guard(connection, existing, data.role, data.active)
        if existing["id"] == user["id"] and (data.role != existing["role"] or not data.active):
            raise HTTPException(status_code=400, detail="You cannot change your own role or disable yourself.")
        changes = []
        email = existing["email"]
        if data.email is not None:
            email = _clean_email(data.email)
            if email != existing["email"]:
                _email_free(connection, email, user_id)
                connection.execute("UPDATE users SET email=?, email_verified=0 WHERE id=?", (email, user_id))
                changes.append("e-mail")
        if data.two_factor is not None and bool(data.two_factor) != bool(existing["two_factor"]):
            if data.two_factor:
                _check_two_factor(connection, email)
            connection.execute("UPDATE users SET two_factor=? WHERE id=?", (int(data.two_factor), user_id))
            changes.append("two-factor " + ("on" if data.two_factor else "off"))
        if data.password:
            problems = password_problems(data.password, {**existing, "email": email})
            if problems:
                raise HTTPException(status_code=400, detail=" ".join(problems))
            # A password set by someone else must be changed by its owner,
            # except on a shared crew device, whose password the admin keeps.
            must_change = (data.require_change if data.require_change is not None
                           else data.role not in SHARED_DEVICE_ROLES)
            connection.execute(
                """UPDATE users SET password=?, password_changed_at=?, must_change_password=?,
                       failed_attempts=0, locked_at=NULL, lock_reason=NULL WHERE id=?""",
                (hash_password(data.password), _iso(_utc()), int(must_change), user_id))
            revoke_user_sessions(connection, user_id, "PASSWORD_SET_BY_ADMIN")
            changes.append("password")
        if data.role != existing["role"]:
            changes.append(f"role {existing['role']} -> {data.role}")
        if bool(data.active) != bool(existing["active"]):
            changes.append("enabled" if data.active else "disabled")
            if not data.active:
                revoke_user_sessions(connection, user_id, "ACCOUNT_DISABLED")
        connection.execute("UPDATE users SET name=?, role=?, active=? WHERE id=?",
                           (data.name.strip(), data.role, int(data.active), user_id))
        connection.commit()
    finally:
        connection.close()
    log_action(user, "USER MANAGEMENT", "UPDATE_USER",
               f"Updated account {existing['employee_id']}: {', '.join(changes) or 'details'}.", "user", user_id,
               metadata={"account": existing["employee_id"], "changes": changes})
    return _view(user_id)


def _simple(user_id, user, action, fn):
    connection = get_connection()
    try:
        existing = _one(connection, user_id)
        detail = fn(connection, existing)
        connection.commit()
    finally:
        connection.close()
    log_action(user, "USER MANAGEMENT", action, f"{detail} ({existing['employee_id']})", "user", user_id,
               metadata={"account": existing["employee_id"]})
    return existing


@router.post("/users/{user_id}/unlock")
def unlock_user(user_id: int, user: dict = Depends(requires("users"))):
    def run(connection, existing):
        if not existing["locked_at"] and not int(existing["failed_attempts"] or 0):
            raise HTTPException(status_code=400, detail="This account is not locked.")
        connection.execute("UPDATE users SET failed_attempts=0, locked_at=NULL, lock_reason=NULL WHERE id=?",
                           (user_id,))
        return "Unlocked"
    _simple(user_id, user, "UNLOCK_USER", run)
    return _view(user_id)


@router.post("/users/{user_id}/lock")
def lock_user(user_id: int, data: LockIn, user: dict = Depends(requires("users"))):
    def run(connection, existing):
        if existing["id"] == user["id"]:
            raise HTTPException(status_code=400, detail="You cannot lock your own account.")
        _last_admin_guard(connection, existing, new_active=False)
        connection.execute("UPDATE users SET locked_at=?, lock_reason='ADMIN' WHERE id=?", (_iso(_utc()), user_id))
        revoke_user_sessions(connection, user_id, "LOCKED_BY_ADMIN")
        return "Locked" + (f": {data.reason}" if data.reason else "")
    _simple(user_id, user, "LOCK_USER", run)
    return _view(user_id)


@router.post("/users/{user_id}/two-factor")
def set_two_factor(user_id: int, data: TwoFactorIn, user: dict = Depends(requires("users"))):
    def run(connection, existing):
        if data.enabled:
            _check_two_factor(connection, existing["email"])
        connection.execute("UPDATE users SET two_factor=? WHERE id=?", (int(data.enabled), user_id))
        return "Two-factor sign-in " + ("enabled" if data.enabled else "disabled")
    _simple(user_id, user, "TWO_FACTOR_ENABLED" if data.enabled else "TWO_FACTOR_DISABLED", run)
    return _view(user_id)


@router.post("/users/{user_id}/revoke-sessions")
def revoke_sessions(user_id: int, user: dict = Depends(requires("users"))):
    def run(connection, existing):
        ended = revoke_user_sessions(connection, user_id, "REVOKED_BY_ADMIN",
                                     keep_session_id=user["session_id"] if existing["id"] == user["id"] else None)
        return f"Signed out {ended} session(s)"
    _simple(user_id, user, "SESSIONS_REVOKED", run)
    return _view(user_id)


def _send_link(user_id, user, kind):
    from routers.auth import issue_link
    connection = get_connection()
    try:
        existing = _one(connection, user_id)
        if kind == "RESET" and existing["password"] == UNUSABLE_PASSWORD:
            raise HTTPException(status_code=400, detail="This person has not accepted the invitation yet. "
                                                        "Resend the invitation instead.")
        if kind == "INVITE" and existing["password"] != UNUSABLE_PASSWORD:
            raise HTTPException(status_code=400, detail="This account already has a password.")
        if not existing["active"]:
            raise HTTPException(status_code=400, detail="Enable the account first.")
        job = issue_link(connection, existing, kind)
        if kind == "INVITE":
            connection.execute("UPDATE users SET invited_at=?, invited_by=? WHERE id=?",
                               (_iso(_utc()), user["employee_id"], user_id))
        connection.commit()
    finally:
        connection.close()
    status = account_mail.send_now(job)
    log_action(user, "USER MANAGEMENT", "SEND_RESET_LINK" if kind == "RESET" else "RESEND_INVITE",
               f"{'Reset link' if kind == 'RESET' else 'Invitation'} for {existing['employee_id']}: {status.lower()}.",
               "user", user_id, status="SUCCESS" if status == "ACCEPTED" else "FAILED",
               metadata={"account": existing["employee_id"], "delivery": status})
    if status != "ACCEPTED":
        raise HTTPException(status_code=502, detail=f"The e-mail could not be sent ({status.lower()}). "
                                                    "Check SMTP settings and the Delivery log.")
    return {"status": "sent", "detail": f"Sent to {existing['email']}."}


@router.post("/users/{user_id}/send-reset")
def send_reset(user_id: int, user: dict = Depends(requires("users"))):
    return _send_link(user_id, user, "RESET")


@router.post("/users/{user_id}/resend-invite")
def resend_invite(user_id: int, user: dict = Depends(requires("users"))):
    return _send_link(user_id, user, "INVITE")


@router.delete("/users/{user_id}")
def delete_user(user_id: int, user: dict = Depends(requires("users"))):
    connection = get_connection()
    try:
        existing = _one(connection, user_id)
        if existing["id"] == user["id"]:
            raise HTTPException(status_code=400, detail="You cannot delete your own account.")
        _last_admin_guard(connection, existing, new_active=False)
        # Deactivate rather than delete so historical sales keep a valid author.
        connection.execute("UPDATE users SET active=0 WHERE id=?", (user_id,))
        revoke_user_sessions(connection, user_id, "ACCOUNT_DISABLED")
        connection.commit()
    finally:
        connection.close()
    log_action(user, "USER MANAGEMENT", "DEACTIVATE_USER",
               f"Deactivated account {existing['employee_id']}.", "user", user_id,
               metadata={"account": existing["employee_id"]})
    return {"status": "success"}


# ------------------------------ crew roster ------------------------------- #
@router.get("/crew-members")
def list_crew_members(include_inactive: bool = False, user: dict = Depends(requires("crew_members"))):
    return _crew_members(include_inactive)


@router.get("/crew-positions")
def crew_positions(user: dict = Depends(current_user)):
    return list(CREW_POSITIONS)


@router.post("/crew-members")
def create_crew_member(data: CrewMemberIn, user: dict = Depends(requires("crew_members"))):
    code = data.crew_code.strip().upper()
    connection = get_connection()
    try:
        connection.execute(
            "INSERT INTO crew_members(crew_code,name,position,active) VALUES (?,?,?,?)",
            (code, data.name.strip(), data.position.strip() or "Cabin Crew", int(data.active)),
        )
        connection.commit()
        row = connection.execute("SELECT * FROM crew_members WHERE crew_code=?", (code,)).fetchone()
        # 7.18: their own login, user name = crew code, default password to change.
        from crew_accounts import sync_crew_logins
        sync_crew_logins(connection, row["id"])
    except sqlite3.IntegrityError:
        raise HTTPException(status_code=400, detail="That crew code already exists.")
    finally:
        connection.close()
    log_action(user, "CREW ROSTER", "CREATE_CREW", f"Added crew member {code} - {data.name}.",
               "crew_member", row["id"])
    return dict(row)


@router.put("/crew-members/{member_id}")
def update_crew_member(member_id: int, data: CrewMemberIn, user: dict = Depends(requires("crew_members"))):
    connection = get_connection()
    try:
        row = connection.execute("SELECT * FROM crew_members WHERE id=?", (member_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Crew member not found.")
        connection.execute(
            "UPDATE crew_members SET crew_code=?, name=?, position=?, active=? WHERE id=?",
            (data.crew_code.strip().upper(), data.name.strip(),
             data.position.strip() or "Cabin Crew", int(data.active), member_id),
        )
        connection.commit()
        updated = connection.execute("SELECT * FROM crew_members WHERE id=?", (member_id,)).fetchone()
        from crew_accounts import sync_crew_logins
        sync_crew_logins(connection, member_id)
    except sqlite3.IntegrityError:
        raise HTTPException(status_code=400, detail="That crew code already exists.")
    finally:
        connection.close()
    log_action(user, "CREW ROSTER", "UPDATE_CREW", f"Updated crew member {data.crew_code}.",
               "crew_member", member_id)
    return dict(updated)


@router.delete("/crew-members/{member_id}")
def delete_crew_member(member_id: int, user: dict = Depends(requires("crew_members"))):
    connection = get_connection()
    try:
        row = connection.execute("SELECT * FROM crew_members WHERE id=?", (member_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Crew member not found.")
        in_group = connection.execute(
            "SELECT COUNT(*) c FROM duty_group_members WHERE crew_member_id=?", (member_id,)
        ).fetchone()["c"]
        if in_group:
            # Keep commission history intact; just take them off the active roster.
            connection.execute("UPDATE crew_members SET active=0 WHERE id=?", (member_id,))
            message = "Crew member is in a group and has been deactivated instead of deleted."
        else:
            # The login goes with them: it is disabled, not deleted, so the
            # audit trail keeps a name behind every action it took.
            connection.execute("UPDATE users SET active=0 WHERE crew_member_id=?", (member_id,))
            connection.execute("UPDATE users SET crew_member_id=NULL WHERE crew_member_id=?", (member_id,))
            connection.execute("DELETE FROM crew_members WHERE id=?", (member_id,))
            message = "Crew member removed."
        connection.commit()
        if in_group:
            from crew_accounts import sync_crew_logins
            sync_crew_logins(connection, member_id)
    finally:
        connection.close()
    log_action(user, "CREW ROSTER", "REMOVE_CREW", f"{message} ({row['crew_code']})",
               "crew_member", member_id)
    return {"status": "success", "detail": message}


def _crew_members(include_inactive: bool):
    connection = get_connection()
    try:
        sql = "SELECT * FROM crew_members"
        if not include_inactive:
            sql += " WHERE active=1"
        # Purser first, then Senior Cabin Crew, then Cabin Crew.
        sql += (" ORDER BY CASE position WHEN 'Purser' THEN 0"
                " WHEN 'Senior Cabin Crew' THEN 1 ELSE 2 END, name")
        return [dict(r) for r in connection.execute(sql).fetchall()]
    finally:
        connection.close()


# --------------------------------------------------------------------------- #
# App demo video (7.18)
# --------------------------------------------------------------------------- #
# A short "how to use the app" video for the crew. The administrator sets the
# link (YouTube, Google Drive, a company page...); the app shows a small
# "App demo video" button that opens it. Only https links are accepted, so a
# link can never run script in the app.
DEMO_VIDEO_KEYS = ("demo_video_url", "demo_video_title")
# 7.18: the administrator can also upload the video file itself. It is kept
# next to the database (so it survives rebuilds) under a random name, and the
# app opens it from /public/app-video/<name>.
VIDEO_DIR = Path(DB_PATH).resolve().parent / "app_video"
VIDEO_PREFIX = "/public/app-video/"
MAX_VIDEO_BYTES = 300 * 1024 * 1024
VIDEO_TYPES = {".mp4": "video/mp4", ".m4v": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm"}
_VIDEO_NAME = re.compile(r"^[0-9a-f]{24}\.(mp4|m4v|mov|webm)$")


def _video_kind(head: bytes):
    """The real container format from the first bytes, whatever the file is called."""
    if len(head) >= 12 and head[4:8] == b"ftyp":
        return ".mov" if head[8:10] == b"qt" else ".mp4"
    if head[:4] == b"\x1a\x45\xdf\xa3":
        return ".webm"
    return None


def _drop_uploaded_video(url: str):
    name = (url or "")[len(VIDEO_PREFIX):] if (url or "").startswith(VIDEO_PREFIX) else ""
    if _VIDEO_NAME.match(name):
        try:
            (VIDEO_DIR / name).unlink(missing_ok=True)
        except OSError:
            pass


def _store_demo_video(connection, url, title, user):
    for key, value in (("demo_video_url", url), ("demo_video_title", title)):
        connection.execute(
            """INSERT INTO app_settings(key,value,updated_by,updated_at) VALUES (?,?,?,?)
               ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_by=excluded.updated_by,
                                              updated_at=excluded.updated_at""",
            (key, value, user["employee_id"], now_iso()))


class DemoVideoIn(BaseModel):
    url: str = Field(default="", max_length=500)
    title: str = Field(default="", max_length=80)
    keep_file: bool = False


def _demo_video(connection):
    rows = {r["key"]: r for r in connection.execute(
        "SELECT key, value, updated_by, updated_at FROM app_settings WHERE key IN (?,?)", DEMO_VIDEO_KEYS)}
    url = rows.get("demo_video_url")
    title = rows.get("demo_video_title")
    return {
        "url": (url["value"] if url else "") or "",
        "title": (title["value"] if title else "") or "App demo video",
        "updated_by": url["updated_by"] if url else None,
        "updated_at": url["updated_at"] if url else None,
        "uploaded": ((url["value"] if url else "") or "").startswith(VIDEO_PREFIX),
    }


@router.get("/app-video")
def get_demo_video(user: dict = Depends(current_user)):
    connection = get_connection()
    try:
        return _demo_video(connection)
    finally:
        connection.close()


@router.put("/app-video")
def set_demo_video(data: DemoVideoIn, user: dict = Depends(requires("users"))):
    from urllib.parse import urlparse
    url = data.url.strip()
    if url:
        parts = urlparse(url)
        if parts.scheme != "https" or not parts.netloc or any(c in url for c in ' <>"\'\\\n\r\t'):
            raise HTTPException(status_code=400, detail="Enter a full https:// link, e.g. https://youtu.be/…")
    title = data.title.strip() or "App demo video"
    connection = get_connection()
    try:
        previous = _demo_video(connection)["url"]
        if data.keep_file and previous.startswith(VIDEO_PREFIX) and not url:
            url = previous            # only the title changed on an uploaded video
        _store_demo_video(connection, url, title, user)
        connection.commit()
        result = _demo_video(connection)
    finally:
        connection.close()
    if previous != url:
        _drop_uploaded_video(previous)
    log_action(user, "ADMIN", "DEMO_VIDEO", f"App demo video {'set to ' + url if url else 'removed'}.", "app_settings", None)
    return result


@router.post("/app-video/upload")
async def upload_demo_video(file: UploadFile = File(...), title: str = Form(default=""),
                            user: dict = Depends(requires("users"))):
    """Upload the demo video itself (MP4, MOV or WebM, up to 300 MB)."""
    head = await file.read(16)
    kind = _video_kind(head)
    if not kind:
        raise HTTPException(status_code=400, detail="Upload an MP4, MOV or WebM video file.")
    if kind == ".mp4" and (file.filename or "").lower().endswith(".m4v"):
        kind = ".m4v"
    VIDEO_DIR.mkdir(parents=True, exist_ok=True)
    name = f"{secrets.token_hex(12)}{kind}"
    path = VIDEO_DIR / name
    size = len(head)
    try:
        with open(path, "wb") as out:
            out.write(head)
            while True:
                chunk = await file.read(1024 * 1024)
                if not chunk:
                    break
                size += len(chunk)
                if size > MAX_VIDEO_BYTES:
                    raise HTTPException(status_code=400, detail="The video is larger than 300 MB. Use a shorter or smaller one.")
                out.write(chunk)
    except BaseException:
        path.unlink(missing_ok=True)
        raise
    title = title.strip()[:80] or "App demo video"
    connection = get_connection()
    try:
        previous = _demo_video(connection)["url"]
        _store_demo_video(connection, VIDEO_PREFIX + name, title, user)
        connection.commit()
        result = _demo_video(connection)
    finally:
        connection.close()
    _drop_uploaded_video(previous)
    log_action(user, "ADMIN", "DEMO_VIDEO", f"App demo video uploaded ({round(size / 1048576, 1)} MB).", "app_settings", None)
    return result


@router.get("/public/app-video/{name}")
def public_demo_video(name: str):
    """The uploaded demo video. Public like the QR menu (it is a how-to video,
    and a phone's video player cannot send the sign-in token); the random name
    keeps it from being guessed."""
    if not _VIDEO_NAME.match(name) or not (VIDEO_DIR / name).is_file():
        raise HTTPException(status_code=404, detail="Video not found.")
    return FileResponse(VIDEO_DIR / name, media_type=VIDEO_TYPES[Path(name).suffix],
                        headers={"Cache-Control": "private, max-age=3600"})


# --------------------------------------------------------------------------- #
# Removing test data (7.18)
# --------------------------------------------------------------------------- #
# Flights entered while trying the system out can be removed with everything
# that hangs off them (sales, loads, stock returns, forms, cash sheets...).
# A copy of the whole database is saved first, the stock the test trolleys
# took out of the warehouse can be put back, and the removal is audited.
KEEP_TABLES = {"flights", "main_inventory_txn", "audit_log", "audit_logs", "sqlite_sequence"}


class TestDataIn(BaseModel):
    date_from: str
    date_to: str
    flight_number: str | None = Field(default=None, max_length=12)
    restore_stock: bool = True
    confirm: str | None = None


def _test_flights(connection, data: TestDataIn):
    from security import validate_date
    start, end = validate_date(data.date_from, "start date"), validate_date(data.date_to, "end date")
    if end < start:
        raise HTTPException(status_code=400, detail="The end date is before the start date.")
    sql, params = "SELECT id FROM flights WHERE flight_date BETWEEN ? AND ?", [start, end]
    if data.flight_number and data.flight_number.strip():
        sql += " AND flight_number=?"
        params.append(data.flight_number.strip().upper())
    ids = {r["id"] for r in connection.execute(sql, params)}
    # Never leave half a round trip behind.
    for _ in range(2):
        if not ids:
            break
        marks = ",".join("?" * len(ids))
        ids |= {r["id"] for r in connection.execute(
            f"SELECT id FROM flights WHERE linked_flight_id IN ({marks}) OR id IN "
            f"(SELECT linked_flight_id FROM flights WHERE id IN ({marks}) AND linked_flight_id IS NOT NULL)",
            list(ids) * 2)}
    return sorted(ids), start, end


def _tables(connection):
    return [r["name"] for r in connection.execute(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")]


def _purge(connection, table, column, ids, counts, depth=0):
    """Delete rows of `table` whose `column` is in `ids`, children first."""
    if not ids or depth > 6:
        return
    cols = {r[1] for r in connection.execute(f"PRAGMA table_info('{table}')")}
    marks = ",".join("?" * len(ids))
    if "id" in cols:
        own = [r[0] for r in connection.execute(f"SELECT id FROM \"{table}\" WHERE \"{column}\" IN ({marks})", list(ids))]
        if own:
            for child in _tables(connection):
                if child == table or child in KEEP_TABLES:
                    continue
                for fk in connection.execute(f"PRAGMA foreign_key_list('{child}')").fetchall():
                    if fk[2] == table and (fk[4] in (None, "id")):
                        _purge(connection, child, fk[3], own, counts, depth + 1)
    gone = connection.execute(f"DELETE FROM \"{table}\" WHERE \"{column}\" IN ({marks})", list(ids)).rowcount
    if gone:
        counts[table] = counts.get(table, 0) + gone


def _test_preview(connection, ids):
    if not ids:
        return {"flights": 0, "sales": 0, "revenue": 0.0, "cash_sheets": 0, "reports": 0, "loaded_units": 0, "dates": []}
    marks = ",".join("?" * len(ids))
    sales = connection.execute(
        f"SELECT COUNT(*), COALESCE(SUM(CASE WHEN sale_type='NORMAL' THEN npr_amount END),0) FROM sales WHERE flight_id IN ({marks})", ids).fetchone()
    count = lambda sql: connection.execute(sql, ids).fetchone()[0]  # noqa: E731
    have = set(_tables(connection))
    return {
        "flights": len(ids), "sales": sales[0], "revenue": round(float(sales[1] or 0), 2),
        "cash_sheets": count(f"SELECT COUNT(*) FROM cash_sheets WHERE flight_id IN ({marks})") if "cash_sheets" in have else 0,
        "reports": count(f"SELECT COUNT(*) FROM flight_reports WHERE flight_id IN ({marks})") if "flight_reports" in have else 0,
        "loaded_units": count(f"SELECT COALESCE(SUM(loaded_quantity - returned_quantity),0) FROM inventory WHERE flight_id IN ({marks})"),
        "flight_list": [dict(r) for r in connection.execute(
            f"SELECT id, flight_number, flight_date, origin, destination FROM flights WHERE id IN ({marks}) ORDER BY flight_date, id LIMIT 200", ids)],
    }


@router.post("/admin/test-data/preview")
def preview_test_data(data: TestDataIn, user: dict = Depends(requires("users"))):
    connection = get_connection()
    try:
        ids, start, end = _test_flights(connection, data)
        return {"from": start, "to": end, **_test_preview(connection, ids)}
    finally:
        connection.close()


@router.post("/admin/test-data/delete")
def delete_test_data(data: TestDataIn, user: dict = Depends(requires("users"))):
    from database import DB_PATH
    from pathlib import Path
    from routers.warehouse import move_stock
    if (data.confirm or "").strip() != "DELETE":
        raise HTTPException(status_code=400, detail="Type DELETE to confirm.")
    connection = get_connection()
    try:
        ids, start, end = _test_flights(connection, data)
        if not ids:
            raise HTTPException(status_code=400, detail="No flight in that period.")
        preview = _test_preview(connection, ids)
        # A full copy of the database first, so nothing is lost for good.
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        backup = Path(DB_PATH).resolve().parent / f"obs-before-test-delete-{stamp}.db"
        target = sqlite3.connect(str(backup))
        connection.backup(target)
        target.close()
        marks = ",".join("?" * len(ids))
        restored = 0
        if data.restore_stock:
            for row in connection.execute(
                    f"""SELECT i.product_id, SUM(i.loaded_quantity - i.returned_quantity) AS qty FROM inventory i
                        WHERE i.flight_id IN ({marks}) GROUP BY i.product_id""", ids).fetchall():
                qty = int(row["qty"] or 0)
                if qty > 0:
                    move_stock(connection, row["product_id"], qty, "TEST_DATA_REMOVED",
                               f"Test flights {start} to {end} removed", user["employee_id"])
                    restored += qty
        connection.execute(f"UPDATE main_inventory_txn SET flight_id=NULL WHERE flight_id IN ({marks})", ids)
        counts = {}
        for table in _tables(connection):
            if table in KEEP_TABLES:
                continue
            cols = {r[1] for r in connection.execute(f"PRAGMA table_info('{table}')")}
            for column in ("flight_id", "root_flight_id"):
                if column in cols:
                    _purge(connection, table, column, ids, counts)
        connection.execute(f"UPDATE flights SET linked_flight_id=NULL WHERE id IN ({marks})", ids)
        counts["flights"] = connection.execute(f"DELETE FROM flights WHERE id IN ({marks})", ids).rowcount
        problems = connection.execute("PRAGMA foreign_key_check").fetchall()
        orphan_tables = sorted({p[0] for p in problems})
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()
    log_action(user, "ADMIN", "DELETE_TEST_DATA",
               f"Removed {counts.get('flights', 0)} test flight(s) from {start} to {end}"
               + (f" ({data.flight_number.strip().upper()})" if data.flight_number else "")
               + f" with {preview['sales']} sale(s); {restored} unit(s) put back in the warehouse. Backup: {backup.name}.",
               "flight", None, metadata={"removed": counts, "backup": backup.name})
    return {"removed": counts, "restored_units": restored, "backup": backup.name, "orphans": orphan_tables,
            "from": start, "to": end}


# --------------------------------------------------------------------------- #
# 7.24: the administrator corrects or removes any record, always with remarks
# --------------------------------------------------------------------------- #
def _remarks(text):
    value = " ".join(str(text or "").split())
    if len(value) < 3:
        raise HTTPException(status_code=400, detail="Remarks are required: say why.")
    return value[:500]


def _backup(connection, label):
    from database import DB_PATH as _DB
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    path = Path(_DB).resolve().parent / f"obs-before-{label}-{stamp}.db"
    target = sqlite3.connect(str(path))
    connection.backup(target)
    target.close()
    return path.name


class FlightEditIn(BaseModel):
    flight_number: str | None = Field(default=None, max_length=12)
    flight_date: str | None = None
    origin: str | None = Field(default=None, max_length=3)
    destination: str | None = Field(default=None, max_length=3)
    departure_time: str | None = Field(default=None, max_length=5)
    aircraft_type: str | None = Field(default=None, max_length=20)
    aircraft: str | None = Field(default=None, max_length=20)
    passengers: int | None = Field(default=None, ge=0, le=1000)
    status: str | None = Field(default=None, pattern="^(OPEN|FLOWN|CLOSED)$")
    remarks: str


@router.put("/admin/flights/{flight_id}")
def admin_edit_flight(flight_id: int, data: FlightEditIn, user: dict = Depends(requires("users"))):
    """Correct any field of a flight (sector). Every change is in the audit log."""
    from security import validate_date
    import time_bands
    remarks = _remarks(data.remarks)
    connection = get_connection()
    try:
        before = connection.execute("SELECT * FROM flights WHERE id=?", (flight_id,)).fetchone()
        if not before:
            raise HTTPException(status_code=404, detail="Flight not found.")
        changes = {}
        if data.flight_number is not None and data.flight_number.strip():
            changes["flight_number"] = data.flight_number.strip().upper()
        if data.flight_date:
            changes["flight_date"] = validate_date(data.flight_date, "flight date")
        for key in ("origin", "destination"):
            value = getattr(data, key)
            if value is not None and value.strip():
                code = value.strip().upper()
                if not re.fullmatch(r"[A-Z]{3}", code):
                    raise HTTPException(status_code=400, detail=f"{key.title()} must be a 3-letter airport code.")
                changes[key] = code
        if data.departure_time is not None:
            try:
                changes["departure_time"] = time_bands.clean_time(data.departure_time)
            except ValueError as error:
                raise HTTPException(status_code=400, detail=str(error))
        for key in ("aircraft_type", "aircraft"):
            value = getattr(data, key)
            if value is not None:
                changes[key] = value.strip().upper() or None
        if data.passengers is not None:
            changes["passengers"] = data.passengers
        if data.status:
            changes["status"] = data.status
        changes = {k: v for k, v in changes.items() if before[k] != v}
        if not changes:
            raise HTTPException(status_code=400, detail="Nothing changed.")
        if changes.get("origin", before["origin"]) == changes.get("destination", before["destination"]):
            raise HTTPException(status_code=400, detail="Origin and destination must be different.")
        connection.execute(f"UPDATE flights SET {', '.join(f'{k}=?' for k in changes)} WHERE id=?",
                           [*changes.values(), flight_id])
        connection.commit()
    finally:
        connection.close()
    log_action(user, "ADMIN", "EDIT_FLIGHT",
               f"Flight {before['flight_number']} {before['origin']}-{before['destination']} ({before['flight_date']}): "
               + ", ".join(f"{k} {before[k]} → {v}" for k, v in changes.items()) + f". Remarks: {remarks}",
               "flight", flight_id, metadata={"before": {k: before[k] for k in changes}, "after": changes, "remarks": remarks})
    return {"status": "success", "changed": changes}


class RemarksIn(BaseModel):
    remarks: str
    restore_stock: bool = True


@router.post("/admin/flights/{flight_id}/delete")
def admin_delete_flight(flight_id: int, data: RemarksIn, user: dict = Depends(requires("users"))):
    """Remove a trip (both legs of a round trip) with everything on it. A copy
    of the database is saved first; the trolley stock can go back to the warehouse."""
    remarks = _remarks(data.remarks)
    from routers.warehouse import move_stock
    connection = get_connection()
    try:
        row = connection.execute("SELECT * FROM flights WHERE id=?", (flight_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Flight not found.")
        ids = {flight_id}
        ids |= {r["id"] for r in connection.execute(
            "SELECT id FROM flights WHERE linked_flight_id=? OR id=(SELECT linked_flight_id FROM flights WHERE id=?)",
            (flight_id, flight_id)) if r["id"]}
        ids = sorted(ids)
        preview = _test_preview(connection, ids)
        backup = _backup(connection, f"delete-flight-{flight_id}")
        marks = ",".join("?" * len(ids))
        restored = 0
        if data.restore_stock:
            for r in connection.execute(
                    f"SELECT product_id, SUM(loaded_quantity - returned_quantity) qty FROM inventory WHERE flight_id IN ({marks}) GROUP BY product_id",
                    ids).fetchall():
                qty = int(r["qty"] or 0)
                if qty > 0:
                    move_stock(connection, r["product_id"], qty, "FLIGHT_DELETED",
                               f"Flight {row['flight_number']} {row['flight_date']} deleted: {remarks}", user["employee_id"])
                    restored += qty
        connection.execute(f"UPDATE main_inventory_txn SET flight_id=NULL WHERE flight_id IN ({marks})", ids)
        counts = {}
        for table in _tables(connection):
            if table in KEEP_TABLES:
                continue
            cols = {r[1] for r in connection.execute(f"PRAGMA table_info('{table}')")}
            for column in ("flight_id", "root_flight_id"):
                if column in cols:
                    _purge(connection, table, column, ids, counts)
        connection.execute(f"UPDATE flights SET linked_flight_id=NULL WHERE id IN ({marks})", ids)
        counts["flights"] = connection.execute(f"DELETE FROM flights WHERE id IN ({marks})", ids).rowcount
        connection.commit()
    except Exception:
        connection.rollback()
        raise
    finally:
        connection.close()
    log_action(user, "ADMIN", "DELETE_FLIGHT",
               f"Deleted {', '.join(f['flight_number'] + ' ' + f['origin'] + '-' + f['destination'] for f in preview['flight_list'])} "
               f"({row['flight_date']}) with {preview['sales']} sale(s), NPR {preview['revenue']:,.2f}; "
               f"{restored} unit(s) back to the warehouse. Remarks: {remarks}. Backup: {backup}.",
               "flight", flight_id, metadata={"removed": counts, "backup": backup, "remarks": remarks})
    return {"removed": counts, "restored_units": restored, "backup": backup}


@router.post("/admin/flight-reports/{report_id}/delete")
def admin_delete_report(report_id: int, data: RemarksIn, user: dict = Depends(requires("users"))):
    """Remove a filed cabin report (and its revisions)."""
    remarks = _remarks(data.remarks)
    connection = get_connection()
    try:
        row = connection.execute(
            """SELECT r.*, f.flight_number, f.flight_date, f.origin, f.destination FROM flight_reports r
               JOIN flights f ON f.id=r.flight_id WHERE r.id=?""", (report_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail="Report not found.")
        counts = {}
        _purge(connection, "flight_reports", "id", [report_id], counts)
        connection.commit()
    finally:
        connection.close()
    log_action(user, "ADMIN", "DELETE_REPORT",
               f"Deleted the {row['report_type']} report of {row['flight_number']} {row['origin']}-{row['destination']} "
               f"({row['flight_date']}), status {row['status']}. Remarks: {remarks}",
               "flight_report", report_id, metadata={"removed": counts, "remarks": remarks})
    return {"removed": counts}


@router.post("/admin/sales/{order_ref}/delete")
def admin_delete_sale(order_ref: str, data: RemarksIn, user: dict = Depends(requires("users"))):
    """Remove a whole sale (every line of the transaction). The stock it took
    goes back on the trolley while the flight is open."""
    from security import trip_root
    remarks = _remarks(data.remarks)
    connection = get_connection()
    try:
        lines = connection.execute("SELECT * FROM sales WHERE order_ref=?", (order_ref,)).fetchall()
        if not lines:
            raise HTTPException(status_code=404, detail="Sale not found.")
        flight = connection.execute("SELECT * FROM flights WHERE id=?", (lines[0]["flight_id"],)).fetchone()
        root = trip_root(connection, lines[0]["flight_id"])
        total = sum(float(r["npr_amount"] or 0) for r in lines if r["sale_type"] == "NORMAL")
        for r in lines:
            if r["product_id"] and r["sale_type"] in ("NORMAL", "COMPLEMENTARY"):
                connection.execute(
                    "UPDATE inventory SET sold_quantity = MAX(0, sold_quantity - ?) WHERE flight_id=? AND product_id=?",
                    (r["quantity"], root, r["product_id"]))
        ids = [r["id"] for r in lines]
        counts = {}
        _purge(connection, "sales", "id", ids, counts)
        connection.commit()
    finally:
        connection.close()
    log_action(user, "ADMIN", "DELETE_SALE",
               f"Deleted sale {order_ref} on {flight['flight_number']} {flight['flight_date']} "
               f"({len(lines)} line(s), NPR {total:,.2f}, seat {lines[0]['seat_number']}, by {lines[0]['crew_id']}). Remarks: {remarks}",
               "sale", ids[0], metadata={"order_ref": order_ref, "removed": counts, "remarks": remarks})
    return {"removed": counts, "revenue_removed": round(total, 2)}
