"""7.24: request rate limits, on top of the account lock-out.

Two kinds of limit, each a sliding one-minute window kept in memory:

- sign-in: requests to the sign-in, password-reset and one-time-code endpoints
  per client address, whether they succeed or not (guessing passwords from many
  accounts is slowed even when no single account locks);
- API: every other request, per session token when one is sent (crew behind
  one airport Wi-Fi share an address but not a token), otherwise per address.

The limits are generous enough for a crew phone uploading a whole flight of
queued sales at once. Each can be changed with an environment variable; 0
turns that limit off (the automated tests run with the limits off).
"""

import os
import threading
import time
from collections import deque

WINDOW_SECONDS = 60
AUTH_PATHS = ("/login", "/password/forgot", "/password/reset", "/admin-recovery", "/change-password")
EXEMPT_PREFIXES = ("/health",)


def _limit(name, default):
    try:
        return max(0, int(os.getenv(name, default)))
    except ValueError:
        return default


AUTH_PER_MINUTE = _limit("OBS_RATE_LIMIT_SIGNIN_PER_MINUTE", 30)
API_PER_MINUTE = _limit("OBS_RATE_LIMIT_PER_MINUTE", 1200)
ANON_PER_MINUTE = _limit("OBS_RATE_LIMIT_ANON_PER_MINUTE", 300)

_hits: dict[str, deque] = {}
_lock = threading.Lock()
_last_sweep = [0.0]


def reset():
    with _lock:
        _hits.clear()


def _is_auth(path: str) -> bool:
    return any(path == p or path.startswith(p + "/") for p in AUTH_PATHS)


def check(key: str, limit: int, now: float | None = None) -> int:
    """Count one request for `key`. Returns 0 when allowed, else the seconds to wait."""
    if not limit:
        return 0
    now = time.monotonic() if now is None else now
    with _lock:
        if now - _last_sweep[0] > WINDOW_SECONDS:
            # Forget keys that have been quiet for a whole window.
            for k in [k for k, q in _hits.items() if not q or now - q[-1] > WINDOW_SECONDS]:
                del _hits[k]
            _last_sweep[0] = now
        q = _hits.setdefault(key, deque())
        while q and now - q[0] >= WINDOW_SECONDS:
            q.popleft()
        if len(q) >= limit:
            return max(1, int(WINDOW_SECONDS - (now - q[0])) + 1)
        q.append(now)
        return 0


class RateLimit:
    """ASGI middleware: answers 429 with Retry-After when a limit is reached."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or scope.get("method") == "OPTIONS":
            return await self.app(scope, receive, send)
        path = scope.get("path") or ""
        if path.startswith(EXEMPT_PREFIXES):
            return await self.app(scope, receive, send)
        ip = (scope.get("client") or ("unknown",))[0] or "unknown"
        if _is_auth(path):
            wait = check(f"auth:{ip}", AUTH_PER_MINUTE)
            message = "Too many sign-in attempts from this connection. Wait a minute and try again."
        else:
            token = None
            for k, v in scope.get("headers", []):
                if k.lower() == b"authorization":
                    token = v.decode("latin-1")[-32:]
                    break
            wait = (check(f"tok:{token}", API_PER_MINUTE) if token
                    else check(f"ip:{ip}", ANON_PER_MINUTE))
            message = "Too many requests. Wait a moment; anything waiting on this device uploads by itself."
        if not wait:
            return await self.app(scope, receive, send)
        body = ('{"detail":"%s"}' % message).encode()
        await send({"type": "http.response.start", "status": 429, "headers": [
            (b"content-type", b"application/json"), (b"retry-after", str(wait).encode()),
            (b"content-length", str(len(body)).encode())]})
        await send({"type": "http.response.body", "body": body})
