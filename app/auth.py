import base64
import hashlib
import hmac
import json
import os
import secrets
import time
from datetime import datetime, timezone
from typing import Any, Callable, Dict, List, Optional, Set, Tuple

from fastapi import Cookie, Depends, HTTPException, Request, status

from db import SECRET_KEY, get_db, row_to_dict

SESSION_COOKIE_NAME = "cctv_session"
SESSION_TTL_SECONDS = 60 * 60 * 24 * 7  # 7 days

_ONLINE_WINDOW_SEC = 90.0
_SEEN_DB_INTERVAL_SEC = 60.0
_USER_LAST_SEEN: Dict[int, float] = {}
_USER_LAST_DB_SEEN: Dict[int, float] = {}
_USER_LOGGED_OUT: Dict[int, float] = {}
_DIRTY_SEEN_UIDS: Set[int] = set()

# Per-device session presence & revocation tracking
_SESSION_LAST_SEEN: Dict[str, Tuple[int, float]] = {}   # jti -> (uid, wall_ts)
_SESSION_LAST_DB_SEEN: Dict[str, float] = {}            # jti -> last flush ts
_DIRTY_SEEN_JTIS: Set[str] = set()
_KNOWN_ACTIVE_JTIS: Set[str] = set()

# Exact revoked session tokens / JTIs so logout & per-device kick take effect immediately
_REVOKED_TOKENS: Dict[str, int] = {}
_REVOKED_JTIS: Dict[str, int] = {}

_CLIENT_IP_RESOLVER: Optional[Callable[[Request], str]] = None


def set_client_ip_resolver(fn: Callable[[Request], str]) -> None:
    global _CLIENT_IP_RESOLVER
    _CLIENT_IP_RESOLVER = fn


def _resolve_request_ip(request: Optional[Request]) -> str:
    if request is None:
        return ""
    if _CLIENT_IP_RESOLVER is not None:
        try:
            return _CLIENT_IP_RESOLVER(request) or ""
        except Exception:
            pass
    return request.client.host if (request.client and request.client.host) else ""


def parse_user_agent(ua: str) -> Tuple[str, str]:
    """Return (human_readable_device_label, device_type['mobile'|'tablet'|'desktop'])."""
    raw = (ua or "").strip()
    if not raw:
        return ("Браузер · Неизвестная ОС", "desktop")
    low = raw.lower()

    # OS & device type
    if "iphone" in low:
        os_name, dev_type = "iPhone", "mobile"
    elif "ipad" in low:
        os_name, dev_type = "iPad", "tablet"
    elif "android" in low:
        if "mobile" in low:
            os_name, dev_type = "Android", "mobile"
        else:
            os_name, dev_type = "Android Tablet", "tablet"
    elif "windows nt 10.0" in low:
        os_name, dev_type = "Windows 10/11", "desktop"
    elif "windows nt 6.3" in low:
        os_name, dev_type = "Windows 8.1", "desktop"
    elif "windows nt 6.1" in low:
        os_name, dev_type = "Windows 7", "desktop"
    elif "windows" in low:
        os_name, dev_type = "Windows", "desktop"
    elif "mac os x" in low or "macintosh" in low:
        os_name, dev_type = "macOS", "desktop"
    elif "cros" in low:
        os_name, dev_type = "ChromeOS", "desktop"
    elif "linux" in low or "x11" in low:
        os_name, dev_type = "Linux", "desktop"
    else:
        os_name, dev_type = "Устройство", "desktop"

    # Browser detection (order matters because Chrome/Safari tokens appear in many UAs)
    if "yabrowser/" in low:
        br = "Яндекс Браузер"
    elif "edg/" in low or "edga/" in low or "edgios/" in low:
        br = "Edge"
    elif "opr/" in low or "opera" in low:
        br = "Opera"
    elif "vivaldi/" in low:
        br = "Vivaldi"
    elif "samsungbrowser/" in low:
        br = "Samsung Internet"
    elif "firefox/" in low or "fxios/" in low:
        br = "Firefox"
    elif "crios/" in low or "chrome/" in low or "chromium/" in low:
        br = "Chrome"
    elif "safari/" in low:
        br = "Safari"
    elif "curl/" in low:
        br = "curl"
    else:
        br = "Браузер"

    return (f"{br} · {os_name}", dev_type)


def _token_jti_from_payload(token: str, payload: Dict[str, Any]) -> str:
    j = str(payload.get("jti") or "").strip()
    if j:
        return j
    return "leg_" + hashlib.sha256(token.encode("utf-8")).hexdigest()[:12]


def extract_token_jti(token: Optional[str]) -> Optional[str]:
    if not token:
        return None
    payload = _verify_session_payload(token)
    if not payload:
        return None
    return _token_jti_from_payload(token, payload)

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


def _recompute_user_online_after_session_end(user_id: int) -> None:
    uid = int(user_id)
    now = time.time()
    best_ts = 0.0
    for _j, (suid, sts) in list(_SESSION_LAST_SEEN.items()):
        if suid == uid and sts > best_ts:
            best_ts = sts
    if best_ts > 0.0 and (now - best_ts) <= _ONLINE_WINDOW_SEC:
        _USER_LAST_SEEN[uid] = best_ts
        _USER_LOGGED_OUT.pop(uid, None)
    else:
        _USER_LAST_SEEN.pop(uid, None)
        _USER_LOGGED_OUT[uid] = now


def register_user_session(
    token: str,
    user_id: int,
    ip: str = "",
    user_agent: str = "",
    adopt_only: bool = False,
) -> Optional[str]:
    """Persist a per-device session record for a newly issued (or adopted) session cookie."""
    payload = _verify_session_payload(token)
    if not payload:
        return None
    uid = int(user_id)
    jti = _token_jti_from_payload(token, payload)
    tv = int(payload.get("tv", 1) or 1)
    exp = int(payload.get("exp", int(time.time()) + 3600))
    clean_ip = str(ip or "")[:64]
    clean_ua = str(user_agent or "")[:512]
    dev_label, dev_type = parse_user_agent(clean_ua)
    now = time.time()
    try:
        with get_db() as conn:
            if adopt_only:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO user_sessions
                        (jti, user_id, token_version, ip, user_agent, device_label, device_type, expires_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (jti, uid, tv, clean_ip, clean_ua, dev_label, dev_type, exp),
                )
            else:
                conn.execute(
                    """
                    INSERT OR REPLACE INTO user_sessions
                        (jti, user_id, token_version, ip, user_agent, device_label, device_type, created_at, last_seen_at, expires_at, revoked_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'), ?, NULL)
                    """,
                    (jti, uid, tv, clean_ip, clean_ua, dev_label, dev_type, exp),
                )
                # Keep at most 60 active sessions per user
                conn.execute(
                    """
                    DELETE FROM user_sessions
                    WHERE user_id = ? AND revoked_at IS NULL AND jti NOT IN (
                        SELECT jti FROM user_sessions
                        WHERE user_id = ? AND revoked_at IS NULL
                        ORDER BY last_seen_at DESC LIMIT 60
                    )
                    """,
                    (uid, uid),
                )
    except Exception:
        return None
    _KNOWN_ACTIVE_JTIS.add(jti)
    _SESSION_LAST_SEEN[jti] = (uid, now)
    _SESSION_LAST_DB_SEEN[jti] = now
    _USER_LAST_SEEN[uid] = now
    _USER_LOGGED_OUT.pop(uid, None)
    return jti


def ensure_session_tracked(
    token: Optional[str],
    user_id: int,
    ip: str = "",
    user_agent: str = "",
) -> Optional[str]:
    """O(1) fast-path presence update; auto-adopts pre-upgrade cookies into user_sessions once."""
    if not token:
        touch_user_seen(user_id)
        return None
    jti = extract_token_jti(token)
    if not jti:
        touch_user_seen(user_id)
        return None
    if jti not in _KNOWN_ACTIVE_JTIS:
        register_user_session(token, user_id, ip=ip, user_agent=user_agent, adopt_only=True)
    touch_user_seen(user_id, jti=jti)
    return jti


def revoke_single_token(token: Optional[str]) -> Optional[str]:
    if not token:
        return None
    payload = _verify_session_payload(token)
    if not payload:
        return None
    now_i = int(time.time())
    exp_i = int(payload.get("exp", now_i + 60))
    jti = _token_jti_from_payload(token, payload)
    uid = int(payload["uid"])
    if exp_i > now_i:
        tok_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
        _REVOKED_TOKENS[tok_hash] = exp_i
        _REVOKED_JTIS[jti] = exp_i
        if len(_REVOKED_TOKENS) > 4096 or len(_REVOKED_JTIS) > 4096:
            prune_revoked_tokens()
    _SESSION_LAST_SEEN.pop(jti, None)
    _SESSION_LAST_DB_SEEN.pop(jti, None)
    _KNOWN_ACTIVE_JTIS.discard(jti)
    _DIRTY_SEEN_JTIS.discard(jti)
    try:
        with get_db() as conn:
            conn.execute(
                "UPDATE user_sessions SET revoked_at = datetime('now') WHERE jti = ? AND revoked_at IS NULL",
                (jti,),
            )
    except Exception:
        pass
    _recompute_user_online_after_session_end(uid)
    invalidate_auth_cache()
    return jti


def revoke_user_session_by_jti(user_id: int, jti: str) -> Optional[Dict[str, Any]]:
    """Revoke ONE specific device session for a user; leaves all other devices untouched."""
    uid = int(user_id)
    clean_jti = (jti or "").strip()
    if not clean_jti or len(clean_jti) > 64:
        return None
    with get_db() as conn:
        row = conn.execute(
            """
            SELECT jti, ip, device_label, expires_at, revoked_at
            FROM user_sessions
            WHERE jti = ? AND user_id = ?
            """,
            (clean_jti, uid),
        ).fetchone()
        if not row or row["revoked_at"] is not None:
            return None
        conn.execute(
            "UPDATE user_sessions SET revoked_at = datetime('now') WHERE jti = ? AND user_id = ?",
            (clean_jti, uid),
        )
        info = {
            "jti": row["jti"],
            "ip": row["ip"],
            "device_label": row["device_label"],
            "expires_at": int(row["expires_at"] or 0),
        }
    now_i = int(time.time())
    _REVOKED_JTIS[clean_jti] = max(info["expires_at"], now_i + 300)
    _SESSION_LAST_SEEN.pop(clean_jti, None)
    _SESSION_LAST_DB_SEEN.pop(clean_jti, None)
    _KNOWN_ACTIVE_JTIS.discard(clean_jti)
    _DIRTY_SEEN_JTIS.discard(clean_jti)
    _recompute_user_online_after_session_end(uid)
    invalidate_auth_cache()
    return info


def revoke_other_user_sessions(user_id: int, keep_jti: Optional[str]) -> int:
    """Revoke every active device session of user_id except keep_jti."""
    uid = int(user_id)
    now_i = int(time.time())
    revoked_rows: List[Tuple[str, int]] = []
    with get_db() as conn:
        if keep_jti:
            rows = conn.execute(
                "SELECT jti, expires_at FROM user_sessions WHERE user_id = ? AND revoked_at IS NULL AND jti != ?",
                (uid, keep_jti),
            ).fetchall()
            conn.execute(
                "UPDATE user_sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL AND jti != ?",
                (uid, keep_jti),
            )
        else:
            rows = conn.execute(
                "SELECT jti, expires_at FROM user_sessions WHERE user_id = ? AND revoked_at IS NULL",
                (uid,),
            ).fetchall()
            conn.execute(
                "UPDATE user_sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL",
                (uid,),
            )
        for r in rows:
            revoked_rows.append((str(r["jti"]), int(r["expires_at"] or 0)))
    for rjti, rexp in revoked_rows:
        _REVOKED_JTIS[rjti] = max(rexp, now_i + 300)
        _SESSION_LAST_SEEN.pop(rjti, None)
        _SESSION_LAST_DB_SEEN.pop(rjti, None)
        _KNOWN_ACTIVE_JTIS.discard(rjti)
        _DIRTY_SEEN_JTIS.discard(rjti)
    if revoked_rows:
        _recompute_user_online_after_session_end(uid)
        invalidate_auth_cache()
    return len(revoked_rows)


def prune_revoked_tokens() -> None:
    now_i = int(time.time())
    for k in [k for k, exp_i in _REVOKED_TOKENS.items() if exp_i <= now_i]:
        _REVOKED_TOKENS.pop(k, None)
    for k in [k for k, exp_i in _REVOKED_JTIS.items() if exp_i <= now_i]:
        _REVOKED_JTIS.pop(k, None)


def prune_auth_runtime_state(max_idle_sec: float = 86400.0) -> None:
    """Prune stale in-memory presence/session tracking entries so long-running uptime stays bounded."""
    prune_revoked_tokens()
    now = time.time()
    cutoff = now - max(300.0, float(max_idle_sec))
    stale_jtis = [j for j, (_, ts) in list(_SESSION_LAST_SEEN.items()) if ts < cutoff]
    for j in stale_jtis:
        _SESSION_LAST_SEEN.pop(j, None)
        _SESSION_LAST_DB_SEEN.pop(j, None)
        _KNOWN_ACTIVE_JTIS.discard(j)
    for j in [j for j, ts in list(_SESSION_LAST_DB_SEEN.items()) if ts < cutoff]:
        _SESSION_LAST_DB_SEEN.pop(j, None)
    if len(_KNOWN_ACTIVE_JTIS) > 8192:
        _KNOWN_ACTIVE_JTIS.intersection_update(_SESSION_LAST_SEEN.keys())
    for u in [u for u, ts in list(_USER_LAST_SEEN.items()) if ts < cutoff]:
        _USER_LAST_SEEN.pop(u, None)
    for u in [u for u, ts in list(_USER_LAST_DB_SEEN.items()) if ts < cutoff]:
        _USER_LAST_DB_SEEN.pop(u, None)
    for u in [u for u, ts in list(_USER_LOGGED_OUT.items()) if ts < cutoff]:
        _USER_LOGGED_OUT.pop(u, None)


def touch_user_seen(user_id: int, jti: Optional[str] = None) -> None:
    """O(1) non-blocking presence update; batched to SQLite off the event loop by flush_dirty_user_seen."""
    uid = int(user_id)
    now = time.time()
    _USER_LAST_SEEN[uid] = now
    _USER_LOGGED_OUT.pop(uid, None)
    if now - _USER_LAST_DB_SEEN.get(uid, 0.0) >= _SEEN_DB_INTERVAL_SEC:
        _USER_LAST_DB_SEEN[uid] = now
        _DIRTY_SEEN_UIDS.add(uid)
    if jti:
        _SESSION_LAST_SEEN[jti] = (uid, now)
        if now - _SESSION_LAST_DB_SEEN.get(jti, 0.0) >= _SEEN_DB_INTERVAL_SEC:
            _SESSION_LAST_DB_SEEN[jti] = now
            _DIRTY_SEEN_JTIS.add(jti)


def flush_dirty_user_seen() -> int:
    """Batch-persist dirty last_seen_at timestamps (users + sessions) in one single SQLite transaction."""
    if not _DIRTY_SEEN_UIDS and not _DIRTY_SEEN_JTIS:
        return 0
    uid_batch = set(_DIRTY_SEEN_UIDS)
    _DIRTY_SEEN_UIDS.difference_update(uid_batch)
    jti_batch = set(_DIRTY_SEEN_JTIS)
    _DIRTY_SEEN_JTIS.difference_update(jti_batch)
    uids = list(uid_batch)
    jtis = list(jti_batch)
    if not uids and not jtis:
        return 0
    try:
        with get_db() as conn:
            if uids:
                placeholders = ",".join("?" for _ in uids)
                conn.execute(
                    f"UPDATE users SET last_seen_at = datetime('now') WHERE id IN ({placeholders})",
                    uids,
                )
            if jtis:
                jplaceholders = ",".join("?" for _ in jtis)
                conn.execute(
                    f"UPDATE user_sessions SET last_seen_at = datetime('now') WHERE jti IN ({jplaceholders}) AND revoked_at IS NULL",
                    jtis,
                )
        return len(uids) + len(jtis)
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
    for j in [j for j, (suid, _) in list(_SESSION_LAST_SEEN.items()) if suid == uid]:
        _SESSION_LAST_SEEN.pop(j, None)
        _SESSION_LAST_DB_SEEN.pop(j, None)
        _KNOWN_ACTIVE_JTIS.discard(j)
        _DIRTY_SEEN_JTIS.discard(j)
    try:
        with get_db() as conn:
            conn.execute(
                "UPDATE users SET token_version = COALESCE(token_version, 1) + 1 WHERE id = ?",
                (uid,),
            )
            conn.execute(
                "UPDATE user_sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL",
                (uid,),
            )
    except Exception:
        pass
    invalidate_auth_cache()


def mark_user_sessions_revoked_in_db(user_id: int) -> None:
    """Mark existing session rows as revoked (e.g. after password change bumps token_version)."""
    uid = int(user_id)
    for j in [j for j, (suid, _) in list(_SESSION_LAST_SEEN.items()) if suid == uid]:
        _SESSION_LAST_SEEN.pop(j, None)
        _SESSION_LAST_DB_SEEN.pop(j, None)
        _KNOWN_ACTIVE_JTIS.discard(j)
        _DIRTY_SEEN_JTIS.discard(j)
    try:
        with get_db() as conn:
            conn.execute(
                "UPDATE user_sessions SET revoked_at = datetime('now') WHERE user_id = ? AND revoked_at IS NULL",
                (uid,),
            )
    except Exception:
        pass


def list_user_sessions(
    user_id: int,
    current_jti: Optional[str] = None,
    stream_counts: Optional[Dict[str, int]] = None,
) -> List[Dict[str, Any]]:
    """Return all active (non-revoked, non-expired) per-device sessions for a user."""
    uid = int(user_id)
    now_wall = time.time()
    now_i = int(now_wall)
    sc = stream_counts or {}
    with get_db() as conn:
        urow = conn.execute(
            "SELECT COALESCE(token_version, 1) AS token_version, is_active FROM users WHERE id = ?",
            (uid,),
        ).fetchone()
        if not urow or not urow["is_active"]:
            return []
        cur_tv = int(urow["token_version"] or 1)
        rows = conn.execute(
            """
            SELECT jti, ip, user_agent, device_label, device_type, created_at, last_seen_at, expires_at
            FROM user_sessions
            WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ? AND token_version = ?
            ORDER BY last_seen_at DESC, created_at DESC
            """,
            (uid, now_i, cur_tv),
        ).fetchall()

    eff_ttl = resolve_user_ttl_seconds(uid)
    out: List[Dict[str, Any]] = []
    for r in rows:
        jti = str(r["jti"])
        if jti in _REVOKED_JTIS and _REVOKED_JTIS[jti] > now_i:
            continue
        created_str = str(r["created_at"] or "")
        # Filter out sessions expired under dynamically shortened user/role TTL
        eff_exp = int(r["expires_at"] or 0)
        if created_str:
            try:
                c_dt = datetime.strptime(created_str[:19], "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
                dyn_exp = int(c_dt.timestamp()) + eff_ttl
                if dyn_exp <= now_i:
                    continue
                eff_exp = min(eff_exp, dyn_exp)
            except Exception:
                pass

        mem_entry = _SESSION_LAST_SEEN.get(jti)
        mem_ts = mem_entry[1] if mem_entry else None
        last_seen_str = str(r["last_seen_at"] or created_str)
        if mem_ts is not None:
            mem_iso = datetime.fromtimestamp(mem_ts, tz=timezone.utc).strftime("%Y-%m-%d %H:%M:%S")
            if mem_iso > last_seen_str:
                last_seen_str = mem_iso
        active_streams = int(sc.get(jti, 0))
        is_on = active_streams > 0
        if not is_on and mem_ts is not None:
            is_on = (now_wall - mem_ts) <= _ONLINE_WINDOW_SEC
        if not is_on and last_seen_str:
            try:
                s_dt = datetime.strptime(last_seen_str[:19], "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc)
                is_on = (now_wall - s_dt.timestamp()) <= _ONLINE_WINDOW_SEC
            except Exception:
                pass

        sort_ts = mem_ts if mem_ts is not None else 0.0
        if sort_ts <= 0.0 and last_seen_str:
            try:
                sort_ts = datetime.strptime(last_seen_str[:19], "%Y-%m-%d %H:%M:%S").replace(tzinfo=timezone.utc).timestamp()
            except Exception:
                sort_ts = 0.0

        out.append(
            {
                "jti": jti,
                "ip": str(r["ip"] or ""),
                "user_agent": str(r["user_agent"] or ""),
                "device_label": str(r["device_label"] or "Браузер"),
                "device_type": str(r["device_type"] or "desktop"),
                "created_at": created_str,
                "last_seen_at": last_seen_str,
                "expires_at": datetime.fromtimestamp(eff_exp, tz=timezone.utc).strftime("%Y-%m-%d %H:%M:%S"),
                "is_current": bool(current_jti and jti == current_jti),
                "is_online": is_on,
                "active_streams": active_streams,
                "_sort_ts": sort_ts,
            }
        )
    out.sort(key=lambda s: (0 if s["is_current"] else 1, 0 if s["is_online"] else 1, -float(s["_sort_ts"])))
    for s in out:
        s.pop("_sort_ts", None)
    return out


def get_active_session_counts() -> Dict[int, Dict[str, Any]]:
    """Return active non-revoked session counts & latest device/IP per user_id in one SQL query."""
    now_i = int(time.time())
    res: Dict[int, Dict[str, Any]] = {}
    try:
        with get_db() as conn:
            rows = conn.execute(
                """
                SELECT s.user_id, s.jti, s.ip, s.device_label, s.last_seen_at
                FROM user_sessions s
                INNER JOIN users u ON u.id = s.user_id
                WHERE u.is_active = 1
                  AND s.revoked_at IS NULL
                  AND s.expires_at > ?
                  AND s.token_version = COALESCE(u.token_version, 1)
                ORDER BY s.last_seen_at DESC, s.created_at DESC
                """,
                (now_i,),
            ).fetchall()
        for r in rows:
            jti = str(r["jti"])
            if jti in _REVOKED_JTIS and _REVOKED_JTIS[jti] > now_i:
                continue
            uid = int(r["user_id"])
            entry = res.get(uid)
            if entry is None:
                res[uid] = {
                    "count": 1,
                    "last_ip": str(r["ip"] or ""),
                    "last_device": str(r["device_label"] or ""),
                }
            else:
                entry["count"] += 1
    except Exception:
        pass
    return res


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
        jti = _token_jti_from_payload(token, payload)
        rev_jti_exp = _REVOKED_JTIS.get(jti)
        if rev_jti_exp is not None:
            if rev_jti_exp > int(time.time()):
                return None
            _REVOKED_JTIS.pop(jti, None)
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
        jti = _token_jti_from_payload(token, payload)
        sess_row = conn.execute(
            "SELECT revoked_at FROM user_sessions WHERE jti = ?",
            (jti,),
        ).fetchone()
        if sess_row is not None:
            if sess_row["revoked_at"] is not None:
                _REVOKED_JTIS[jti] = max(int(payload.get("exp", now_wall + 60)), now_wall + 60)
                return None
            _KNOWN_ACTIVE_JTIS.add(jti)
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
    request: Request,
    cctv_session: Optional[str] = Cookie(default=None, alias=SESSION_COOKIE_NAME),
) -> Dict[str, Any]:
    user = load_user_by_token(cctv_session)
    if not user:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Требуется авторизация")
    ensure_session_tracked(
        cctv_session,
        int(user["id"]),
        ip=_resolve_request_ip(request),
        user_agent=request.headers.get("user-agent", ""),
    )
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
