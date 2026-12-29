import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from fastapi import Cookie, Depends, HTTPException, status

from db import SECRET_KEY, get_db, row_to_dict

SESSION_COOKIE_NAME = "cctv_session"
SESSION_TTL_SECONDS = 60 * 60 * 24 * 7  # 7 days

_ONLINE_WINDOW_SEC = 90.0
_SEEN_DB_INTERVAL_SEC = 60.0
_USER_LAST_SEEN: Dict[int, float] = {}
_USER_LAST_DB_SEEN: Dict[int, float] = {}
_USER_LOGGED_OUT: Dict[int, float] = {}
_DIRTY_SEEN_UIDS: Set[int] = set()

# Exact revoked session tokens (sha256(token) -> exp_unix) so logout invalidates the cookie
# immediately on the server without kicking the user's other logged-in devices.
_REVOKED_TOKENS: Dict[str, int] = {}

# Event-driven in-memory auth & camera permission caches (eliminates synchronous SQLite load
# across hundreds of concurrent WebSocket streams while keeping instant revocation on mutation).
_AUTH_CACHE_TTL_SEC = 12.0
_AUTH_CACHE_GEN = 0
_TOKEN_USER_CACHE: Dict[str, Tuple[float, int, int, Dict[str, Any]]] = {}
_CAM_VIEW_CACHE: Dict[Tuple[int, int, str, Optional[int]], Tuple[float, int, bool]] = {}
_INVALIDATION_HOOKS: List[Callable[[], None]] = []


def register_auth_invalidation_hook(cb: Callable[[], None]) -> None:
    if cb not in _INVALIDATION_HOOKS:
        _INVALIDATION_HOOKS.append(cb)


def get_auth_cache_gen() -> int:
    return _AUTH_CACHE_GEN


def invalidate_auth_cache() -> None:
    global _AUTH_CACHE_GEN
    _AUTH_CACHE_GEN += 1
    _TOKEN_USER_CACHE.clear()
    _CAM_VIEW_CACHE.clear()
    for cb in list(_INVALIDATION_HOOKS):
        try:
            cb()
        except Exception:
            pass


def revoke_single_token(token: Optional[str]) -> None:
    if not token:
        return
    payload = _verify_session_payload(token)
    if not payload:
        return
    now_i = int(time.time())
    exp_i = int(payload.get("exp", now_i + 60))
    if exp_i <= now_i:
        return
    tok_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
    _REVOKED_TOKENS[tok_hash] = exp_i
    if len(_REVOKED_TOKENS) > 4096:
        prune_revoked_tokens()
    invalidate_auth_cache()


def prune_revoked_tokens() -> None:
    now_i = int(time.time())
    for k in [k for k, exp_i in _REVOKED_TOKENS.items() if exp_i <= now_i]:
        _REVOKED_TOKENS.pop(k, None)


def touch_user_seen(user_id: int) -> None:
    """O(1) non-blocking presence update; batched to SQLite off the event loop by flush_dirty_user_seen."""
    uid = int(user_id)
    now = time.time()
    _USER_LAST_SEEN[uid] = now
    _USER_LOGGED_OUT.pop(uid, None)
    if now - _USER_LAST_DB_SEEN.get(uid, 0.0) >= _SEEN_DB_INTERVAL_SEC:
        _USER_LAST_DB_SEEN[uid] = now
        _DIRTY_SEEN_UIDS.add(uid)


def flush_dirty_user_seen() -> int:
    """Batch-persist dirty last_seen_at timestamps in one single SQLite transaction."""
    if not _DIRTY_SEEN_UIDS:
        return 0
    batch = set(_DIRTY_SEEN_UIDS)
    _DIRTY_SEEN_UIDS.difference_update(batch)
    uids = list(batch)
    if not uids:
        return 0
    try:
        placeholders = ",".join("?" for _ in uids)
        with get_db() as conn:
            conn.execute(
                f"UPDATE users SET last_seen_at = datetime('now') WHERE id IN ({placeholders})",
                uids,
            )
        return len(uids)
    except Exception:
        return 0


def record_user_login(user_id: int) -> None:
    uid = int(user_id)
    now = time.time()
    _USER_LAST_SEEN[uid] = now
    _USER_LAST_DB_SEEN[uid] = now
    _USER_LOGGED_OUT.pop(uid, None)
    try:
        with get_db() as conn:
            conn.execute(
                "UPDATE users SET last_login_at = datetime('now'), last_seen_at = datetime('now') WHERE id = ?",
                (uid,),
            )
    except Exception:
        pass


def mark_user_offline(user_id: int) -> None:
    uid = int(user_id)
    _USER_LAST_SEEN.pop(uid, None)
    _USER_LOGGED_OUT[uid] = time.time()


def is_user_online(user_id: int, last_seen_at: Optional[str] = None) -> bool:
    uid = int(user_id)
    now = time.time()
    mem_ts = _USER_LAST_SEEN.get(uid)
    if mem_ts is not None:
        return (now - mem_ts) <= _ONLINE_WINDOW_SEC
    if uid in _USER_LOGGED_OUT:
        return False
    if last_seen_at:
        try:
            dt = datetime.strptime(str(last_seen_at).strip()[:19], "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
            return (now - dt.timestamp()) <= _ONLINE_WINDOW_SEC
        except Exception:
            return False
    return False


def _password_fingerprint(password_hash: Optional[str]) -> str:
    return hashlib.sha256((password_hash or "").encode("utf-8")).hexdigest()[:16]


def revoke_user_sessions(user_id: int) -> None:
    """Immediately invalidate all active session cookies for a user."""
    uid = int(user_id)
    mark_user_offline(uid)
    try:
        with get_db() as conn:
            conn.execute(
                "UPDATE users SET token_version = COALESCE(token_version, 1) + 1 WHERE id = ?",
                (uid,),
            )
    except Exception:
        pass
    invalidate_auth_cache()


def create_session_token(
    user_id: int,
    ttl_seconds: Optional[int] = None,
    password_hash: Optional[str] = None,
    token_version: Optional[int] = None,
) -> str:
    ttl = SESSION_TTL_SECONDS if ttl_seconds is None else max(60, int(ttl_seconds))
    if password_hash is None or token_version is None:
        with get_db() as conn:
            row = conn.execute(
                "SELECT password_hash, COALESCE(token_version, 1) AS token_version FROM users WHERE id = ?",
                (user_id,),
            ).fetchone()
            if password_hash is None:
                password_hash = row["password_hash"] if row else ""
            if token_version is None:
                token_version = int(row["token_version"]) if row else 1
    now_i = int(time.time())
    payload = {
        "uid": user_id,
        "iat": now_i,
        "exp": now_i + ttl,
        "pw": _password_fingerprint(password_hash),
        "tv": int(token_version),
        "jti": secrets.token_hex(8),
    }
    raw = base64.urlsafe_b64encode(json.dumps(payload, separators=(",", ":")).encode("utf-8")).decode("ascii")
    sig = hmac.new(SECRET_KEY.encode("utf-8"), raw.encode("ascii"), hashlib.sha256).hexdigest()
    return f"{raw}.{sig}"


def resolve_user_ttl_seconds(user_id: int) -> int:
    with get_db() as conn:
        row = conn.execute(
            """
            SELECT u.role, u.custom_role_id, u.session_ttl_minutes, u.session_ttl_override,
                   r.session_ttl_minutes AS role_ttl
            FROM users u
            LEFT JOIN roles r ON r.id = u.custom_role_id
            WHERE u.id = ?
            """,
            (user_id,),
        ).fetchone()
    if not row:
        return SESSION_TTL_SECONDS
    if row["role"] != "admin" and row["custom_role_id"]:
        if row["session_ttl_override"] is not None:
            mins = int(row["session_ttl_override"])
        elif row["role_ttl"] is not None:
            mins = int(row["role_ttl"])
        else:
            mins = int(row["session_ttl_minutes"] if row["session_ttl_minutes"] is not None else 10080)
    else:
        mins = int(row["session_ttl_minutes"] if row["session_ttl_minutes"] is not None else 10080)
    if mins <= 0:
        return 60 * 60 * 24 * 365  # 365 days ("unlimited")
    return max(60, mins * 60)


def _verify_session_payload(token: Optional[str]) -> Optional[Dict[str, Any]]:
    if not token or "." not in token:
        return None
    try:
        tok_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
        rev_exp = _REVOKED_TOKENS.get(tok_hash)
        if rev_exp is not None:
            if rev_exp > int(time.time()):
                return None
            _REVOKED_TOKENS.pop(tok_hash, None)
        raw, sig = token.rsplit(".", 1)
        expected_sig = hmac.new(SECRET_KEY.encode("utf-8"), raw.encode("ascii"), hashlib.sha256).hexdigest()
        if not hmac.compare_digest(sig, expected_sig):
            return None
        payload = json.loads(base64.urlsafe_b64decode(raw.encode("ascii")).decode("utf-8"))
        if int(payload.get("exp", 0)) < int(time.time()):
            return None
        payload["uid"] = int(payload["uid"])
        return payload
    except Exception:
        return None


def verify_session_token(token: Optional[str]) -> Optional[int]:
    payload = _verify_session_payload(token)
    return payload["uid"] if payload else None


def load_user_by_token(token: Optional[str]) -> Optional[Dict[str, Any]]:
    if not token or "." not in token:
        return None
    tok_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
    rev_exp = _REVOKED_TOKENS.get(tok_hash)
    now_wall = int(time.time())
    if rev_exp is not None:
        if rev_exp > now_wall:
            return None
        _REVOKED_TOKENS.pop(tok_hash, None)

    now_m = time.monotonic()
    cached = _TOKEN_USER_CACHE.get(tok_hash)
    if cached is not None:
        c_ts, c_gen, c_exp, c_user = cached
        if c_gen == _AUTH_CACHE_GEN and (now_m - c_ts) < _AUTH_CACHE_TTL_SEC and now_wall <= c_exp:
            return dict(c_user)
        _TOKEN_USER_CACHE.pop(tok_hash, None)

    payload = _verify_session_payload(token)
    if payload is None:
        return None
    uid = payload["uid"]
    token_pw = payload.get("pw")
    gen_at_read = _AUTH_CACHE_GEN
    with get_db() as conn:
        row = conn.execute(
            """
            SELECT u.id, u.username, u.first_name, u.last_name, u.password_hash, u.role, u.custom_role_id, u.is_active,
                   u.allow_hd, u.rename_mode, u.allow_archive, u.allow_archive_download, u.allow_audit_log, u.allow_server_stats, u.archive_override,
                   u.session_ttl_minutes, u.session_ttl_override, COALESCE(u.token_version, 1) AS token_version, u.created_at,
                   r.name AS custom_role_name,
                   r.allow_hd AS role_allow_hd,
                   r.rename_mode AS role_rename_mode,
                   r.allow_reorder AS role_allow_reorder,
                   r.allow_fullscreen AS role_allow_fullscreen,
                   r.allow_archive AS role_allow_archive,
                   r.allow_archive_download AS role_allow_archive_download,
                   r.allow_audit_log AS role_allow_audit_log,
                   r.allow_server_stats AS role_allow_server_stats,
                   r.session_ttl_minutes AS role_session_ttl_minutes
            FROM users u
            LEFT JOIN roles r ON r.id = u.custom_role_id
            WHERE u.id = ?
            """,
            (uid,),
        ).fetchone()
        user = row_to_dict(row)
        if not user or not user["is_active"]:
            return None
        expected_pw = _password_fingerprint(user.pop("password_hash", ""))
        if not token_pw or not hmac.compare_digest(str(token_pw), expected_pw):
            return None
        cur_tv = int(user.pop("token_version", 1) or 1)
        tok_tv = int(payload.get("tv", 1) or 1)
        if tok_tv != cur_tv:
            return None
        # Enforce updated session TTL dynamically on sessions issued with 'iat'
        eff_exp = int(payload.get("exp", now_wall + 60))
        tok_iat = payload.get("iat")
        if tok_iat is not None:
            if user["role"] != "admin" and user.get("custom_role_id"):
                if user.get("session_ttl_override") is not None:
                    eff_mins = int(user["session_ttl_override"])
                elif user.get("role_session_ttl_minutes") is not None:
                    eff_mins = int(user["role_session_ttl_minutes"])
                else:
                    eff_mins = int(user.get("session_ttl_minutes") if user.get("session_ttl_minutes") is not None else 10080)
            else:
                eff_mins = int(user.get("session_ttl_minutes") if user.get("session_ttl_minutes") is not None else 10080)
            eff_ttl_sec = 60 * 60 * 24 * 365 if eff_mins <= 0 else max(60, eff_mins * 60)
            dyn_exp = int(tok_iat) + eff_ttl_sec
            if dyn_exp < now_wall:
                return None
            eff_exp = min(eff_exp, dyn_exp)
        # Compute effective feature permissions
        if user["role"] == "admin":
            user["allow_hd"] = 1
            user["rename_mode"] = "global"
            user["allow_reorder"] = 1
            user["allow_fullscreen"] = 1
            user["allow_archive"] = 1
            user["allow_archive_download"] = 1
            user["allow_audit_log"] = 1
            user["allow_server_stats"] = 1
        elif user.get("custom_role_id") and user.get("custom_role_name"):
            user["allow_hd"] = user["role_allow_hd"]
            user["rename_mode"] = user["role_rename_mode"]
            user["allow_reorder"] = user["role_allow_reorder"]
            user["allow_fullscreen"] = user["role_allow_fullscreen"]
            user["allow_audit_log"] = 1 if user.get("role_allow_audit_log") else 0
            user["allow_server_stats"] = 1 if user.get("role_allow_server_stats") else 0
            if user.get("session_ttl_override") is not None:
                user["session_ttl_minutes"] = user["session_ttl_override"]
            else:
                user["session_ttl_minutes"] = user["role_session_ttl_minutes"]
            ov = user.get("archive_override")
            if ov is not None:
                user["allow_archive"] = 1 if int(ov) >= 1 else 0
                user["allow_archive_download"] = 1 if int(ov) >= 2 else 0
            else:
                user["allow_archive"] = 1 if user.get("role_allow_archive") else 0
                user["allow_archive_download"] = 1 if (user["allow_archive"] and user.get("role_allow_archive_download")) else 0
        else:
            user["allow_reorder"] = 1
            user["allow_fullscreen"] = 1
            user["allow_audit_log"] = 1 if user.get("allow_audit_log") else 0
            user["allow_server_stats"] = 1 if user.get("allow_server_stats") else 0
            ov = user.get("archive_override")
            if ov is not None:
                user["allow_archive"] = 1 if int(ov) >= 1 else 0
                user["allow_archive_download"] = 1 if int(ov) >= 2 else 0
            else:
                user["allow_archive"] = 1 if user.get("allow_archive") else 0
                user["allow_archive_download"] = 1 if (user["allow_archive"] and user.get("allow_archive_download")) else 0
        for k in (
            "role_allow_hd",
            "role_rename_mode",
            "role_allow_reorder",
            "role_allow_fullscreen",
            "role_allow_archive",
            "role_allow_archive_download",
            "role_allow_audit_log",
            "role_allow_server_stats",
            "role_session_ttl_minutes",
        ):
            user.pop(k, None)
        if gen_at_read == _AUTH_CACHE_GEN:
            if len(_TOKEN_USER_CACHE) > 2048:
                _TOKEN_USER_CACHE.clear()
            _TOKEN_USER_CACHE[tok_hash] = (now_m, gen_at_read, eff_exp, dict(user))
        return user


def get_current_user(
    cctv_session: Optional[str] = Cookie(default=None, alias=SESSION_COOKIE_NAME),
) -> Dict[str, Any]:
    user = load_user_by_token(cctv_session)
    if not user:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Требуется авторизация")
    touch_user_seen(int(user["id"]))
    return user


def require_admin(user: Dict[str, Any] = Depends(get_current_user)) -> Dict[str, Any]:
    if user["role"] != "admin":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Недостаточно прав (нужна роль admin)")
    return user


def require_audit_access(user: Dict[str, Any] = Depends(get_current_user)) -> Dict[str, Any]:
    if user["role"] == "admin" or bool(user.get("allow_audit_log")):
        return user
    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail="Недостаточно прав для просмотра журнала безопасности",
    )


def require_server_stats_access(user: Dict[str, Any] = Depends(get_current_user)) -> Dict[str, Any]:
    if user["role"] == "admin" or bool(user.get("allow_server_stats")):
        return user
    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail="Недостаточно прав для просмотра нагрузки сервера",
    )


def user_can_view_camera(user: Dict[str, Any], camera_id: int) -> bool:
    uid = int(user["id"])
    role = str(user.get("role") or "user")
    crid = user.get("custom_role_id")
    cache_key = (uid, int(camera_id), role, int(crid) if crid is not None else None)
    now_m = time.monotonic()
    cached = _CAM_VIEW_CACHE.get(cache_key)
    if cached is not None:
        c_ts, c_gen, c_allowed = cached
        if c_gen == _AUTH_CACHE_GEN and (now_m - c_ts) < _AUTH_CACHE_TTL_SEC:
            return c_allowed
        _CAM_VIEW_CACHE.pop(cache_key, None)

    gen_at_read = _AUTH_CACHE_GEN
    allowed = False
    with get_db() as conn:
        cam = conn.execute("SELECT id, enabled FROM cameras WHERE id = ?", (camera_id,)).fetchone()
        if cam and cam["enabled"]:
            if role == "admin":
                allowed = True
            else:
                if crid:
                    rperm = conn.execute(
                        "SELECT 1 FROM role_camera_permissions WHERE role_id = ? AND camera_id = ?",
                        (crid, camera_id),
                    ).fetchone()
                    if rperm is not None:
                        allowed = True
                if not allowed:
                    perm = conn.execute(
                        "SELECT 1 FROM user_camera_permissions WHERE user_id = ? AND camera_id = ?",
                        (uid, camera_id),
                    ).fetchone()
                    allowed = perm is not None

    if gen_at_read == _AUTH_CACHE_GEN:
        if len(_CAM_VIEW_CACHE) > 8192:
            _CAM_VIEW_CACHE.clear()
        _CAM_VIEW_CACHE[cache_key] = (now_m, gen_at_read, allowed)
    return allowed


def user_can_archive_camera(user: Dict[str, Any], camera_id: int) -> bool:
    if not user_can_view_camera(user, camera_id):
        return False
    if user["role"] == "admin":
        return True
    if not user.get("allow_archive"):
        return False
    # Explicit per-user archive override (1 = view, 2 = view + MP4) applies to all cameras the user can view
    ov = user.get("archive_override")
    if ov is not None and int(ov) >= 1:
        return True
    with get_db() as conn:
        # Check explicit per-camera archive grant in role or user permissions
        if user.get("custom_role_id"):
            rperm = conn.execute(
                "SELECT allow_archive FROM role_camera_permissions WHERE role_id = ? AND camera_id = ?",
                (user["custom_role_id"], camera_id),
            ).fetchone()
            if rperm is not None and rperm["allow_archive"]:
                return True
        uperm = conn.execute(
            "SELECT allow_archive FROM user_camera_permissions WHERE user_id = ? AND camera_id = ?",
            (user["id"], camera_id),
        ).fetchone()
        if uperm is not None and uperm["allow_archive"]:
            return True
    return False


def user_can_download_camera(user: Dict[str, Any], camera_id: int) -> bool:
    if not user_can_archive_camera(user, camera_id):
        return False
    if user["role"] == "admin":
        return True
    if not user.get("allow_archive_download"):
        return False
    # Explicit per-user archive override (2 = view + MP4) applies to all cameras the user can view
    ov = user.get("archive_override")
    if ov is not None and int(ov) >= 2:
        return True
    with get_db() as conn:
        if user.get("custom_role_id"):
            rperm = conn.execute(
                "SELECT allow_download FROM role_camera_permissions WHERE role_id = ? AND camera_id = ?",
                (user["custom_role_id"], camera_id),
            ).fetchone()
            if rperm is not None and rperm["allow_download"]:
                return True
        uperm = conn.execute(
            "SELECT allow_download FROM user_camera_permissions WHERE user_id = ? AND camera_id = ?",
            (user["id"], camera_id),
        ).fetchone()
        if uperm is not None and uperm["allow_download"]:
            return True
    return False
