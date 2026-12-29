import asyncio
import base64
import hashlib
import ipaddress
import json
import logging
import os
import re
import secrets
import socket
import time
from contextlib import asynccontextmanager
from datetime import date as date_type, datetime, timezone
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import quote, urlparse

import httpx
import websockets
from cryptography.fernet import Fernet, InvalidToken
from fastapi import Depends, FastAPI, HTTPException, Query, Request, Response, WebSocket, WebSocketDisconnect, status
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from archive import (
    build_archive_stream_response,
    build_day_events_from_segments,
    cancel_export_job,
    cleanup_expired_export_jobs,
    close_archive_http_client,
    extract_archive_event_thumb,
    get_archive_days,
    get_archive_timeline,
    get_export_job_file,
    get_export_job_status,
    probe_recorder_archive,
    prune_archive_caches,
    start_export_job,
)
from auth import (
    SESSION_COOKIE_NAME,
    create_session_token,
    ensure_session_tracked,
    extract_token_jti,
    flush_dirty_user_seen,
    get_active_session_counts,
    get_auth_cache_gen,
    get_current_user,
    invalidate_auth_cache,
    is_user_online,
    list_user_sessions,
    load_user_by_token,
    mark_user_offline,
    mark_user_sessions_revoked_in_db,
    prune_auth_runtime_state,
    prune_revoked_tokens,
    record_user_login,
    register_auth_invalidation_hook,
    register_user_session,
    require_admin,
    require_audit_access,
    require_server_stats_access,
    resolve_user_ttl_seconds,
    revoke_other_user_sessions,
    revoke_single_token,
    revoke_user_session_by_jti,
    revoke_user_sessions,
    set_client_ip_resolver,
    touch_user_seen,
    user_can_archive_camera,
    user_can_download_camera,
    user_can_view_camera,
)
from db import (
    DB_PATH,
    VENDOR_PRESETS,
    build_rtsp_url,
    cleanup_old_audit_log,
    cleanup_old_event_cache,
    cleanup_old_sessions,
    decrypt_secret,
    encrypt_secret,
    get_db,
    hash_password,
    init_db,
    mask_rtsp_url,
    record_audit_event,
    row_to_dict,
    rows_to_list,
    verify_password,
)
from go2rtc import GO2RTC_URL, stream_name_for, sync_all_streams
from stream_hub import canonicalize_mse_codecs, stream_hub_manager

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
logger = logging.getLogger("cctv.app")


async def _probe_unknown_recorders_bg():
    try:
        with get_db() as conn:
            rows = conn.execute(
                "SELECT id, host, rtsp_port, username, password, vendor_preset FROM recorders WHERE archive_support = 'unknown' OR archive_support = ''"
            ).fetchall()
            recs = [dict(r) for r in rows]
        for r in recs:
            res = await probe_recorder_archive(
                r["host"],
                r["rtsp_port"],
                r["username"],
                decrypt_secret(r["password"]),
                r["vendor_preset"],
            )
            with get_db() as conn:
                conn.execute(
                    "UPDATE recorders SET archive_support = ?, archive_driver = ?, archive_note = ? WHERE id = ?",
                    (res["archive_support"], res["archive_driver"], res["archive_note"], r["id"]),
                )
    except Exception as exc:
        logger.debug("Background archive probe error: %s", exc)


_SHARED_HTTP_CLIENT: Optional[httpx.AsyncClient] = None


def _get_shared_http_client() -> httpx.AsyncClient:
    global _SHARED_HTTP_CLIENT
    if _SHARED_HTTP_CLIENT is None or _SHARED_HTTP_CLIENT.is_closed:
        _SHARED_HTTP_CLIENT = httpx.AsyncClient(
            limits=httpx.Limits(max_connections=64, max_keepalive_connections=24, keepalive_expiry=30.0),
            timeout=httpx.Timeout(connect=5.0, read=10.0, write=5.0, pool=5.0),
            follow_redirects=False,
        )
    return _SHARED_HTTP_CLIENT


# Lightweight camera stream metadata cache (enabled, has_sub) cleared on any camera/recorder mutation
_CAM_STREAM_CACHE_TTL_SEC = 15.0
_CAM_STREAM_CACHE: Dict[int, Tuple[float, int, Optional[Tuple[bool, bool]]]] = {}

# Short-TTL shared snapshot JPEG cache + per-stream singleflight lock + short failure cache
_SNAPSHOT_CACHE_TTL_SEC = 2.0
_SNAPSHOT_FAIL_TTL_SEC = 4.0
_SNAPSHOT_CACHE: Dict[str, Tuple[float, bytes]] = {}
_SNAPSHOT_FAIL_CACHE: Dict[str, float] = {}
_SNAPSHOT_LOCKS: Dict[str, asyncio.Lock] = {}

# Active WebSocket sessions watched by ONE global background loop (replaces N per-stream DB watchdogs)
# sid -> (token, jti, uid, camera_id, use_quality, has_sub, revoke_event, revoke_code_box)
_WS_SESSION_SEQ = 0
_ACTIVE_WS_SESSIONS: Dict[int, Tuple[Optional[str], Optional[str], int, int, str, bool, asyncio.Event, List[int]]] = {}
_AUTH_INVALIDATE_EVENT: Optional[asyncio.Event] = None
_AUTH_EVENT_LOOP: Optional[asyncio.AbstractEventLoop] = None


def _active_ws_counts_by_jti() -> Dict[str, int]:
    counts: Dict[str, int] = {}
    for _sid, entry in list(_ACTIVE_WS_SESSIONS.items()):
        jti = entry[1]
        if jti:
            counts[jti] = counts.get(jti, 0) + 1
    return counts


def _on_auth_cache_invalidated() -> None:
    _CAM_STREAM_CACHE.clear()
    _SNAPSHOT_CACHE.clear()
    _SNAPSHOT_FAIL_CACHE.clear()
    loop = _AUTH_EVENT_LOOP
    ev = _AUTH_INVALIDATE_EVENT
    if loop is not None and ev is not None and not loop.is_closed():
        try:
            loop.call_soon_threadsafe(ev.set)
        except RuntimeError:
            pass


register_auth_invalidation_hook(_on_auth_cache_invalidated)


def _get_camera_stream_meta(camera_id: int) -> Optional[Tuple[bool, bool]]:
    """Return (enabled, has_sub) for camera_id using a short-TTL cache cleared on mutations."""
    now_m = time.monotonic()
    cur_gen = get_auth_cache_gen()
    cached = _CAM_STREAM_CACHE.get(camera_id)
    if cached is not None:
        c_ts, c_gen, c_val = cached
        if c_gen == cur_gen and (now_m - c_ts) < _CAM_STREAM_CACHE_TTL_SEC:
            return c_val
        _CAM_STREAM_CACHE.pop(camera_id, None)
    with get_db() as conn:
        row = conn.execute(
            "SELECT enabled, rtsp_sub_url FROM cameras WHERE id = ?",
            (camera_id,),
        ).fetchone()
    val: Optional[Tuple[bool, bool]] = (bool(row["enabled"]), bool(row["rtsp_sub_url"])) if row else None
    if get_auth_cache_gen() == cur_gen:
        if len(_CAM_STREAM_CACHE) > 2048:
            _CAM_STREAM_CACHE.clear()
        _CAM_STREAM_CACHE[camera_id] = (now_m, cur_gen, val)
    return val


def _sweep_active_ws_sessions(
    snapshot: List[Tuple[int, Tuple[Optional[str], Optional[str], int, int, str, bool, asyncio.Event, List[int]]]],
) -> List[Tuple[asyncio.Event, List[int], int]]:
    """Re-verify all active WebSockets using cached auth/permissions; returns (event, code_box, close_code)."""
    to_revoke: List[Tuple[asyncio.Event, List[int], int]] = []
    for _sid, (tok, _jti, _uid, cam_id, uq, has_sub, rev_ev, code_box) in snapshot:
        if rev_ev.is_set():
            continue
        refreshed = load_user_by_token(tok)
        if not refreshed:
            to_revoke.append((rev_ev, code_box, 4401))
            continue
        if not user_can_view_camera(refreshed, cam_id):
            to_revoke.append((rev_ev, code_box, 4403))
            continue
        if uq == "main" and has_sub:
            still_hd = refreshed["role"] == "admin" or bool(refreshed.get("allow_hd", 1))
            if not still_hd:
                to_revoke.append((rev_ev, code_box, 1000))
    return to_revoke


async def _ws_revocation_and_presence_loop(auth_ev: asyncio.Event):
    """Single global watcher for all live WS streams + non-blocking batched user presence flush."""
    last_flush = time.monotonic()
    try:
        while True:
            try:
                await asyncio.wait_for(auth_ev.wait(), timeout=15.0)
            except asyncio.TimeoutError:
                pass
            auth_ev.clear()
            try:
                if _ACTIVE_WS_SESSIONS:
                    snapshot = list(_ACTIVE_WS_SESSIONS.items())
                    to_revoke = await asyncio.to_thread(_sweep_active_ws_sessions, snapshot)
                    for rev_ev, code_box, close_code in to_revoke:
                        code_box[0] = close_code
                        rev_ev.set()
            except Exception as exc:
                logger.debug("WS revocation sweep error: %s", exc)
            now_m = time.monotonic()
            if now_m - last_flush >= 45.0:
                last_flush = now_m
                try:
                    await asyncio.to_thread(flush_dirty_user_seen)
                except Exception as exc:
                    logger.debug("Presence flush error: %s", exc)
    except asyncio.CancelledError:
        pass


def _run_blocking_housekeeping() -> None:
    cleanup_expired_export_jobs(force_all=False)
    cleanup_old_event_cache()
    cleanup_old_audit_log()
    cleanup_old_sessions()
    prune_archive_caches()
    prune_auth_runtime_state()


async def _background_housekeeping_loop():
    """Ultra-lightweight janitor: sleeps 30m, sweeps expired temp exports/thumbs/audit/caches off the event loop."""
    try:
        while True:
            await asyncio.sleep(1800.0)
            try:
                await asyncio.to_thread(_run_blocking_housekeeping)
                now_m = time.monotonic()
                for k in [k for k, (ts, _) in list(_SNAPSHOT_CACHE.items()) if now_m - ts > _SNAPSHOT_CACHE_TTL_SEC * 4]:
                    _SNAPSHOT_CACHE.pop(k, None)
                for k in [k for k, ts in list(_SNAPSHOT_FAIL_CACHE.items()) if now_m - ts > _SNAPSHOT_FAIL_TTL_SEC * 2]:
                    _SNAPSHOT_FAIL_CACHE.pop(k, None)
                if len(_SNAPSHOT_LOCKS) > 256:
                    _SNAPSHOT_LOCKS.clear()
                now = time.time()
                cutoff = now - _LOGIN_WINDOW_SEC
                for store in (_LOGIN_FAILURES_IP_USER, _LOGIN_FAILURES_IP):
                    for k in list(store.keys()):
                        kept = [ts for ts in store[k] if ts > cutoff]
                        if kept:
                            store[k] = kept
                        else:
                            store.pop(k, None)
            except Exception as exc:
                logger.debug("Background housekeeping tick error: %s", exc)
    except asyncio.CancelledError:
        pass


@asynccontextmanager
async def lifespan(app: FastAPI):
    global _AUTH_INVALIDATE_EVENT, _AUTH_EVENT_LOOP
    init_db()
    set_client_ip_resolver(_client_ip_for_rate_limit)
    cleanup_expired_export_jobs(force_all=True)
    cleanup_old_event_cache()
    cleanup_old_audit_log()
    cleanup_old_sessions()
    _AUTH_EVENT_LOOP = asyncio.get_running_loop()
    _AUTH_INVALIDATE_EVENT = asyncio.Event()
    # Sync streams to go2rtc in background with retries on startup
    asyncio.create_task(sync_all_streams(retries=15))
    asyncio.create_task(_probe_unknown_recorders_bg())
    ws_watcher_task = asyncio.create_task(_ws_revocation_and_presence_loop(_AUTH_INVALIDATE_EVENT))
    janitor_task = asyncio.create_task(_background_housekeeping_loop())
    try:
        yield
    finally:
        ws_watcher_task.cancel()
        janitor_task.cancel()
        for task in (ws_watcher_task, janitor_task):
            try:
                await task
            except asyncio.CancelledError:
                pass
        _AUTH_INVALIDATE_EVENT = None
        _AUTH_EVENT_LOOP = None
        try:
            await stream_hub_manager.shutdown()
        except Exception:
            pass
        try:
            await asyncio.to_thread(flush_dirty_user_seen)
        except Exception:
            pass
        cleanup_expired_export_jobs(force_all=True)
        global _SHARED_HTTP_CLIENT
        if _SHARED_HTTP_CLIENT is not None and not _SHARED_HTTP_CLIENT.is_closed:
            await _SHARED_HTTP_CLIENT.aclose()
        _SHARED_HTTP_CLIENT = None
        await close_archive_http_client()


_ENABLE_API_DOCS = os.environ.get("ENABLE_API_DOCS", "").strip().lower() in ("1", "true", "yes")
_TRUST_PROXY_MODE = os.environ.get("TRUST_PROXY_HEADERS", "loopback").strip().lower()
_TRUSTED_PROXY_NETWORKS: List[Any] = []
for _tp_tok in re.split(r"[,;\s]+", (os.environ.get("TRUSTED_PROXIES") or "").strip()):
    if not _tp_tok:
        continue
    try:
        _TRUSTED_PROXY_NETWORKS.append(ipaddress.ip_network(_tp_tok, strict=False))
    except ValueError:
        logger.warning("Ignoring invalid TRUSTED_PROXIES entry: %s", _tp_tok)
_ALLOWED_HOSTS = frozenset(
    h.strip().lower()
    for h in re.split(r"[,;\s]+", (os.environ.get("ALLOWED_HOSTS") or "").strip())
    if h.strip()
)
_MAX_JSON_BODY_BYTES = max(256 * 1024, int(os.environ.get("MAX_API_BODY_BYTES", str(5 * 1024 * 1024))))
_FORCE_SECURE_COOKIE = os.environ.get("COOKIE_SECURE", "").strip().lower() in ("1", "true", "yes")
_HTTPS_ENABLED = os.environ.get("HTTPS_ENABLED", "1").strip().lower() not in ("0", "false", "no", "off")
_ALLOW_INSECURE_HTTP = os.environ.get("ALLOW_INSECURE_HTTP", "0").strip().lower() in ("1", "true", "yes", "on")
_HTTPS_PUBLIC_PORT = (os.environ.get("HTTPS_PUBLIC_PORT") or "").strip()
_DUMMY_PASSWORD_HASH = hash_password(secrets.token_hex(16))

_CSP_POLICY = (
    "default-src 'self'; "
    "script-src 'self'; "
    "style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data: blob:; "
    "media-src 'self' blob:; "
    "connect-src 'self' ws: wss:; "
    "font-src 'self' data:; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "frame-ancestors 'none'; "
    "form-action 'self'"
)

app = FastAPI(
    title="CCTV Web Viewer",
    lifespan=lifespan,
    docs_url="/docs" if _ENABLE_API_DOCS else None,
    redoc_url="/redoc" if _ENABLE_API_DOCS else None,
    openapi_url="/openapi.json" if _ENABLE_API_DOCS else None,
)


def _is_trusted_proxy_ip(ip_str: str) -> bool:
    if _TRUST_PROXY_MODE in ("0", "false", "no", "off"):
        return False
    if _TRUST_PROXY_MODE in ("1", "true", "yes", "on"):
        return True
    try:
        addr = ipaddress.ip_address(ip_str)
        if getattr(addr, "ipv4_mapped", None) is not None:
            addr = addr.ipv4_mapped  # type: ignore[assignment]
        if addr.is_loopback:
            return True
        return any(addr in net for net in _TRUSTED_PROXY_NETWORKS)
    except ValueError:
        return False


def _is_https_request(request: Request) -> bool:
    if _FORCE_SECURE_COOKIE:
        return True
    if request.url.scheme == "https":
        return True
    peer = request.client.host if (request.client and request.client.host) else ""
    if _is_trusted_proxy_ip(peer):
        xfp = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
        if xfp == "https":
            return True
    return False


def _normalize_host_port(netloc: str, scheme: str = "") -> str:
    h = (netloc or "").strip().lower()
    if scheme == "http" and h.endswith(":80"):
        return h[:-3]
    if scheme == "https" and h.endswith(":443"):
        return h[:-4]
    return h


def _is_same_origin(origin: Optional[str], headers: Any, peer_ip: str) -> bool:
    if not origin:
        return True
    try:
        parsed = urlparse(origin.strip())
    except Exception:
        return False
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        return False
    origin_host = _normalize_host_port(parsed.netloc, parsed.scheme)
    allowed_hosts = set()
    raw_host = (headers.get("host") or "").strip().lower()
    if raw_host:
        allowed_hosts.add(_normalize_host_port(raw_host, parsed.scheme))
        allowed_hosts.add(raw_host)
    if _is_trusted_proxy_ip(peer_ip):
        xfh = (headers.get("x-forwarded-host") or "").split(",")[0].strip().lower()
        if xfh:
            allowed_hosts.add(_normalize_host_port(xfh, parsed.scheme))
            allowed_hosts.add(xfh)
    return origin_host in allowed_hosts


def _is_https_ws(websocket: WebSocket) -> bool:
    if _FORCE_SECURE_COOKIE:
        return True
    if websocket.url.scheme in ("wss", "https"):
        return True
    peer = websocket.client.host if (websocket.client and websocket.client.host) else ""
    if _is_trusted_proxy_ip(peer):
        xfp = (websocket.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
        if xfp in ("https", "wss"):
            return True
    return False


_VALID_HTTP_HOST_RE = re.compile(
    r"^(?:[a-zA-Z0-9](?:[a-zA-Z0-9\-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9\-]{0,61}[a-zA-Z0-9])?)*|\[[0-9a-fA-F:]+\])(?::(\d{1,5}))?$"
)


def _host_without_port(raw_host: str) -> str:
    h = (raw_host or "").strip()
    if not h:
        return "localhost"
    if h.startswith("["):
        end = h.find("]")
        return h[: end + 1] if end != -1 else h
    return h.split(":", 1)[0]


def _sanitize_http_host(raw_host: str) -> Optional[str]:
    h = (raw_host or "").strip()
    if not h or len(h) > 255 or ".." in h:
        return None
    m = _VALID_HTTP_HOST_RE.match(h)
    if not m:
        return None
    port_s = m.group(1)
    if port_s is not None:
        try:
            port_n = int(port_s)
            if port_n < 1 or port_n > 65535:
                return None
        except ValueError:
            return None
    if _ALLOWED_HOSTS:
        hl = h.lower()
        h_no_port = _host_without_port(hl)
        if hl not in _ALLOWED_HOSTS and h_no_port not in _ALLOWED_HOSTS:
            return None
    return h


def _build_https_redirect_url(request: Request) -> Optional[str]:
    raw_host = request.headers.get("host") or request.url.hostname or ""
    safe_host = _sanitize_http_host(raw_host)
    if not safe_host:
        return None
    raw_path = request.url.path or "/"
    safe_path = "/" + raw_path.lstrip("/")
    qs = f"?{request.url.query}" if request.url.query else ""
    if _HTTPS_PUBLIC_PORT:
        hostname = _host_without_port(safe_host)
        port_part = "" if _HTTPS_PUBLIC_PORT == "443" else f":{_HTTPS_PUBLIC_PORT}"
        return f"https://{hostname}{port_part}{safe_path}{qs}"
    # Keep the exact validated Host:port the client used (works seamlessly on single-port 8080:8080 setups!)
    return f"https://{safe_host}{safe_path}{qs}"


class _PayloadTooLargeError(Exception):
    pass


class _ChunkedBodyLimitMiddleware:
    """Pure ASGI body-size guard so Transfer-Encoding: chunked cannot bypass _MAX_JSON_BODY_BYTES."""

    def __init__(self, asgi_app, max_bytes: int):
        self.asgi_app = asgi_app
        self.max_bytes = max_bytes

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http" or scope.get("method") not in ("POST", "PUT", "PATCH"):
            await self.asgi_app(scope, receive, send)
            return
        total = 0
        too_large = False
        sent_413 = False

        async def _limited_receive():
            nonlocal total, too_large
            msg = await receive()
            if msg.get("type") == "http.request":
                total += len(msg.get("body") or b"")
                if total > self.max_bytes:
                    too_large = True
                    raise _PayloadTooLargeError()
            return msg

        async def _guarded_send(message):
            nonlocal sent_413
            if too_large:
                if not sent_413:
                    sent_413 = True
                    resp = JSONResponse(
                        status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                        content={"detail": "Слишком большой размер запроса"},
                    )
                    await resp(scope, receive, send)
                return
            await send(message)

        try:
            await self.asgi_app(scope, _limited_receive, _guarded_send)
        except _PayloadTooLargeError:
            if not sent_413:
                sent_413 = True
                resp = JSONResponse(
                    status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                    content={"detail": "Слишком большой размер запроса"},
                )
                await resp(scope, receive, send)


app.add_middleware(_ChunkedBodyLimitMiddleware, max_bytes=_MAX_JSON_BODY_BYTES)


@app.exception_handler(_PayloadTooLargeError)
async def _payload_too_large_handler(_request: Request, _exc: _PayloadTooLargeError):
    return JSONResponse(
        status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
        content={"detail": "Слишком большой размер запроса"},
    )


@app.middleware("http")
async def security_middleware(request: Request, call_next):
    peer = request.client.host if (request.client and request.client.host) else ""
    is_https = _is_https_request(request)

    if _ALLOWED_HOSTS:
        if not _sanitize_http_host(request.headers.get("host") or ""):
            return JSONResponse(
                status_code=status.HTTP_400_BAD_REQUEST,
                content={"detail": "Недопустимый заголовок Host"},
            )

    # Zero-plaintext transport enforcement: never serve app, credentials, cookies, or video over HTTP
    if _HTTPS_ENABLED and not _ALLOW_INSECURE_HTTP and not is_https:
        if request.method in ("GET", "HEAD"):
            redir_url = _build_https_redirect_url(request)
            if not redir_url:
                return JSONResponse(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    content={"detail": "Недопустимый заголовок Host"},
                )
            resp = RedirectResponse(url=redir_url, status_code=307)
            resp.headers["Cache-Control"] = "no-store"
            return resp
        return JSONResponse(
            status_code=status.HTTP_426_UPGRADE_REQUIRED,
            content={"detail": "Требуется защищённое HTTPS-соединение. Передача данных в открытом виде запрещена."},
        )

    # Fast Content-Length check on write methods (chunked bodies are bounded by _ChunkedBodyLimitMiddleware)
    if request.method in ("POST", "PUT", "PATCH"):
        cl_raw = request.headers.get("content-length")
        if cl_raw:
            try:
                if int(cl_raw) > _MAX_JSON_BODY_BYTES:
                    return JSONResponse(
                        status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                        content={"detail": "Слишком большой размер запроса"},
                    )
            except ValueError:
                return JSONResponse(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    content={"detail": "Некорректный заголовок Content-Length"},
                )

    # CSRF / Cross-Site guard on all state-changing API requests
    if request.method in ("POST", "PUT", "PATCH", "DELETE"):
        sec_fetch = (request.headers.get("sec-fetch-site") or "").strip().lower()
        origin = request.headers.get("origin")
        referer = request.headers.get("referer")
        if (
            sec_fetch == "cross-site"
            or (origin and not _is_same_origin(origin, request.headers, peer))
            or (not origin and referer and not _is_same_origin(referer, request.headers, peer))
        ):
            return JSONResponse(
                status_code=status.HTTP_403_FORBIDDEN,
                content={"detail": "Межсайтовый запрос запрещён (CSRF)"},
            )

    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "no-referrer")
    response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()")
    response.headers.setdefault("Cross-Origin-Opener-Policy", "same-origin")
    response.headers.setdefault("Content-Security-Policy", _CSP_POLICY)
    if is_https:
        response.headers.setdefault("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
    if request.url.path.startswith("/api/") and "cache-control" not in response.headers:
        response.headers["Cache-Control"] = "no-store"
    return response


_HOST_VALID_RE = re.compile(r"^[a-zA-Z0-9.\-:]+$")
_NUMERIC_OR_OCTAL_IP_RE = re.compile(r"^(?:0x[0-9a-f]+|\d+|0[0-7]+\..*)$", re.I)
_FORBIDDEN_STREAM_RE = re.compile(r"[\r\n\x00`|;$]|(^|[,\s])(exec|echo|expr|file|bubble):", re.I)
_BLOCKED_SSRF_HOSTS = frozenset({
    "localhost",
    "go2rtc",
    "cctv-go2rtc",
    "cctv-web",
    "metadata",
    "metadata.google.internal",
    "metadata.goog",
})


def _is_blocked_ip_addr(ip: Any) -> bool:
    if getattr(ip, "ipv4_mapped", None) is not None:
        ip = ip.ipv4_mapped
    return bool(ip.is_loopback or ip.is_link_local or ip.is_unspecified or ip.is_multicast)


def _is_blocked_ssrf_host(host: str) -> bool:
    h = (host or "").strip().strip("[]").rstrip(".").lower()
    if not h:
        return True
    if h in _BLOCKED_SSRF_HOSTS or h.endswith(".localhost"):
        return True
    if _NUMERIC_OR_OCTAL_IP_RE.match(h):
        return True
    try:
        ip = ipaddress.ip_address(h)
        return _is_blocked_ip_addr(ip)
    except ValueError:
        pass
    # Also resolve DNS names so aliases pointing to loopback, cloud metadata, or go2rtc cannot bypass SSRF guards
    try:
        go2rtc_ips = set()
        g_host = urlparse(GO2RTC_URL).hostname
        if g_host:
            for info in socket.getaddrinfo(g_host, None, type=socket.SOCK_STREAM):
                go2rtc_ips.add(info[4][0])
        for info in socket.getaddrinfo(h, None, type=socket.SOCK_STREAM):
            raw_ip = info[4][0]
            if raw_ip in go2rtc_ips:
                return True
            try:
                if _is_blocked_ip_addr(ipaddress.ip_address(raw_ip)):
                    return True
            except ValueError:
                pass
    except OSError:
        pass
    return False


def _validate_recorder_host(host: str) -> str:
    cleaned = (host or "").strip()
    if not cleaned or len(cleaned) > 253 or not _HOST_VALID_RE.match(cleaned):
        raise HTTPException(status_code=400, detail="Некорректный IP-адрес или имя хоста регистратора")
    if cleaned.startswith("-") or cleaned.endswith("-"):
        raise HTTPException(status_code=400, detail="Некорректный IP-адрес или имя хоста регистратора")
    if _is_blocked_ssrf_host(cleaned):
        raise HTTPException(
            status_code=400,
            detail="Запрещено указывать локальный или служебный адрес (localhost / loopback / link-local / go2rtc)",
        )
    return cleaned


def _validate_camera_stream_url(url: str, *, allow_empty: bool = False) -> str:
    cleaned = (url or "").strip()
    if not cleaned:
        if allow_empty:
            return ""
        raise HTTPException(status_code=400, detail="Укажите корректную RTSP/HTTP ссылку на поток")
    if len(cleaned) > 2048 or _FORBIDDEN_STREAM_RE.search(cleaned):
        raise HTTPException(status_code=400, detail="Недопустимый формат ссылки на поток")
    is_ffmpeg = cleaned.lower().startswith("ffmpeg:")
    check = cleaned[len("ffmpeg:"):] if is_ffmpeg else cleaned
    low = check.lower()
    if not low.startswith(("rtsp://", "rtsps://", "rtmp://", "http://", "https://")):
        raise HTTPException(
            status_code=400,
            detail="Разрешены только потоки rtsp://, rtsps://, rtmp://, http://, https:// (или ffmpeg:rtsp://)",
        )
    if is_ffmpeg and "#" in cleaned:
        frag = cleaned.split("#", 1)[1]
        if any(bad in frag for bad in ("input=", "raw=", "`", "$(", ";", "|", "\n", "\r")):
            raise HTTPException(status_code=400, detail="Недопустимые параметры в ffmpeg-ссылке")
    base_url = check.split("#", 1)[0] if is_ffmpeg else check
    try:
        parsed = urlparse(base_url)
    except Exception:
        raise HTTPException(status_code=400, detail="Некорректный формат ссылки на поток")
    if not parsed.hostname or _is_blocked_ssrf_host(parsed.hostname):
        raise HTTPException(
            status_code=400,
            detail="Запрещено указывать локальный или служебный адрес в ссылке на поток",
        )
    return cleaned


def _validate_recorder_template(tpl: str, *, allow_empty: bool = True) -> str:
    cleaned = (tpl or "").strip()
    if not cleaned:
        if allow_empty:
            return ""
        raise HTTPException(status_code=400, detail="Укажите корректный RTSP-шаблон потока")
    if len(cleaned) > 1024 or _FORBIDDEN_STREAM_RE.search(cleaned):
        raise HTTPException(status_code=400, detail="Недопустимый шаблон RTSP-потока")
    sample = (
        cleaned.replace("{host}", "192.0.2.1")
        .replace("{port}", "554")
        .replace("{user}", "user")
        .replace("{pass}", "pass")
        .replace("{ch2}", "01")
        .replace("{ch0}", "0")
        .replace("{altcam_sub}", "1")
        .replace("{ch}", "1")
    )
    _validate_camera_stream_url(sample, allow_empty=False)
    return cleaned

STATIC_DIR = os.path.join(os.path.dirname(__file__), "static")
if os.path.isdir(STATIC_DIR):
    app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")

VERSION_FILE = os.path.join(os.path.dirname(__file__), "VERSION")
try:
    with open(VERSION_FILE, "r", encoding="utf-8") as _vf:
        APP_VERSION = _vf.read().strip() or "1.0.0"
except Exception:
    APP_VERSION = "1.0.0"


# ---------- Pydantic Schemas ----------

class LoginRequest(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=128)


class InitialSetupRequest(BaseModel):
    username: str = Field(min_length=2, max_length=64)
    password: str = Field(min_length=6, max_length=128)
    first_name: str = Field(default="", max_length=64)
    last_name: str = Field(default="", max_length=64)


class BackupImportPayload(BaseModel):
    version: int = 1
    encrypted_with_passphrase: bool = False
    backup_key: Optional[str] = Field(default=None, max_length=256)
    backup_salt: Optional[str] = Field(default=None, max_length=128)
    backup_check: Optional[str] = Field(default=None, max_length=512)
    backup_password: Optional[str] = Field(default=None, max_length=128)
    recorders: List[Dict[str, Any]] = []
    cameras: List[Dict[str, Any]] = []
    roles: List[Dict[str, Any]] = []
    role_permissions: List[Dict[str, Any]] = []
    users: List[Dict[str, Any]] = []
    permissions: List[Dict[str, Any]] = []
    aliases: List[Dict[str, Any]] = []
    user_layouts: List[Dict[str, Any]] = []


class ChangePasswordRequest(BaseModel):
    current_password: str = Field(min_length=1, max_length=128)
    new_password: str = Field(min_length=6, max_length=128)


class RecorderIn(BaseModel):
    name: str = Field(min_length=1, max_length=128)
    host: str = Field(min_length=1, max_length=255)
    rtsp_port: int = Field(default=554, ge=1, le=65535)
    username: str = Field(default="admin", max_length=128)
    password: str = Field(default="", max_length=256)
    clear_password: bool = False
    vendor_preset: str = Field(default="xm", max_length=32)
    custom_main_tpl: str = Field(default="", max_length=1024)
    custom_sub_tpl: str = Field(default="", max_length=1024)
    show_clock: Optional[bool] = None


class AutoDetectRequest(BaseModel):
    max_channels: int = Field(default=32, ge=1, le=64)
    refresh_names: bool = False
    verify_rtsp: bool = True
    dry_run: bool = False
    prune_missing: bool = False
    delete_camera_ids: Optional[List[int]] = None


class GenerateChannelsRequest(BaseModel):
    count: int = Field(ge=1, le=64)
    start_channel: int = Field(default=1, ge=1, le=64)
    replace_existing: bool = False


class CameraIn(BaseModel):
    recorder_id: Optional[int] = None
    group_name: str = Field(default="", max_length=128)
    name: str = Field(min_length=1, max_length=128)
    channel: int = Field(default=1, ge=1, le=128)
    rtsp_url: str = Field(min_length=1, max_length=2048)
    rtsp_sub_url: str = Field(default="", max_length=2048)
    enabled: bool = True
    show_clock: bool = False
    sort_order: int = 0


class CameraClockBulkIn(BaseModel):
    camera_ids: List[int] = []


class RoleIn(BaseModel):
    name: str = Field(min_length=1, max_length=64)
    description: str = Field(default="", max_length=256)
    allow_hd: bool = True
    rename_mode: str = Field(default="none", pattern="^(none|personal|global)$")
    allow_reorder: bool = True
    allow_fullscreen: bool = True
    allow_archive: bool = False
    allow_archive_download: bool = False
    allow_audit_log: bool = False
    allow_server_stats: bool = False
    session_ttl_minutes: int = Field(default=10080, ge=0, le=525600)
    camera_ids: List[int] = []
    archive_camera_ids: List[int] = []
    download_camera_ids: List[int] = []


class UserCreate(BaseModel):
    username: str = Field(min_length=2, max_length=64)
    first_name: str = Field(default="", max_length=64)
    last_name: str = Field(default="", max_length=64)
    password: str = Field(min_length=6, max_length=128)
    role: str = Field(default="user", pattern="^(admin|user)$")
    custom_role_id: Optional[int] = None
    is_active: bool = True
    allow_hd: bool = True
    rename_mode: str = Field(default="none", pattern="^(none|personal|global)$")
    allow_archive: bool = False
    allow_archive_download: bool = False
    allow_audit_log: bool = False
    allow_server_stats: bool = False
    archive_override: Optional[int] = Field(default=None, ge=0, le=2)
    session_ttl_minutes: int = Field(default=10080, ge=0, le=525600)
    session_ttl_override: Optional[int] = Field(default=None, ge=0, le=525600)
    camera_ids: List[int] = []
    archive_camera_ids: List[int] = []
    download_camera_ids: List[int] = []


class UserUpdate(BaseModel):
    first_name: Optional[str] = Field(default=None, max_length=64)
    last_name: Optional[str] = Field(default=None, max_length=64)
    password: Optional[str] = Field(default=None, min_length=6, max_length=128)
    role: Optional[str] = Field(default=None, pattern="^(admin|user)$")
    custom_role_id: Optional[int] = None
    clear_custom_role: bool = False
    is_active: Optional[bool] = None
    allow_hd: Optional[bool] = None
    rename_mode: Optional[str] = Field(default=None, pattern="^(none|personal|global)$")
    allow_archive: Optional[bool] = None
    allow_archive_download: Optional[bool] = None
    allow_audit_log: Optional[bool] = None
    allow_server_stats: Optional[bool] = None
    archive_override: Optional[int] = Field(default=None, ge=0, le=2)
    clear_archive_override: bool = False
    session_ttl_minutes: Optional[int] = Field(default=None, ge=0, le=525600)
    session_ttl_override: Optional[int] = Field(default=None, ge=0, le=525600)
    clear_session_ttl_override: bool = False
    camera_ids: Optional[List[int]] = None
    archive_camera_ids: Optional[List[int]] = None
    download_camera_ids: Optional[List[int]] = None


class ArchiveExportJobRequest(BaseModel):
    camera_ids: List[int] = Field(min_length=1, max_length=32)
    date_from: str = Field(min_length=10, max_length=10)
    time_from: str = Field(default="00:00:00", min_length=5, max_length=8)
    date_to: str = Field(min_length=10, max_length=10)
    time_to: str = Field(default="23:59:59", min_length=5, max_length=8)
    quality: str = Field(default="main", pattern="^(main|720p|sub|480p|360p)$")
    chunk_minutes: int = Field(default=0, ge=0, le=30)
    merge_mode: str = Field(default="per_day", pattern="^(per_day|per_camera|chunks)$")


class ArchiveEventItemIn(BaseModel):
    start: int = Field(ge=0, le=86399)
    end: int = Field(ge=1, le=86400)
    type: str = Field(default="motion", max_length=24)


class ArchiveEventsAnalyzeRequest(BaseModel):
    date: str = Field(min_length=10, max_length=10)
    events: List[ArchiveEventItemIn] = Field(min_length=1, max_length=10)


# ---------- Pages ----------

@app.get("/", include_in_schema=False)
def index_page():
    return FileResponse(os.path.join(STATIC_DIR, "index.html"))


@app.get("/favicon.ico", include_in_schema=False)
def favicon():
    return FileResponse(os.path.join(STATIC_DIR, "favicon.ico"), media_type="image/x-icon")


@app.get("/api/version")
def get_version():
    return {"version": APP_VERSION}


_GITHUB_REPO = os.environ.get("CCTV_GITHUB_REPO", "Sergey125/cctv_web").strip() or "Sergey125/cctv_web"
_UPDATE_CACHE: Dict[str, Any] = {"ts": 0.0, "data": None}
_UPDATE_CACHE_TTL = 1800.0  # 30 minutes


def _parse_semver(ver: str) -> Tuple[int, ...]:
    nums = re.findall(r"\d+", str(ver or ""))
    return tuple(int(n) for n in nums[:4]) if nums else (0,)


@app.get("/api/admin/update-status")
async def admin_update_status(force: bool = Query(default=False), _=Depends(require_admin)):
    now = time.time()
    if not force and _UPDATE_CACHE["data"] and (now - _UPDATE_CACHE["ts"] < _UPDATE_CACHE_TTL):
        return _UPDATE_CACHE["data"]

    latest_ver: Optional[str] = None
    release_url = f"https://github.com/{_GITHUB_REPO}/releases"
    err_msg: Optional[str] = None
    headers = {"Accept": "application/vnd.github+json", "User-Agent": f"cctv-web/{APP_VERSION}"}

    try:
        async with httpx.AsyncClient(timeout=6.0, follow_redirects=True) as client:
            # 1. Try latest GitHub Release
            r = await client.get(f"https://api.github.com/repos/{_GITHUB_REPO}/releases/latest", headers=headers)
            if r.status_code == 200:
                j = r.json()
                tag = str(j.get("tag_name") or "").strip()
                if tag:
                    latest_ver = tag.lstrip("vV")
                    release_url = str(j.get("html_url") or release_url)

            # 2. Also check tags (covers releases pushed as git tags without a GitHub Release object)
            rt = await client.get(f"https://api.github.com/repos/{_GITHUB_REPO}/tags?per_page=15", headers=headers)
            if rt.status_code == 200 and isinstance(rt.json(), list):
                best_tag = None
                best_tuple: Tuple[int, ...] = _parse_semver(latest_ver or "")
                for item in rt.json():
                    tname = str(item.get("name") or "").strip()
                    if not re.match(r"^v?\d+\.\d+", tname):
                        continue
                    cleaned = tname.lstrip("vV")
                    tup = _parse_semver(cleaned)
                    if tup > best_tuple:
                        best_tuple = tup
                        best_tag = (cleaned, tname)
                if best_tag:
                    latest_ver = best_tag[0]
                    release_url = f"https://github.com/{_GITHUB_REPO}/releases/tag/{best_tag[1]}"
    except Exception as exc:
        logger.debug("GitHub update check failed: %s", exc)
        err_msg = str(exc)

    update_available = bool(latest_ver and _parse_semver(latest_ver) > _parse_semver(APP_VERSION))
    result = {
        "current_version": APP_VERSION,
        "latest_version": latest_ver,
        "update_available": update_available,
        "release_url": release_url,
        "error": err_msg,
    }
    if latest_ver:
        _UPDATE_CACHE["ts"] = now
        _UPDATE_CACHE["data"] = result
    return result


# ---------- Auth Endpoints ----------

@app.get("/api/auth/setup-status")
def setup_status():
    with get_db() as conn:
        cnt = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
    return {"needs_setup": cnt == 0}


@app.post("/api/auth/setup")
def initial_setup(body: InitialSetupRequest, request: Request, response: Response):
    with get_db() as conn:
        cnt = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        if cnt > 0:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Первичная настройка уже выполнена")
        cur = conn.execute(
            """
            INSERT INTO users (username, first_name, last_name, password_hash, role, is_active, allow_hd, rename_mode, session_ttl_minutes)
            VALUES (?, ?, ?, ?, 'admin', 1, 1, 'global', 10080)
            """,
            (
                body.username.strip(),
                body.first_name.strip(),
                body.last_name.strip(),
                hash_password(body.password),
            ),
        )
        uid = cur.lastrowid

    client_ip = _client_ip_for_rate_limit(request)
    record_user_login(uid)
    record_audit_event("initial_setup", user_id=uid, username=body.username.strip(), ip=client_ip)
    ttl_sec = resolve_user_ttl_seconds(uid)
    token = create_session_token(uid, ttl_seconds=ttl_sec)
    register_user_session(token, uid, ip=client_ip, user_agent=request.headers.get("user-agent", ""))
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        httponly=True,
        secure=_is_https_request(request),
        samesite="lax",
        max_age=ttl_sec,
        path="/",
    )
    return load_user_by_token(token)


@app.post("/api/auth/setup-import")
async def initial_setup_import(body: BackupImportPayload, request: Request):
    client_ip = _client_ip_for_rate_limit(request)
    _check_login_rate_limit(client_ip, "backup_import")
    with get_db() as conn:
        cnt = conn.execute("SELECT COUNT(*) FROM users").fetchone()[0]
        if cnt > 0:
            raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Первичная настройка уже выполнена")
    try:
        res = await _perform_backup_import(body)
    except HTTPException as exc:
        if exc.status_code == 400 and "пароль" in str(exc.detail).lower():
            _record_login_failure(client_ip, "backup_import")
            record_audit_event("setup_import", ip=client_ip, status="fail", detail="Invalid backup password")
        raise
    _clear_login_failures(client_ip, "backup_import")
    record_audit_event("setup_import", ip=client_ip, detail=f"recorders={res.get('recorders')} users={res.get('users')}")
    return res


# ---------- Login Brute-Force Protection ----------

_LOGIN_FAILURES_IP_USER: Dict[Tuple[str, str], List[float]] = {}
_LOGIN_FAILURES_IP: Dict[str, List[float]] = {}
_LOGIN_WINDOW_SEC = 300.0
_LOGIN_MAX_IP_USER = 8
_LOGIN_MAX_IP = 20


def _client_ip_for_rate_limit(request: Request) -> str:
    peer = request.client.host if (request.client and request.client.host) else ""
    if peer and _is_trusted_proxy_ip(peer):
        for hdr in ("x-real-ip", "x-forwarded-for"):
            raw = (request.headers.get(hdr) or "").split(",")[0].strip()
            if raw:
                try:
                    return str(ipaddress.ip_address(raw))
                except ValueError:
                    pass
    return peer or "unknown"


def _prune_attempts(attempts: List[float], now: float) -> List[float]:
    cutoff = now - _LOGIN_WINDOW_SEC
    return [ts for ts in attempts if ts > cutoff]


def _check_login_rate_limit(ip: str, username: str) -> None:
    now = time.time()
    key = (ip, username.lower())
    user_attempts = _prune_attempts(_LOGIN_FAILURES_IP_USER.get(key, []), now)
    ip_attempts = _prune_attempts(_LOGIN_FAILURES_IP.get(ip, []), now)
    if user_attempts:
        _LOGIN_FAILURES_IP_USER[key] = user_attempts
    else:
        _LOGIN_FAILURES_IP_USER.pop(key, None)
    if ip_attempts:
        _LOGIN_FAILURES_IP[ip] = ip_attempts
    else:
        _LOGIN_FAILURES_IP.pop(ip, None)

    if len(user_attempts) >= _LOGIN_MAX_IP_USER or len(ip_attempts) >= _LOGIN_MAX_IP:
        record_audit_event("login_locked", username=username, ip=ip, status="denied", detail="Rate limit exceeded")
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Слишком много неудачных попыток входа. Попробуйте через несколько минут.",
        )


def _record_login_failure(ip: str, username: str) -> None:
    now = time.time()
    key = (ip, username.lower())
    _LOGIN_FAILURES_IP_USER.setdefault(key, []).append(now)
    _LOGIN_FAILURES_IP.setdefault(ip, []).append(now)
    if len(_LOGIN_FAILURES_IP_USER) > 1000:
        cutoff = now - _LOGIN_WINDOW_SEC
        for k in list(_LOGIN_FAILURES_IP_USER.keys()):
            kept = [ts for ts in _LOGIN_FAILURES_IP_USER[k] if ts > cutoff]
            if kept:
                _LOGIN_FAILURES_IP_USER[k] = kept
            else:
                del _LOGIN_FAILURES_IP_USER[k]
    if len(_LOGIN_FAILURES_IP) > 1000:
        cutoff = now - _LOGIN_WINDOW_SEC
        for k in list(_LOGIN_FAILURES_IP.keys()):
            kept = [ts for ts in _LOGIN_FAILURES_IP[k] if ts > cutoff]
            if kept:
                _LOGIN_FAILURES_IP[k] = kept
            else:
                del _LOGIN_FAILURES_IP[k]


def _clear_login_failures(ip: str, username: str) -> None:
    _LOGIN_FAILURES_IP_USER.pop((ip, username.lower()), None)


@app.post("/api/auth/login")
def login(body: LoginRequest, request: Request, response: Response):
    uname = body.username.strip()
    client_ip = _client_ip_for_rate_limit(request)
    _check_login_rate_limit(client_ip, uname)

    with get_db() as conn:
        row = conn.execute(
            "SELECT id, username, password_hash, role, is_active, allow_hd, rename_mode, COALESCE(token_version, 1) AS token_version FROM users WHERE username = ?",
            (uname,),
        ).fetchone()
    if not row:
        # Constant-time dummy PBKDF2 verification prevents timing-based username enumeration
        verify_password(body.password, _DUMMY_PASSWORD_HASH)
        _record_login_failure(client_ip, uname)
        record_audit_event("login_fail", username=uname, ip=client_ip, status="fail", detail="Invalid credentials")
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Неверный логин или пароль")
    if not verify_password(body.password, row["password_hash"]):
        _record_login_failure(client_ip, uname)
        record_audit_event("login_fail", username=uname, ip=client_ip, status="fail", detail="Invalid credentials")
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Неверный логин или пароль")
    if not row["is_active"]:
        record_audit_event("login_fail", user_id=row["id"], username=uname, ip=client_ip, status="denied", detail="Account disabled")
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Пользователь отключён")

    _clear_login_failures(client_ip, uname)
    record_user_login(row["id"])
    record_audit_event("login_ok", user_id=row["id"], username=row["username"], ip=client_ip)
    ttl_sec = resolve_user_ttl_seconds(row["id"])
    token = create_session_token(
        row["id"],
        ttl_seconds=ttl_sec,
        password_hash=row["password_hash"],
        token_version=int(row["token_version"]),
    )
    register_user_session(token, int(row["id"]), ip=client_ip, user_agent=request.headers.get("user-agent", ""))
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        httponly=True,
        secure=_is_https_request(request),
        samesite="lax",
        max_age=ttl_sec,
        path="/",
    )
    resolved = load_user_by_token(token)
    return resolved or {
        "id": row["id"],
        "username": row["username"],
        "role": row["role"],
        "allow_hd": row["allow_hd"],
        "rename_mode": row["rename_mode"],
    }


@app.post("/api/auth/logout")
def logout(request: Request, response: Response):
    token = request.cookies.get(SESSION_COOKIE_NAME)
    user = load_user_by_token(token)
    revoke_single_token(token)
    if user:
        record_audit_event("logout", user_id=int(user["id"]), username=user["username"], ip=_client_ip_for_rate_limit(request))
    response.delete_cookie(key=SESSION_COOKIE_NAME, path="/", secure=_is_https_request(request), samesite="lax")
    return {"ok": True}


@app.post("/api/auth/ping")
def auth_ping(_=Depends(get_current_user)):
    return {"ok": True}


@app.get("/api/auth/me")
def me(user=Depends(get_current_user)):
    return user


@app.get("/api/me/sessions")
def get_my_sessions(request: Request, user=Depends(get_current_user)):
    cur_jti = extract_token_jti(request.cookies.get(SESSION_COOKIE_NAME))
    return {
        "user_id": int(user["id"]),
        "username": user["username"],
        "sessions": list_user_sessions(
            int(user["id"]),
            current_jti=cur_jti,
            stream_counts=_active_ws_counts_by_jti(),
        ),
    }


@app.post("/api/me/sessions/revoke-others")
def revoke_my_other_sessions(request: Request, user=Depends(get_current_user)):
    cur_jti = extract_token_jti(request.cookies.get(SESSION_COOKIE_NAME))
    revoked_count = revoke_other_user_sessions(int(user["id"]), keep_jti=cur_jti)
    record_audit_event(
        "sessions_revoked",
        user_id=int(user["id"]),
        username=user["username"],
        ip=_client_ip_for_rate_limit(request),
        target=user["username"],
        detail=f"other_devices={revoked_count}",
    )
    return {"ok": True, "revoked": revoked_count}


@app.post("/api/me/sessions/{jti}/revoke")
def revoke_my_single_session(jti: str, request: Request, response: Response, user=Depends(get_current_user)):
    cur_jti = extract_token_jti(request.cookies.get(SESSION_COOKIE_NAME))
    info = revoke_user_session_by_jti(int(user["id"]), jti)
    if not info:
        raise HTTPException(status_code=404, detail="Сессия не найдена или уже завершена")
    signed_out_current = bool(cur_jti and info["jti"] == cur_jti)
    if signed_out_current:
        response.delete_cookie(key=SESSION_COOKIE_NAME, path="/", secure=_is_https_request(request), samesite="lax")
    record_audit_event(
        "session_revoked",
        user_id=int(user["id"]),
        username=user["username"],
        ip=_client_ip_for_rate_limit(request),
        target=user["username"],
        detail=f"{info['device_label']} ({info['ip']})",
    )
    return {"ok": True, "signed_out_current": signed_out_current}


@app.post("/api/auth/change-password")
def change_password(body: ChangePasswordRequest, request: Request, response: Response, user=Depends(get_current_user)):
    client_ip = _client_ip_for_rate_limit(request)
    rl_key = f"chpwd:{user['username']}"
    _check_login_rate_limit(client_ip, rl_key)
    new_hash = hash_password(body.new_password)
    with get_db() as conn:
        row = conn.execute(
            "SELECT password_hash, COALESCE(token_version, 1) AS token_version FROM users WHERE id = ?",
            (user["id"],),
        ).fetchone()
        if not row or not verify_password(body.current_password, row["password_hash"]):
            _record_login_failure(client_ip, rl_key)
            record_audit_event("password_change", user_id=user["id"], username=user["username"], ip=client_ip, status="fail", detail="Wrong current password")
            raise HTTPException(status_code=400, detail="Текущий пароль указан неверно")
        next_tv = int(row["token_version"]) + 1
        conn.execute(
            "UPDATE users SET password_hash = ?, token_version = ? WHERE id = ?",
            (new_hash, next_tv, user["id"]),
        )
    mark_user_sessions_revoked_in_db(int(user["id"]))
    invalidate_auth_cache()
    _clear_login_failures(client_ip, rl_key)
    record_audit_event("password_change", user_id=user["id"], username=user["username"], ip=client_ip)
    # Re-issue session cookie for current browser while invalidating all other sessions
    ttl_sec = resolve_user_ttl_seconds(user["id"])
    token = create_session_token(user["id"], ttl_seconds=ttl_sec, password_hash=new_hash, token_version=next_tv)
    register_user_session(token, int(user["id"]), ip=client_ip, user_agent=request.headers.get("user-agent", ""))
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        httponly=True,
        secure=_is_https_request(request),
        samesite="lax",
        max_age=ttl_sec,
        path="/",
    )
    return {"ok": True}


class UserLayoutPayload(BaseModel):
    grid_size: int = Field(default=2, ge=1, le=6)
    slots: List[Optional[Dict[str, Any]]] = []
    views: Dict[str, Any] = {}


def _get_allowed_camera_id_set(conn, user: Dict[str, Any]) -> set:
    if user.get("role") == "admin":
        rows = conn.execute("SELECT id FROM cameras WHERE enabled = 1").fetchall()
        return {int(r["id"]) for r in rows}
    crid = user.get("custom_role_id")
    if crid:
        rows = conn.execute(
            """
            SELECT c.id FROM cameras c
            WHERE c.enabled = 1 AND (
                c.id IN (SELECT camera_id FROM role_camera_permissions WHERE role_id = ?)
                OR c.id IN (SELECT camera_id FROM user_camera_permissions WHERE user_id = ?)
            )
            """,
            (crid, user["id"]),
        ).fetchall()
    else:
        rows = conn.execute(
            """
            SELECT c.id FROM cameras c
            JOIN user_camera_permissions p ON p.camera_id = c.id
            WHERE c.enabled = 1 AND p.user_id = ?
            """,
            (user["id"],),
        ).fetchall()
    return {int(r["id"]) for r in rows}


def _filter_layout_slots(raw_slots: Any, allowed_ids: set) -> List[Any]:
    if not isinstance(raw_slots, list):
        return []
    out: List[Any] = []
    for s in raw_slots:
        if isinstance(s, dict) and s.get("cameraId") is not None:
            try:
                cid = int(s["cameraId"])
            except (TypeError, ValueError):
                out.append(None)
                continue
            out.append(s if cid in allowed_ids else None)
        else:
            out.append(None)
    return out


@app.get("/api/me/layout")
def get_my_layout(user=Depends(get_current_user)):
    used_admin_fallback = False
    with get_db() as conn:
        row = conn.execute(
            "SELECT grid_size, slots_json, views_json FROM user_layouts WHERE user_id = ?",
            (user["id"],),
        ).fetchone()
        if not row:
            # Fall back to the shared/admin layout so new or restricted users inherit the shared grid
            row = conn.execute(
                """
                SELECT ul.grid_size, ul.slots_json, ul.views_json
                FROM user_layouts ul
                JOIN users u ON u.id = ul.user_id
                WHERE u.role = 'admin'
                ORDER BY ul.updated_at DESC
                LIMIT 1
                """
            ).fetchone()
            used_admin_fallback = bool(row)
        allowed_ids = _get_allowed_camera_id_set(conn, user) if row else set()
    if not row:
        return {"exists": False, "grid_size": 2, "slots": [], "views": {}}
    try:
        slots = json.loads(row["slots_json"]) if row["slots_json"] else []
    except Exception:
        slots = []
    try:
        views = json.loads(row["views_json"]) if row["views_json"] else {}
    except Exception:
        views = {}

    if user.get("role") != "admin":
        slots = _filter_layout_slots(slots, allowed_ids)
        if used_admin_fallback:
            # Never leak admin's private saved view names or restricted camera IDs to non-admin users
            views = {}
        elif isinstance(views, dict):
            filtered_views: Dict[str, Any] = {}
            for vname, vobj in views.items():
                if isinstance(vobj, dict):
                    filtered_views[vname] = {
                        **vobj,
                        "slots": _filter_layout_slots(vobj.get("slots", []), allowed_ids),
                    }
            views = filtered_views
    return {"exists": True, "grid_size": row["grid_size"], "slots": slots, "views": views}


@app.put("/api/me/layout")
def save_my_layout(body: UserLayoutPayload, user=Depends(get_current_user)):
    # When grid management (allow_reorder) is disabled, user can still customize
    # the grid locally in their browser, but must not overwrite the shared/server grid.
    if user.get("role") != "admin" and int(user.get("allow_reorder", 1)) == 0:
        return {"ok": True, "local_only": True}
    slots_str = json.dumps(body.slots, ensure_ascii=False, separators=(",", ":"))
    views_str = json.dumps(body.views, ensure_ascii=False, separators=(",", ":"))
    if len(slots_str) + len(views_str) > 512 * 1024:
        raise HTTPException(status_code=413, detail="Слишком большой размер конфигурации сетки")
    with get_db() as conn:
        conn.execute(
            """
            INSERT INTO user_layouts (user_id, grid_size, slots_json, views_json, updated_at)
            VALUES (?, ?, ?, ?, datetime('now'))
            ON CONFLICT(user_id) DO UPDATE SET
                grid_size = excluded.grid_size,
                slots_json = excluded.slots_json,
                views_json = excluded.views_json,
                updated_at = datetime('now')
            """,
            (user["id"], body.grid_size, slots_str, views_str),
        )
    return {"ok": True}


# ---------- Viewer Endpoints (Any authenticated user) ----------

@app.get("/api/cameras")
def list_my_cameras(user=Depends(get_current_user)):
    with get_db() as conn:
        if user["role"] == "admin":
            rows = conn.execute(
                """
                SELECT c.id, c.recorder_id, c.group_name,
                       COALESCE(NULLIF(a.alias, ''), c.name) AS name,
                       c.name AS global_name,
                       c.channel, c.enabled, c.show_clock, c.sort_order,
                       CASE WHEN c.rtsp_sub_url != '' THEN 1 ELSE 0 END AS has_sub,
                       COALESCE(NULLIF(c.group_name, ''), r.name, 'Отдельные камеры') AS recorder_name,
                       COALESCE(r.archive_support, 'none') AS archive_support,
                       COALESCE(r.archive_driver, '') AS archive_driver,
                       COALESCE(r.archive_note, '') AS archive_note,
                       1 AS can_archive,
                       1 AS can_archive_download
                FROM cameras c
                LEFT JOIN recorders r ON r.id = c.recorder_id
                LEFT JOIN user_camera_aliases a ON a.camera_id = c.id AND a.user_id = ?
                WHERE c.enabled = 1
                ORDER BY COALESCE(r.id, 999999), c.sort_order, c.channel, c.id
                """,
                (user["id"],),
            ).fetchall()
        else:
            custom_role_id = user.get("custom_role_id")
            user_arch_allowed = 1 if user.get("allow_archive") else 0
            user_dl_allowed = 1 if (user_arch_allowed and user.get("allow_archive_download")) else 0
            ov = user.get("archive_override")
            user_arch_override = 1 if (ov is not None and int(ov) >= 1) else 0
            user_dl_override = 1 if (ov is not None and int(ov) >= 2) else 0
            rows = conn.execute(
                """
                SELECT DISTINCT c.id, c.recorder_id, c.group_name,
                       COALESCE(NULLIF(a.alias, ''), c.name) AS name,
                       c.name AS global_name,
                       c.channel, c.enabled, c.show_clock, c.sort_order,
                       CASE WHEN c.rtsp_sub_url != '' THEN 1 ELSE 0 END AS has_sub,
                       COALESCE(NULLIF(c.group_name, ''), r.name, 'Отдельные камеры') AS recorder_name,
                       COALESCE(r.archive_support, 'none') AS archive_support,
                       COALESCE(r.archive_driver, '') AS archive_driver,
                       COALESCE(r.archive_note, '') AS archive_note,
                       CASE WHEN ? = 1 AND (
                           ? = 1
                           OR EXISTS (SELECT 1 FROM user_camera_permissions p2 WHERE p2.user_id = ? AND p2.camera_id = c.id AND p2.allow_archive = 1)
                           OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM role_camera_permissions rp2 WHERE rp2.role_id = ? AND rp2.camera_id = c.id AND rp2.allow_archive = 1))
                       ) THEN 1 ELSE 0 END AS can_archive,
                       CASE WHEN ? = 1 AND (
                           ? = 1
                           OR EXISTS (SELECT 1 FROM user_camera_permissions p3 WHERE p3.user_id = ? AND p3.camera_id = c.id AND p3.allow_archive = 1 AND p3.allow_download = 1)
                           OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM role_camera_permissions rp3 WHERE rp3.role_id = ? AND rp3.camera_id = c.id AND rp3.allow_archive = 1 AND rp3.allow_download = 1))
                       ) THEN 1 ELSE 0 END AS can_archive_download
                FROM cameras c
                LEFT JOIN recorders r ON r.id = c.recorder_id
                LEFT JOIN user_camera_aliases a ON a.camera_id = c.id AND a.user_id = ?
                WHERE c.enabled = 1 AND (
                    EXISTS (SELECT 1 FROM user_camera_permissions p WHERE p.user_id = ? AND p.camera_id = c.id)
                    OR (? IS NOT NULL AND EXISTS (SELECT 1 FROM role_camera_permissions rp WHERE rp.role_id = ? AND rp.camera_id = c.id))
                )
                ORDER BY COALESCE(r.id, 999999), c.sort_order, c.channel, c.id
                """,
                (
                    user_arch_allowed,
                    user_arch_override,
                    user["id"],
                    custom_role_id,
                    custom_role_id,
                    user_dl_allowed,
                    user_dl_override,
                    user["id"],
                    custom_role_id,
                    custom_role_id,
                    user["id"],
                    user["id"],
                    custom_role_id,
                    custom_role_id,
                ),
            ).fetchall()
    return rows_to_list(rows)


class UserCameraRename(BaseModel):
    name: str = Field(max_length=128)


@app.patch("/api/cameras/{camera_id}/rename")
def user_rename_camera(camera_id: int, body: UserCameraRename, user=Depends(get_current_user)):
    if not user_can_view_camera(user, camera_id):
        raise HTTPException(status_code=403, detail="Нет доступа к камере")

    mode = "global" if user["role"] == "admin" else (user.get("rename_mode") or "none")
    if mode == "none":
        raise HTTPException(status_code=403, detail="У вас нет прав на переименование камер")

    new_name = body.name.strip()
    with get_db() as conn:
        cam = conn.execute("SELECT id, name FROM cameras WHERE id = ?", (camera_id,)).fetchone()
        if not cam:
            raise HTTPException(status_code=404, detail="Камера не найдена")

        if mode == "global":
            if not new_name:
                raise HTTPException(status_code=400, detail="Название не может быть пустым")
            conn.execute("UPDATE cameras SET name = ? WHERE id = ?", (new_name, camera_id))
            return {"ok": True, "mode": "global", "name": new_name}
        else:
            # personal alias only
            if not new_name or new_name == cam["name"]:
                conn.execute(
                    "DELETE FROM user_camera_aliases WHERE user_id = ? AND camera_id = ?",
                    (user["id"], camera_id),
                )
                return {"ok": True, "mode": "personal", "name": cam["name"]}
            conn.execute(
                """
                INSERT INTO user_camera_aliases (user_id, camera_id, alias)
                VALUES (?, ?, ?)
                ON CONFLICT(user_id, camera_id) DO UPDATE SET alias = excluded.alias
                """,
                (user["id"], camera_id, new_name),
            )
            return {"ok": True, "mode": "personal", "name": new_name}


# ---------- Authenticated Stream Proxy (WebSocket + Snapshot) ----------

_ACTIVE_WS_STREAMS = 0
_APP_STARTED_MONO = time.monotonic()
_METRICS_PREV: Dict[str, Any] = {"ts": 0.0, "cg_cpu_usec": -1, "host_cpu_total": 0, "host_cpu_idle": 0, "rx": 0, "tx": 0}
_METRICS_CACHE: Dict[str, Any] = {"ts": 0.0, "data": None}


def _read_cgroup_cpu_usec() -> Optional[int]:
    """Read cumulative CPU usage in microseconds for the CCTV container (cgroup v2, v1, or /proc/self fallback)."""
    # cgroup v2
    try:
        with open("/sys/fs/cgroup/cpu.stat", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("usage_usec "):
                    return int(line.split()[1])
    except OSError:
        pass
    # cgroup v1 (nanoseconds)
    for p in ("/sys/fs/cgroup/cpuacct/cpuacct.usage", "/sys/fs/cgroup/cpu,cpuacct/cpuacct.usage"):
        try:
            with open(p, "r", encoding="utf-8") as f:
                return int(f.read().strip()) // 1000
        except OSError:
            pass
    # Non-container fallback: current process CPU time
    try:
        return int(time.process_time() * 1_000_000)
    except Exception:
        return None


def _read_cgroup_cpu_cores() -> float:
    host_cores = float(os.cpu_count() or 1)
    # cgroup v2 cpu.max: "<quota> <period>" or "max <period>"
    try:
        with open("/sys/fs/cgroup/cpu.max", "r", encoding="utf-8") as f:
            parts = f.read().strip().split()
            if len(parts) >= 2 and parts[0] != "max":
                q, p = int(parts[0]), int(parts[1])
                if q > 0 and p > 0:
                    return max(0.1, min(host_cores, q / p))
    except Exception:
        pass
    # cgroup v1
    try:
        with open("/sys/fs/cgroup/cpu/cpu.cfs_quota_us", "r", encoding="utf-8") as fq, open(
            "/sys/fs/cgroup/cpu/cpu.cfs_period_us", "r", encoding="utf-8"
        ) as fp:
            q, p = int(fq.read().strip()), int(fp.read().strip())
            if q > 0 and p > 0:
                return max(0.1, min(host_cores, q / p))
    except Exception:
        pass
    return host_cores


def _read_cgroup_mem_bytes() -> Tuple[Optional[int], Optional[int]]:
    """Return (used_bytes, limit_bytes) for the CCTV container; limit_bytes is None if unlimited."""
    used: Optional[int] = None
    limit: Optional[int] = None
    # cgroup v2
    try:
        with open("/sys/fs/cgroup/memory.current", "r", encoding="utf-8") as f:
            cur = int(f.read().strip())
        inactive_file = 0
        try:
            with open("/sys/fs/cgroup/memory.stat", "r", encoding="utf-8") as sf:
                for line in sf:
                    if line.startswith("inactive_file "):
                        inactive_file = int(line.split()[1])
                        break
        except OSError:
            pass
        used = max(0, cur - inactive_file)
        try:
            with open("/sys/fs/cgroup/memory.max", "r", encoding="utf-8") as lf:
                raw_lim = lf.read().strip()
                if raw_lim != "max":
                    v = int(raw_lim)
                    if 0 < v < (1 << 60):
                        limit = v
        except OSError:
            pass
        return used, limit
    except OSError:
        pass
    # cgroup v1
    try:
        with open("/sys/fs/cgroup/memory/memory.usage_in_bytes", "r", encoding="utf-8") as f:
            cur = int(f.read().strip())
        inactive_file = 0
        try:
            with open("/sys/fs/cgroup/memory/memory.stat", "r", encoding="utf-8") as sf:
                for line in sf:
                    if line.startswith("total_inactive_file "):
                        inactive_file = int(line.split()[1])
                        break
        except OSError:
            pass
        used = max(0, cur - inactive_file)
        try:
            with open("/sys/fs/cgroup/memory/memory.limit_in_bytes", "r", encoding="utf-8") as lf:
                v = int(lf.read().strip())
                if 0 < v < (1 << 60):
                    limit = v
        except OSError:
            pass
        return used, limit
    except OSError:
        pass
    # Fallback: current process RSS
    try:
        with open("/proc/self/status", "r", encoding="utf-8") as f:
            for line in f:
                if line.startswith("VmRSS:"):
                    used = int(line.split()[1]) * 1024
                    break
    except OSError:
        pass
    return used, limit


def _read_proc_cpu_ticks() -> Tuple[int, int]:
    """Read host CPU ticks without double-counting KVM guest/guest_nice (vals[:8])."""
    try:
        with open("/proc/stat", "r", encoding="utf-8") as f:
            line = f.readline()
        parts = line.split()
        if len(parts) >= 5 and parts[0] == "cpu":
            vals = [int(x) for x in parts[1:9]]
            idle = vals[3] + (vals[4] if len(vals) > 4 else 0)
            total = sum(vals)
            return total, idle
    except Exception:
        pass
    return 0, 0


def _read_proc_mem_mb() -> Tuple[int, int, int, float]:
    info: Dict[str, int] = {}
    try:
        with open("/proc/meminfo", "r", encoding="utf-8") as f:
            for line in f:
                if ":" not in line:
                    continue
                k, v = line.split(":", 1)
                if k in ("MemTotal", "MemAvailable", "MemFree", "Buffers", "Cached"):
                    info[k] = int(v.strip().split()[0])
    except Exception:
        return 0, 0, 0, 0.0
    total_kb = info.get("MemTotal", 0)
    if total_kb <= 0:
        return 0, 0, 0, 0.0
    avail_kb = info.get("MemAvailable")
    if avail_kb is None:
        avail_kb = info.get("MemFree", 0) + info.get("Buffers", 0) + info.get("Cached", 0)
    avail_kb = max(0, min(total_kb, avail_kb))
    used_kb = total_kb - avail_kb
    pct = round((used_kb / total_kb) * 100.0, 1)
    return total_kb // 1024, used_kb // 1024, avail_kb // 1024, pct


def _read_proc_net_bytes() -> Tuple[int, int, int]:
    rx_total = 0
    tx_total = 0
    ifaces = 0
    try:
        with open("/proc/net/dev", "r", encoding="utf-8") as f:
            for line in f.readlines()[2:]:
                if ":" not in line:
                    continue
                iface, rest = line.split(":", 1)
                iface = iface.strip()
                if not iface or iface == "lo":
                    continue
                cols = rest.split()
                if len(cols) >= 9:
                    rx_total += int(cols[0])
                    tx_total += int(cols[8])
                    ifaces += 1
    except Exception:
        pass
    return rx_total, tx_total, ifaces


@app.get("/api/system/metrics")
async def get_system_metrics(_=Depends(require_server_stats_access)):
    now = time.monotonic()
    if _METRICS_CACHE["data"] is not None and (now - _METRICS_CACHE["ts"]) < 1.8:
        out = dict(_METRICS_CACHE["data"])
        out["active_streams"] = max(0, _ACTIVE_WS_STREAMS)
        return out

    # On the very first call after boot, collect a short 150ms baseline so CPU% and net speed are immediately accurate
    if _METRICS_PREV["ts"] <= 0.0:
        cg_u0 = _read_cgroup_cpu_usec()
        h_tot0, h_idle0 = _read_proc_cpu_ticks()
        rx0, tx0, _ = _read_proc_net_bytes()
        _METRICS_PREV.update({
            "ts": time.monotonic(),
            "cg_cpu_usec": -1 if cg_u0 is None else cg_u0,
            "host_cpu_total": h_tot0,
            "host_cpu_idle": h_idle0,
            "rx": rx0,
            "tx": tx0,
        })
        await asyncio.sleep(0.15)
        now = time.monotonic()

    cg_u = _read_cgroup_cpu_usec()
    h_tot, h_idle = _read_proc_cpu_ticks()
    rx, tx, ifaces = _read_proc_net_bytes()
    dt = max(0.05, now - _METRICS_PREV["ts"])

    eff_cores = _read_cgroup_cpu_cores()
    if cg_u is not None and _METRICS_PREV["cg_cpu_usec"] >= 0:
        d_cg = max(0, cg_u - _METRICS_PREV["cg_cpu_usec"])
        cpu_one_core_pct = round((d_cg / (dt * 1_000_000.0)) * 100.0, 1)
        cpu_pct = round(max(0.0, min(100.0, cpu_one_core_pct / eff_cores)), 1)
    else:
        cpu_one_core_pct = 0.0
        cpu_pct = 0.0

    d_htot = h_tot - _METRICS_PREV["host_cpu_total"]
    d_hidle = h_idle - _METRICS_PREV["host_cpu_idle"]
    host_cpu_pct = round(max(0.0, min(100.0, ((d_htot - d_hidle) / d_htot) * 100.0)), 1) if d_htot > 0 else 0.0

    d_rx = max(0, rx - _METRICS_PREV["rx"])
    d_tx = max(0, tx - _METRICS_PREV["tx"])
    rx_bps = int(d_rx / dt)
    tx_bps = int(d_tx / dt)

    _METRICS_PREV.update({
        "ts": now,
        "cg_cpu_usec": -1 if cg_u is None else cg_u,
        "host_cpu_total": h_tot,
        "host_cpu_idle": h_idle,
        "rx": rx,
        "tx": tx,
    })

    host_ram_total_mb, host_ram_used_mb, _, host_ram_pct = _read_proc_mem_mb()
    cg_mem_bytes, cg_lim_bytes = _read_cgroup_mem_bytes()
    ram_used_mb = round((cg_mem_bytes or 0) / (1024 * 1024), 1)
    if cg_lim_bytes is not None and cg_lim_bytes > 0:
        ram_limit_mb = min(host_ram_total_mb, cg_lim_bytes // (1024 * 1024)) if host_ram_total_mb > 0 else (cg_lim_bytes // (1024 * 1024))
        ram_has_limit = True
    else:
        ram_limit_mb = host_ram_total_mb
        ram_has_limit = False
    ram_pct = round(max(0.0, min(100.0, (ram_used_mb / ram_limit_mb) * 100.0)), 1) if ram_limit_mb > 0 else 0.0

    payload = {
        "scope": "cctv",
        "cpu_percent": cpu_pct,
        "cpu_one_core_percent": cpu_one_core_pct,
        "cpu_cores": round(eff_cores, 1) if eff_cores != int(eff_cores) else int(eff_cores),
        "ram_used_mb": ram_used_mb,
        "ram_total_mb": ram_limit_mb,
        "ram_has_limit": ram_has_limit,
        "ram_percent": ram_pct,
        "net_rx_bps": rx_bps,
        "net_tx_bps": tx_bps,
        "net_interfaces": ifaces,
        "active_streams": max(0, _ACTIVE_WS_STREAMS),
        "uptime_sec": int(max(0.0, now - _APP_STARTED_MONO)),
        "host_cpu_percent": host_cpu_pct,
        "host_ram_used_mb": host_ram_used_mb,
        "host_ram_total_mb": host_ram_total_mb,
        "host_ram_percent": host_ram_pct,
    }
    _METRICS_CACHE["ts"] = now
    _METRICS_CACHE["data"] = payload
    return payload


_MAX_WS_PER_USER = max(4, int(os.environ.get("MAX_WS_PER_USER", "64")))
_MAX_WS_TOTAL = max(16, int(os.environ.get("MAX_WS_TOTAL", "600")))
_ACTIVE_WS_PER_USER: Dict[int, int] = {}


@app.websocket("/api/ws/{camera_id}")
async def proxy_camera_ws(websocket: WebSocket, camera_id: int, quality: str = Query(default="sub")):
    if _HTTPS_ENABLED and not _ALLOW_INSECURE_HTTP and not _is_https_ws(websocket):
        await websocket.close(code=4403, reason="WSS required")
        return

    peer = websocket.client.host if (websocket.client and websocket.client.host) else ""
    ws_origin = websocket.headers.get("origin")
    ws_sec_fetch = (websocket.headers.get("sec-fetch-site") or "").strip().lower()
    if ws_sec_fetch == "cross-site" or (ws_origin and not _is_same_origin(ws_origin, websocket.headers, peer)):
        await websocket.close(code=4403, reason="Origin forbidden")
        return

    token = websocket.cookies.get(SESSION_COOKIE_NAME)
    user = load_user_by_token(token)
    if not user or not user_can_view_camera(user, camera_id):
        await websocket.close(code=4403, reason="Forbidden")
        return

    cam_meta = _get_camera_stream_meta(camera_id)
    if not cam_meta or not cam_meta[0]:
        await websocket.close(code=4404, reason="Camera not found")
        return
    has_sub = cam_meta[1]

    uid = int(user["id"])
    global _ACTIVE_WS_STREAMS, _WS_SESSION_SEQ
    if _ACTIVE_WS_STREAMS >= _MAX_WS_TOTAL or _ACTIVE_WS_PER_USER.get(uid, 0) >= _MAX_WS_PER_USER:
        await websocket.close(code=4429, reason="Too many active streams")
        return

    # Enforce allow_hd permission on server side
    can_hd = user["role"] == "admin" or bool(user.get("allow_hd", 1))
    effective_quality = quality if can_hd else "sub"
    use_quality = "sub" if (effective_quality == "sub" and has_sub) else "main"
    sname = stream_name_for(camera_id, use_quality)

    ws_client_ip = peer
    if peer and _is_trusted_proxy_ip(peer):
        for hdr in ("x-real-ip", "x-forwarded-for"):
            raw_ip = (websocket.headers.get(hdr) or "").split(",")[0].strip()
            if raw_ip:
                try:
                    ws_client_ip = str(ipaddress.ip_address(raw_ip))
                    break
                except ValueError:
                    pass

    await websocket.accept()
    _ACTIVE_WS_STREAMS += 1
    _ACTIVE_WS_PER_USER[uid] = _ACTIVE_WS_PER_USER.get(uid, 0) + 1
    _WS_SESSION_SEQ += 1
    sid = _WS_SESSION_SEQ
    revoke_ev = asyncio.Event()
    revoke_code_box: List[int] = [0]
    ws_jti = ensure_session_tracked(
        token,
        uid,
        ip=ws_client_ip,
        user_agent=websocket.headers.get("user-agent", ""),
    )
    _ACTIVE_WS_SESSIONS[sid] = (token, ws_jti, uid, camera_id, use_quality, has_sub, revoke_ev, revoke_code_box)
    last_ws_touch = time.monotonic()
    close_code_override = 0

    try:
        # Receive initial handshake from client (strict canonical MSE JSON: {"type":"mse","value":"..."})
        first_msg_task = asyncio.create_task(websocket.receive())
        rev_wait_task = asyncio.create_task(revoke_ev.wait())
        done_init, pending_init = await asyncio.wait(
            {first_msg_task, rev_wait_task},
            timeout=8.0,
            return_when=asyncio.FIRST_COMPLETED,
        )
        for p in pending_init:
            p.cancel()
        if pending_init:
            await asyncio.gather(*pending_init, return_exceptions=True)

        if revoke_ev.is_set():
            close_code_override = revoke_code_box[0] or 4401
            return
        if first_msg_task not in done_init:
            return
        first_msg = first_msg_task.result()
        if first_msg.get("type") == "websocket.disconnect":
            return

        mse_codecs = ""
        if first_msg.get("text"):
            try:
                parsed_first = json.loads(first_msg["text"])
                if (
                    isinstance(parsed_first, dict)
                    and parsed_first.get("type") == "mse"
                    and isinstance(parsed_first.get("value"), str)
                ):
                    mse_codecs = canonicalize_mse_codecs(parsed_first["value"])
            except Exception:
                pass

        if not mse_codecs:
            close_code_override = 4400
            return

        # Shared Warm GOP Hub path: 1 upstream WS per (stream, canonical_codecs) + instant keyframe resume
        hub = stream_hub_manager.get_or_create(sname, mse_codecs, is_main=(use_quality == "main"))
        sub_q = hub.subscribe()
        try:
            async def watch_client_disconnect():
                try:
                    while True:
                        msg = await websocket.receive()
                        if msg["type"] == "websocket.disconnect":
                            break
                except (WebSocketDisconnect, Exception):
                    pass

            async def hub_to_client():
                nonlocal last_ws_touch
                try:
                    while True:
                        item = await asyncio.wait_for(sub_q.get(), timeout=22.0)
                        if item is None:
                            break
                        now_m = time.monotonic()
                        if now_m - last_ws_touch >= 30.0:
                            last_ws_touch = now_m
                            touch_user_seen(uid, jti=ws_jti)
                        if isinstance(item, bytes):
                            await asyncio.wait_for(websocket.send_bytes(item), timeout=10.0)
                        else:
                            await asyncio.wait_for(websocket.send_text(str(item)), timeout=10.0)
                except Exception:
                    pass

            t1 = asyncio.create_task(watch_client_disconnect())
            t2 = asyncio.create_task(hub_to_client())
            t3 = asyncio.create_task(revoke_ev.wait())
            done, pending = await asyncio.wait({t1, t2, t3}, return_when=asyncio.FIRST_COMPLETED)
            if revoke_ev.is_set():
                close_code_override = revoke_code_box[0] or 4401
            for p in pending:
                p.cancel()
            if pending:
                await asyncio.gather(*pending, return_exceptions=True)
        finally:
            hub.unsubscribe(sub_q)
    except Exception as exc:
        logger.debug("WS proxy closed for cam %s: %s", camera_id, exc)
    finally:
        _ACTIVE_WS_SESSIONS.pop(sid, None)
        _ACTIVE_WS_STREAMS = max(0, _ACTIVE_WS_STREAMS - 1)
        cur_u = _ACTIVE_WS_PER_USER.get(uid, 0) - 1
        if cur_u <= 0:
            _ACTIVE_WS_PER_USER.pop(uid, None)
        else:
            _ACTIVE_WS_PER_USER[uid] = cur_u
        try:
            if close_code_override == 4401:
                await websocket.close(code=4401, reason="Session revoked")
            elif close_code_override == 4403:
                await websocket.close(code=4403, reason="Forbidden")
            elif close_code_override == 4400:
                await websocket.close(code=4400, reason="Invalid MSE handshake")
            elif close_code_override == 1000:
                await websocket.close(code=1000, reason="Quality updated")
            else:
                await websocket.close()
        except Exception:
            pass


@app.get("/api/snapshot/{camera_id}")
async def proxy_snapshot(camera_id: int, quality: str = Query(default="sub"), user=Depends(get_current_user)):
    cam_meta = _get_camera_stream_meta(camera_id)
    if not cam_meta or not cam_meta[0]:
        raise HTTPException(status_code=404, detail="Камера отключена или удалена")
    if not user_can_view_camera(user, camera_id):
        raise HTTPException(status_code=403, detail="Нет доступа к камере")
    has_sub = bool(cam_meta[1])
    can_hd = user["role"] == "admin" or bool(user.get("allow_hd", 1))
    effective_quality = quality if can_hd else "sub"
    use_quality = "sub" if (effective_quality == "sub" and has_sub) else "main"
    sname = stream_name_for(camera_id, use_quality)

    now_m = time.monotonic()
    cached = _SNAPSHOT_CACHE.get(sname)
    if cached is not None and (now_m - cached[0]) < _SNAPSHOT_CACHE_TTL_SEC:
        return Response(content=cached[1], media_type="image/jpeg")
    fail_ts = _SNAPSHOT_FAIL_CACHE.get(sname)
    if fail_ts is not None and (now_m - fail_ts) < _SNAPSHOT_FAIL_TTL_SEC:
        raise HTTPException(status_code=502, detail="Не удалось получить кадр с камеры")

    lock = _SNAPSHOT_LOCKS.get(sname)
    if lock is None:
        if len(_SNAPSHOT_LOCKS) > 256:
            _SNAPSHOT_LOCKS.clear()
        lock = asyncio.Lock()
        _SNAPSHOT_LOCKS[sname] = lock

    async with lock:
        now_m = time.monotonic()
        cached = _SNAPSHOT_CACHE.get(sname)
        if cached is not None and (now_m - cached[0]) < _SNAPSHOT_CACHE_TTL_SEC:
            return Response(content=cached[1], media_type="image/jpeg")
        fail_ts = _SNAPSHOT_FAIL_CACHE.get(sname)
        if fail_ts is not None and (now_m - fail_ts) < _SNAPSHOT_FAIL_TTL_SEC:
            raise HTTPException(status_code=502, detail="Не удалось получить кадр с камеры")
        try:
            client = _get_shared_http_client()
            r = await client.get(f"{GO2RTC_URL}/api/frame.jpeg", params={"src": sname}, timeout=12.0)
            jpg = r.content if r.status_code == 200 else b""
            # go2rtc can return HTTP 200 with 0 bytes on dead/404 RTSP streams — validate real JPEG SOI
            if len(jpg) < 128 or jpg[:2] != b"\xff\xd8":
                _SNAPSHOT_FAIL_CACHE[sname] = time.monotonic()
                raise HTTPException(status_code=502, detail="Не удалось получить кадр с камеры")
            _SNAPSHOT_FAIL_CACHE.pop(sname, None)
            if len(_SNAPSHOT_CACHE) >= 128:
                oldest_k = min(_SNAPSHOT_CACHE.items(), key=lambda kv: kv[1][0])[0]
                _SNAPSHOT_CACHE.pop(oldest_k, None)
            _SNAPSHOT_CACHE[sname] = (time.monotonic(), jpg)
            return Response(content=jpg, media_type="image/jpeg")
        except HTTPException:
            raise
        except Exception:
            _SNAPSHOT_FAIL_CACHE[sname] = time.monotonic()
            raise HTTPException(status_code=502, detail="go2rtc недоступен")


# ---------- Direct NVR Archive Endpoints (No Server Recording, No Deletion) ----------

def _load_archive_camera_and_recorder(user: Dict[str, Any], camera_id: int, require_download: bool = False):
    if not user_can_archive_camera(user, camera_id):
        raise HTTPException(status_code=403, detail="У вас нет прав на просмотр архива этой камеры")
    if require_download and not user_can_download_camera(user, camera_id):
        raise HTTPException(status_code=403, detail="У вас нет прав на скачивание записей из архива")

    with get_db() as conn:
        cam = conn.execute(
            "SELECT id, recorder_id, name, channel FROM cameras WHERE id = ? AND enabled = 1",
            (camera_id,),
        ).fetchone()
        if not cam or not cam["recorder_id"]:
            raise HTTPException(status_code=400, detail="Архив доступен только для камер, привязанных к регистратору")
        rec = conn.execute("SELECT * FROM recorders WHERE id = ?", (cam["recorder_id"],)).fetchone()
    if not rec:
        raise HTTPException(status_code=404, detail="Регистратор не найден")
    rec_dict = dict(rec)
    if rec_dict.get("archive_support") not in ("full", "partial") or not rec_dict.get("archive_driver"):
        raise HTTPException(
            status_code=400,
            detail=rec_dict.get("archive_note") or "Этот регистратор не поддерживает просмотр архива",
        )
    return dict(cam), rec_dict, decrypt_secret(rec_dict.get("password"))


@app.get("/api/archive/{camera_id}/days")
async def archive_days(
    camera_id: int,
    year: int = Query(ge=2000, le=2100),
    month: int = Query(ge=1, le=12),
    user=Depends(get_current_user),
):
    cam, rec, plain_pass = _load_archive_camera_and_recorder(user, camera_id)
    try:
        days = await get_archive_days(rec, plain_pass, int(cam["channel"]), year, month)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Ошибка запроса календаря архива: {mask_rtsp_url(str(exc))}")
    return {"year": year, "month": month, "days": days, "driver": rec["archive_driver"]}


@app.get("/api/archive/{camera_id}/timeline")
async def archive_timeline(
    camera_id: int,
    date: str = Query(min_length=10, max_length=10),
    user=Depends(get_current_user),
):
    cam, rec, plain_pass = _load_archive_camera_and_recorder(user, camera_id)
    try:
        return await get_archive_timeline(rec, plain_pass, int(cam["channel"]), date)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Ошибка загрузки таймлайна архива: {mask_rtsp_url(str(exc))}")


def _event_thumbs_root() -> str:
    return os.path.join(os.path.dirname(DB_PATH) or "/data", "event_thumbs")


def _build_event_thumb_url(camera_id: int, date_str: str, start_sec: int, end_sec: int) -> str:
    return f"/api/archive/{camera_id}/events/thumb?date={quote(date_str)}&start={int(start_sec)}&end={int(end_sec)}"


def _serialize_cached_event(camera_id: int, date_str: str, row: Dict[str, Any]) -> Dict[str, Any]:
    try:
        labels = json.loads(row.get("labels_json") or "[]")
    except Exception:
        labels = []
    try:
        boxes = json.loads(row.get("boxes_json") or "[]")
    except Exception:
        boxes = []
    tpath = row.get("thumb_path") or ""
    has_thumb = bool(tpath and os.path.isfile(tpath))
    return {
        "start": int(row["start_sec"]),
        "end": int(row["end_sec"]),
        "type": row.get("event_type") or "motion",
        "analyzed": has_thumb,
        "top_category": row.get("top_category") or "motion",
        "labels": labels if isinstance(labels, list) else [],
        "boxes": boxes if isinstance(boxes, list) else [],
        "thumb_url": _build_event_thumb_url(camera_id, date_str, row["start_sec"], row["end_sec"]) if has_thumb else "",
    }


@app.get("/api/archive/{camera_id}/events")
async def archive_day_events(
    camera_id: int,
    date: str = Query(min_length=10, max_length=10),
    user=Depends(get_current_user),
):
    cam, rec, plain_pass = _load_archive_camera_and_recorder(user, camera_id)
    try:
        date_type.fromisoformat(date)
    except ValueError:
        raise HTTPException(status_code=400, detail="Некорректная дата (формат YYYY-MM-DD)")

    try:
        tl = await get_archive_timeline(rec, plain_pass, int(cam["channel"]), date)
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Ошибка загрузки событий архива: {mask_rtsp_url(str(exc))}")

    raw_events = build_day_events_from_segments(tl.get("segments") or [])
    with get_db() as conn:
        cached_rows = conn.execute(
            """
            SELECT start_sec, end_sec, event_type, top_category, labels_json, boxes_json, thumb_path
            FROM archive_event_cache
            WHERE camera_id = ? AND event_date = ?
            """,
            (camera_id, date),
        ).fetchall()
    cache_map: Dict[Tuple[int, int], Dict[str, Any]] = {
        (int(r["start_sec"]), int(r["end_sec"])): dict(r) for r in cached_rows
    }

    out_events: List[Dict[str, Any]] = []
    for ev in raw_events:
        key = (int(ev["start"]), int(ev["end"]))
        cached = cache_map.get(key)
        if cached and cached.get("thumb_path") and os.path.isfile(cached["thumb_path"]):
            out_events.append(_serialize_cached_event(camera_id, date, cached))
        else:
            out_events.append(
                {
                    "start": key[0],
                    "end": key[1],
                    "type": ev.get("type") or "motion",
                    "analyzed": False,
                    "top_category": "motion",
                    "labels": [],
                    "boxes": [],
                    "thumb_url": "",
                }
            )
    return {
        "camera_id": camera_id,
        "date": date,
        "events": out_events,
    }


_LAST_EVENT_CACHE_PRUNE = 0.0


@app.post("/api/archive/{camera_id}/events/analyze")
async def archive_analyze_events(
    camera_id: int,
    body: ArchiveEventsAnalyzeRequest,
    request: Request,
    user=Depends(get_current_user),
):
    global _LAST_EVENT_CACHE_PRUNE
    cam, rec, plain_pass = _load_archive_camera_and_recorder(user, camera_id)
    try:
        date_type.fromisoformat(body.date)
    except ValueError:
        raise HTTPException(status_code=400, detail="Некорректная дата (формат YYYY-MM-DD)")

    now_t = time.time()
    if now_t - _LAST_EVENT_CACHE_PRUNE > 21600.0:
        _LAST_EVENT_CACHE_PRUNE = now_t
        cleanup_old_event_cache()

    thumbs_dir = os.path.join(_event_thumbs_root(), str(camera_id), body.date)
    os.makedirs(thumbs_dir, exist_ok=True)

    results: List[Dict[str, Any]] = []
    for ev in body.events:
        if await request.is_disconnected():
            break
        st = int(ev.start)
        en = max(st + 1, int(ev.end))
        ev_type = ev.type or "motion"
        with get_db() as conn:
            row = conn.execute(
                """
                SELECT start_sec, end_sec, event_type, top_category, labels_json, boxes_json, thumb_path
                FROM archive_event_cache
                WHERE camera_id = ? AND event_date = ? AND start_sec = ? AND end_sec = ?
                """,
                (camera_id, body.date, st, en),
            ).fetchone()
        if row and row["thumb_path"] and os.path.isfile(row["thumb_path"]):
            results.append(_serialize_cached_event(camera_id, body.date, dict(row)))
            continue

        thumb_bytes = await extract_archive_event_thumb(rec, plain_pass, int(cam["channel"]), body.date, st, en)
        if not thumb_bytes:
            results.append(
                {
                    "start": st,
                    "end": en,
                    "type": ev_type,
                    "analyzed": True,
                    "failed": True,
                    "top_category": ev_type,
                    "labels": [ev_type],
                    "boxes": [],
                    "thumb_url": "",
                }
            )
            continue

        thumb_path = os.path.join(thumbs_dir, f"{st}_{en}.jpg")
        try:
            with open(thumb_path, "wb") as tf:
                tf.write(thumb_bytes)
        except OSError:
            thumb_path = ""

        labels_json = json.dumps([ev_type], ensure_ascii=False, separators=(",", ":"))
        with get_db() as conn:
            conn.execute(
                """
                INSERT INTO archive_event_cache (
                    camera_id, event_date, start_sec, end_sec, event_type,
                    top_category, labels_json, boxes_json, thumb_path, analyzed_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, '[]', ?, datetime('now'))
                ON CONFLICT(camera_id, event_date, start_sec, end_sec) DO UPDATE SET
                    event_type = excluded.event_type,
                    top_category = excluded.top_category,
                    labels_json = excluded.labels_json,
                    thumb_path = excluded.thumb_path,
                    analyzed_at = datetime('now')
                """,
                (
                    camera_id,
                    body.date,
                    st,
                    en,
                    ev_type,
                    ev_type,
                    labels_json,
                    thumb_path,
                ),
            )
        results.append(
            {
                "start": st,
                "end": en,
                "type": ev_type,
                "analyzed": True,
                "top_category": ev_type,
                "labels": [ev_type],
                "boxes": [],
                "thumb_url": _build_event_thumb_url(camera_id, body.date, st, en) if thumb_path else "",
            }
        )

    return {"events": results}


@app.get("/api/archive/{camera_id}/events/thumb")
def archive_event_thumb(
    camera_id: int,
    date: str = Query(min_length=10, max_length=10),
    start: int = Query(ge=0, le=86399),
    end: int = Query(ge=1, le=86400),
    user=Depends(get_current_user),
):
    _load_archive_camera_and_recorder(user, camera_id)
    try:
        date_type.fromisoformat(date)
    except ValueError:
        raise HTTPException(status_code=400, detail="Некорректная дата (формат YYYY-MM-DD)")
    with get_db() as conn:
        row = conn.execute(
            "SELECT thumb_path FROM archive_event_cache WHERE camera_id = ? AND event_date = ? AND start_sec = ? AND end_sec = ?",
            (camera_id, date, start, end),
        ).fetchone()
    if not row or not row["thumb_path"]:
        raise HTTPException(status_code=404, detail="Миниатюра события не найдена")
    root = os.path.realpath(_event_thumbs_root())
    real_p = os.path.realpath(row["thumb_path"])
    if not real_p.startswith(root + os.sep) or not os.path.isfile(real_p):
        raise HTTPException(status_code=404, detail="Миниатюра события не найдена")
    return FileResponse(real_p, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=86400"})


@app.get("/api/archive/{camera_id}/stream")
async def archive_stream(
    camera_id: int,
    request: Request,
    start: str = Query(min_length=16, max_length=32),
    duration: int = Query(default=300, ge=5, le=1800),
    quality: str = Query(default="sub"),
    user=Depends(get_current_user),
):
    cam, rec, plain_pass = _load_archive_camera_and_recorder(user, camera_id)
    can_hd = user["role"] == "admin" or bool(user.get("allow_hd", 1))
    eff_q = quality if can_hd else "sub"
    return build_archive_stream_response(
        rec,
        plain_pass,
        cam["name"],
        int(cam["channel"]),
        start,
        duration_sec=duration,
        quality=eff_q,
        download=False,
        request=request,
        user_id=int(user["id"]),
    )


def _enforce_download_quality(quality: str, can_hd: bool) -> str:
    q = (quality or "main").strip().lower()
    if q not in ("main", "720p", "sub", "480p", "360p"):
        q = "main"
    if not can_hd and q in ("main", "720p"):
        return "sub"
    return q


@app.get("/api/archive/{camera_id}/download")
async def archive_download(
    camera_id: int,
    request: Request,
    start: str = Query(min_length=16, max_length=32),
    duration: int = Query(default=60, ge=5, le=1800),
    quality: str = Query(default="main"),
    user=Depends(get_current_user),
):
    cam, rec, plain_pass = _load_archive_camera_and_recorder(user, camera_id, require_download=True)
    can_hd = user["role"] == "admin" or bool(user.get("allow_hd", 1))
    eff_q = _enforce_download_quality(quality, can_hd)
    record_audit_event(
        "archive_download",
        user_id=int(user["id"]),
        username=user["username"],
        ip=_client_ip_for_rate_limit(request),
        target=f"cam#{camera_id} ({cam['name']})",
        detail=f"start={start} dur={duration}s q={eff_q}",
    )
    return build_archive_stream_response(
        rec,
        plain_pass,
        cam["name"],
        int(cam["channel"]),
        start,
        duration_sec=duration,
        quality=eff_q,
        download=True,
        request=request,
        user_id=int(user["id"]),
    )


@app.post("/api/archive/export/jobs")
async def create_archive_export_job(body: ArchiveExportJobRequest, request: Request, user=Depends(get_current_user)):
    t_from = body.time_from.strip()
    t_to = body.time_to.strip()
    if len(t_from) == 5:
        t_from += ":00"
    if len(t_to) == 5:
        t_to += ":59"
    try:
        start_dt = datetime.strptime(f"{body.date_from}T{t_from}", "%Y-%m-%dT%H:%M:%S")
        end_dt = datetime.strptime(f"{body.date_to}T{t_to}", "%Y-%m-%dT%H:%M:%S")
    except ValueError:
        raise HTTPException(status_code=400, detail="Некорректная дата или время периода")
    if end_dt <= start_dt:
        raise HTTPException(status_code=400, detail="Время окончания должно быть позже времени начала")
    if (end_dt - start_dt).total_seconds() > 14 * 86400:
        raise HTTPException(status_code=400, detail="Максимальный период одной выгрузки — 14 дней")

    unique_cam_ids: List[int] = []
    seen = set()
    for cid in body.camera_ids:
        if cid not in seen:
            seen.add(cid)
            unique_cam_ids.append(int(cid))

    cameras_data: List[Dict[str, Any]] = []
    for cid in unique_cam_ids:
        cam, rec, plain_pass = _load_archive_camera_and_recorder(user, cid, require_download=True)
        cameras_data.append({"cam": cam, "rec": rec, "plain_pass": plain_pass})

    can_hd = user["role"] == "admin" or bool(user.get("allow_hd", 1))
    eff_q = _enforce_download_quality(body.quality, can_hd)
    eff_mode = body.merge_mode
    if body.chunk_minutes > 0 and eff_mode == "per_day":
        eff_mode = "chunks"
    record_audit_event(
        "archive_export",
        user_id=int(user["id"]),
        username=user["username"],
        ip=_client_ip_for_rate_limit(request),
        target=f"{len(unique_cam_ids)} cam(s)",
        detail=f"{body.date_from}..{body.date_to} mode={eff_mode} q={eff_q}",
    )
    return start_export_job(
        user_id=int(user["id"]),
        cameras_data=cameras_data,
        start_dt=start_dt,
        end_dt=end_dt,
        quality=eff_q,
        chunk_minutes=body.chunk_minutes,
        merge_mode=eff_mode,
    )


@app.get("/api/archive/export/jobs/{job_id}")
def archive_export_job_status(job_id: str, user=Depends(get_current_user)):
    return get_export_job_status(job_id, user)


@app.get("/api/archive/export/jobs/{job_id}/file")
def archive_export_job_download(job_id: str, user=Depends(get_current_user)):
    file_path, filename, media_type, job_cam_ids = get_export_job_file(job_id, user)
    if user.get("role") != "admin":
        if not user.get("allow_archive_download"):
            raise HTTPException(status_code=403, detail="Нет прав на скачивание архива")
        for cid in job_cam_ids:
            if not user_can_download_camera(user, int(cid)):
                raise HTTPException(status_code=403, detail="Нет прав на скачивание архива одной из камер")
    ascii_fname = re.sub(r"[^a-zA-Z0-9._-]+", "_", filename)
    headers = {
        "Cache-Control": "no-store",
        "Content-Disposition": f'attachment; filename="{ascii_fname}"; filename*=UTF-8\'\'{quote(filename)}',
    }
    return FileResponse(file_path, media_type=media_type, headers=headers)


@app.delete("/api/archive/export/jobs/{job_id}")
def archive_export_job_cancel(job_id: str, user=Depends(get_current_user)):
    return cancel_export_job(job_id, user)


# ---------- Admin: Presets ----------

@app.get("/api/admin/presets")
def get_presets(_=Depends(require_admin)):
    return VENDOR_PRESETS


def _sanitize_recorder(rec: dict) -> dict:
    out = dict(rec)
    out["has_password"] = bool(decrypt_secret(out.get("password")))
    out["password"] = ""
    return out


def _sanitize_camera(cam: dict) -> dict:
    out = dict(cam)
    out["rtsp_url"] = mask_rtsp_url(decrypt_secret(out.get("rtsp_url")))
    out["rtsp_sub_url"] = mask_rtsp_url(decrypt_secret(out.get("rtsp_sub_url")))
    return out


# ---------- Admin: Network Discovery ----------

class DiscoverRequest(BaseModel):
    subnets: str = Field(min_length=3, max_length=512)


def _expand_targets(subnets_str: str, max_hosts: int = 1024) -> List[str]:
    ips: List[str] = []
    seen = set()

    def _add_if_allowed(ip_str: str) -> bool:
        if ip_str in seen or _is_blocked_ssrf_host(ip_str):
            return False
        seen.add(ip_str)
        ips.append(ip_str)
        return len(ips) >= max_hosts

    parts = [p.strip() for p in re.split(r"[,;\s]+", subnets_str) if p.strip()]
    for part in parts:
        try:
            if "-" in part and "/" not in part:
                # Support 192.168.1.1-254
                base, end_s = part.rsplit("-", 1)
                if "." in end_s:
                    start_ip = ipaddress.IPv4Address(base.strip())
                    end_ip = ipaddress.IPv4Address(end_s.strip())
                    for ip_int in range(int(start_ip), int(end_ip) + 1):
                        if _add_if_allowed(str(ipaddress.IPv4Address(ip_int))):
                            return ips
                else:
                    prefix, start_last = base.strip().rsplit(".", 1)
                    for last in range(int(start_last), int(end_s.strip()) + 1):
                        if 0 <= last <= 255:
                            s = str(ipaddress.IPv4Address(f"{prefix}.{last}"))
                            if _add_if_allowed(s):
                                return ips
            elif "/" in part:
                net = ipaddress.ip_network(part, strict=False)
                for host in net.hosts():
                    if _add_if_allowed(str(host)):
                        return ips
            else:
                ip = ipaddress.IPv4Address(part)
                if _add_if_allowed(str(ip)):
                    return ips
        except Exception:
            continue
    return ips


async def _tcp_open(host: str, port: int, timeout: float = 0.65) -> bool:
    try:
        conn = asyncio.open_connection(host, port)
        reader, writer = await asyncio.wait_for(conn, timeout=timeout)
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:
            pass
        return True
    except Exception:
        return False


async def _rtsp_server_banner(host: str, port: int, timeout: float = 1.2) -> str:
    if any(ch in host for ch in ("\r", "\n", "\x00", " ")):
        return ""
    try:
        reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout=timeout)
        req = f"OPTIONS rtsp://{host}:{port}/ RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: CCTVWeb\r\n\r\n"
        writer.write(req.encode("ascii"))
        await writer.drain()
        data = await asyncio.wait_for(reader.read(1024), timeout=timeout)
        writer.close()
        try:
            await writer.wait_closed()
        except Exception:
            pass
        text = data.decode(errors="replace")
        m = re.search(r"(?i)^Server:\s*(.+)$", text, re.MULTILINE)
        return m.group(1).strip() if m else ""
    except Exception:
        return ""


@app.post("/api/admin/discover")
async def admin_discover_devices(body: DiscoverRequest, request: Request, current_admin=Depends(require_admin)):
    targets = _expand_targets(body.subnets, max_hosts=1024)
    if not targets:
        raise HTTPException(
            status_code=400,
            detail="Неверный формат подсети или указаны запрещённые локальные адреса (127.0.0.0/8, 169.254.0.0/16). Пример: 192.168.1.0/24",
        )

    with get_db() as conn:
        existing_hosts = {r["host"].strip() for r in conn.execute("SELECT host FROM recorders").fetchall()}

    sem = asyncio.Semaphore(80)
    found: List[Dict[str, Any]] = []

    async def probe_host(ip: str):
        async with sem:
            p554, p9784 = await asyncio.gather(_tcp_open(ip, 554, 0.6), _tcp_open(ip, 9784, 0.6))
            if not p554 and not p9784:
                return

            if p9784 and not p554:
                found.append(
                    {
                        "host": ip,
                        "rtsp_port": 9784,
                        "vendor_preset": "devline",
                        "detected_brand": "Линия / DevLine",
                        "server_banner": "DevLine RTSP :9784",
                        "already_added": ip in existing_hosts,
                    }
                )
                return

            # Port 554 is open: inspect RTSP Server banner and vendor media ports in parallel
            banner, p34567, p37777 = await asyncio.gather(
                _rtsp_server_banner(ip, 554, 1.2),
                _tcp_open(ip, 34567, 0.5),
                _tcp_open(ip, 37777, 0.5),
            )
            bl = banner.lower().strip()
            if "qv rtsp" in bl or "qualvision" in bl:
                preset, brand = "tantos_qv", "Tantos (QV RTSP)"
            elif bl == "rtsp server":
                preset, brand = "altcam", "AltCam"
            elif "dahua" in bl or p37777:
                preset, brand = "dahua", "Dahua / RVi"
            elif "hikvision" in bl or "hiwatch" in bl:
                preset, brand = "hikvision", "Hikvision / HiWatch"
            elif "uniview" in bl or "unv" in bl:
                preset, brand = "uniview", "Uniview (UNV)"
            elif "axis" in bl:
                preset, brand = "axis", "Axis"
            elif "reolink" in bl:
                preset, brand = "reolink", "Reolink"
            elif "wisenet" in bl or "hanwha" in bl or "samsung" in bl:
                preset, brand = "wisenet", "Hanwha / Wisenet"
            elif "tp-link" in bl or "tapo" in bl or "vigi" in bl:
                preset, brand = "tplink", "TP-Link Tapo / VIGI"
            elif "tiandy" in bl:
                preset, brand = "tiandy", "Tiandy"
            elif p34567:
                preset, brand = "xm", "XM / Xiongmai"
            else:
                preset, brand = "xm", f"RTSP ({banner})" if banner else "RTSP-устройство"

            found.append(
                {
                    "host": ip,
                    "rtsp_port": 554,
                    "vendor_preset": preset,
                    "detected_brand": brand,
                    "server_banner": banner or "RTSP :554",
                    "already_added": ip in existing_hosts,
                }
            )

    await asyncio.gather(*(probe_host(ip) for ip in targets))
    found.sort(key=lambda x: tuple(int(p) for p in x["host"].split(".")))
    record_audit_event(
        "network_discover",
        user_id=current_admin["id"],
        username=current_admin["username"],
        ip=_client_ip_for_rate_limit(request),
        target=body.subnets.strip()[:120],
        detail=f"scanned={len(targets)} found={len(found)}",
    )
    return {"scanned": len(targets), "devices": found}


# ---------- Admin: Recorders ----------

@app.get("/api/admin/recorders")
def list_recorders(_=Depends(require_admin)):
    with get_db() as conn:
        rows = conn.execute(
            """
            SELECT r.*,
                   COUNT(c.id) AS camera_count,
                   COALESCE(SUM(CASE WHEN c.show_clock = 1 THEN 1 ELSE 0 END), 0) AS clock_enabled_count
            FROM recorders r
            LEFT JOIN cameras c ON c.recorder_id = r.id
            GROUP BY r.id
            ORDER BY r.id
            """
        ).fetchall()
    return [_sanitize_recorder(dict(r)) for r in rows]


@app.post("/api/admin/recorders")
async def create_recorder(body: RecorderIn, request: Request, current_admin=Depends(require_admin)):
    clean_host = _validate_recorder_host(body.host)
    if body.vendor_preset not in VENDOR_PRESETS:
        raise HTTPException(status_code=400, detail="Неизвестный шаблон регистратора")
    clean_main_tpl = _validate_recorder_template(
        body.custom_main_tpl, allow_empty=(body.vendor_preset != "custom")
    )
    clean_sub_tpl = _validate_recorder_template(body.custom_sub_tpl, allow_empty=True)
    probe = await probe_recorder_archive(
        clean_host,
        body.rtsp_port,
        body.username,
        body.password,
        body.vendor_preset,
    )
    with get_db() as conn:
        cur = conn.execute(
            """
            INSERT INTO recorders (
                name, host, rtsp_port, username, password, vendor_preset,
                custom_main_tpl, custom_sub_tpl, archive_support, archive_driver, archive_note, show_clock
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                body.name.strip(),
                clean_host,
                body.rtsp_port,
                body.username,
                encrypt_secret(body.password),
                body.vendor_preset,
                clean_main_tpl,
                clean_sub_tpl,
                probe["archive_support"],
                probe["archive_driver"],
                probe["archive_note"],
                1 if body.show_clock else 0,
            ),
        )
        rec = conn.execute("SELECT * FROM recorders WHERE id = ?", (cur.lastrowid,)).fetchone()
    record_audit_event("recorder_create", user_id=current_admin["id"], username=current_admin["username"], ip=_client_ip_for_rate_limit(request), target=f"{body.name.strip()} ({clean_host})")
    return _sanitize_recorder(dict(rec))


@app.post("/api/admin/recorders/{recorder_id}/probe-archive")
async def probe_recorder_archive_endpoint(recorder_id: int, _=Depends(require_admin)):
    with get_db() as conn:
        rec = conn.execute("SELECT * FROM recorders WHERE id = ?", (recorder_id,)).fetchone()
        if not rec:
            raise HTTPException(status_code=404, detail="Регистратор не найден")
        rec_dict = dict(rec)
    probe = await probe_recorder_archive(
        rec_dict["host"],
        rec_dict["rtsp_port"],
        rec_dict["username"],
        decrypt_secret(rec_dict["password"]),
        rec_dict["vendor_preset"],
    )
    with get_db() as conn:
        conn.execute(
            "UPDATE recorders SET archive_support = ?, archive_driver = ?, archive_note = ? WHERE id = ?",
            (probe["archive_support"], probe["archive_driver"], probe["archive_note"], recorder_id),
        )
        updated = conn.execute("SELECT * FROM recorders WHERE id = ?", (recorder_id,)).fetchone()
    return _sanitize_recorder(dict(updated))


@app.put("/api/admin/recorders/{recorder_id}")
async def update_recorder(
    recorder_id: int,
    body: RecorderIn,
    request: Request,
    rebuild_urls: bool = Query(default=True),
    current_admin=Depends(require_admin),
):
    clean_host = _validate_recorder_host(body.host)
    if body.vendor_preset not in VENDOR_PRESETS:
        raise HTTPException(status_code=400, detail="Неизвестный шаблон регистратора")
    clean_main_tpl = _validate_recorder_template(
        body.custom_main_tpl, allow_empty=(body.vendor_preset != "custom")
    )
    clean_sub_tpl = _validate_recorder_template(body.custom_sub_tpl, allow_empty=True)
    with get_db() as conn:
        existing = conn.execute("SELECT id, password FROM recorders WHERE id = ?", (recorder_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Регистратор не найден")

        # Keep existing encrypted password unless explicitly changed or cleared
        if body.clear_password:
            plain_pass = ""
        elif body.password:
            plain_pass = body.password
        else:
            plain_pass = decrypt_secret(existing["password"])
        enc_pass = encrypt_secret(plain_pass)

    probe = await probe_recorder_archive(
        clean_host,
        body.rtsp_port,
        body.username,
        plain_pass,
        body.vendor_preset,
    )

    with get_db() as conn:
        if body.show_clock is not None:
            sc_val = 1 if body.show_clock else 0
            conn.execute(
                """
                UPDATE recorders
                SET name = ?, host = ?, rtsp_port = ?, username = ?, password = ?,
                    vendor_preset = ?, custom_main_tpl = ?, custom_sub_tpl = ?,
                    archive_support = ?, archive_driver = ?, archive_note = ?, show_clock = ?
                WHERE id = ?
                """,
                (
                    body.name.strip(),
                    clean_host,
                    body.rtsp_port,
                    body.username,
                    enc_pass,
                    body.vendor_preset,
                    clean_main_tpl,
                    clean_sub_tpl,
                    probe["archive_support"],
                    probe["archive_driver"],
                    probe["archive_note"],
                    sc_val,
                    recorder_id,
                ),
            )
            conn.execute("UPDATE cameras SET show_clock = ? WHERE recorder_id = ?", (sc_val, recorder_id))
        else:
            conn.execute(
                """
                UPDATE recorders
                SET name = ?, host = ?, rtsp_port = ?, username = ?, password = ?,
                    vendor_preset = ?, custom_main_tpl = ?, custom_sub_tpl = ?,
                    archive_support = ?, archive_driver = ?, archive_note = ?
                WHERE id = ?
                """,
                (
                    body.name.strip(),
                    clean_host,
                    body.rtsp_port,
                    body.username,
                    enc_pass,
                    body.vendor_preset,
                    clean_main_tpl,
                    clean_sub_tpl,
                    probe["archive_support"],
                    probe["archive_driver"],
                    probe["archive_note"],
                    recorder_id,
                ),
            )

        if rebuild_urls:
            cams = conn.execute(
                "SELECT id, channel FROM cameras WHERE recorder_id = ?", (recorder_id,)
            ).fetchall()
            for cam in cams:
                main_u = _validate_camera_stream_url(
                    build_rtsp_url(
                        body.vendor_preset,
                        clean_host,
                        body.rtsp_port,
                        body.username,
                        plain_pass,
                        cam["channel"],
                        "main",
                        clean_main_tpl,
                        clean_sub_tpl,
                    ),
                    allow_empty=False,
                )
                sub_u = _validate_camera_stream_url(
                    build_rtsp_url(
                        body.vendor_preset,
                        clean_host,
                        body.rtsp_port,
                        body.username,
                        plain_pass,
                        cam["channel"],
                        "sub",
                        clean_main_tpl,
                        clean_sub_tpl,
                    ),
                    allow_empty=True,
                )
                conn.execute(
                    "UPDATE cameras SET rtsp_url = ?, rtsp_sub_url = ? WHERE id = ?",
                    (encrypt_secret(main_u), encrypt_secret(sub_u), cam["id"]),
                )

        rec = conn.execute("SELECT * FROM recorders WHERE id = ?", (recorder_id,)).fetchone()

    invalidate_auth_cache()
    stream_hub_manager.close_all_hubs()
    await sync_all_streams()
    record_audit_event("recorder_update", user_id=current_admin["id"], username=current_admin["username"], ip=_client_ip_for_rate_limit(request), target=f"rec#{recorder_id} ({clean_host})")
    return _sanitize_recorder(dict(rec))


def _prune_deleted_cameras_from_layouts(conn, deleted_ids) -> None:
    """Remove deleted camera IDs from all saved user_layouts (slots_json & views_json)."""
    del_set = {int(cid) for cid in deleted_ids if cid is not None}
    if not del_set:
        return

    def _clean_slots(slots_list):
        if not isinstance(slots_list, list):
            return slots_list, False
        changed = False
        out = []
        for s in slots_list:
            if isinstance(s, dict) and s.get("cameraId") is not None:
                try:
                    if int(s["cameraId"]) in del_set:
                        out.append(None)
                        changed = True
                        continue
                except (TypeError, ValueError):
                    pass
            out.append(s)
        return out, changed

    rows = conn.execute("SELECT user_id, slots_json, views_json FROM user_layouts").fetchall()
    for r in rows:
        dirty = False
        try:
            slots = json.loads(r["slots_json"] or "[]")
        except Exception:
            slots = []
        new_slots, s_chg = _clean_slots(slots)
        if s_chg:
            dirty = True

        try:
            views = json.loads(r["views_json"] or "{}")
        except Exception:
            views = {}
        new_views = views
        if isinstance(views, dict):
            cleaned_views = {}
            for vk, vv in views.items():
                if isinstance(vv, dict) and isinstance(vv.get("slots"), list):
                    vs, v_chg = _clean_slots(vv["slots"])
                    if v_chg:
                        dirty = True
                        vv = dict(vv)
                        vv["slots"] = vs
                cleaned_views[vk] = vv
            new_views = cleaned_views

        if dirty:
            conn.execute(
                "UPDATE user_layouts SET slots_json = ?, views_json = ?, updated_at = datetime('now') WHERE user_id = ?",
                (
                    json.dumps(new_slots, ensure_ascii=False, separators=(",", ":")),
                    json.dumps(new_views, ensure_ascii=False, separators=(",", ":")),
                    r["user_id"],
                ),
            )


@app.delete("/api/admin/recorders/{recorder_id}")
async def delete_recorder(recorder_id: int, request: Request, current_admin=Depends(require_admin)):
    with get_db() as conn:
        cam_ids = [
            int(r["id"])
            for r in conn.execute("SELECT id FROM cameras WHERE recorder_id = ?", (recorder_id,)).fetchall()
        ]
        cur = conn.execute("DELETE FROM recorders WHERE id = ?", (recorder_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Регистратор не найден")
        _prune_deleted_cameras_from_layouts(conn, cam_ids)
    invalidate_auth_cache()
    for cid in cam_ids:
        stream_hub_manager.close_camera_hubs(cid)
    await sync_all_streams()
    record_audit_event("recorder_delete", user_id=current_admin["id"], username=current_admin["username"], ip=_client_ip_for_rate_limit(request), target=f"rec#{recorder_id}")
    return {"ok": True}


@app.post("/api/admin/recorders/{recorder_id}/generate-channels")
async def generate_channels(recorder_id: int, body: GenerateChannelsRequest, _=Depends(require_admin)):
    with get_db() as conn:
        rec = conn.execute("SELECT * FROM recorders WHERE id = ?", (recorder_id,)).fetchone()
        if not rec:
            raise HTTPException(status_code=404, detail="Регистратор не найден")

        target_channels = set(range(body.start_channel, body.start_channel + body.count))
        existing_map = {
            r["channel"]: r["id"]
            for r in conn.execute(
                "SELECT id, channel FROM cameras WHERE recorder_id = ?", (recorder_id,)
            ).fetchall()
        }

        removed_cam_ids: List[int] = []
        if body.replace_existing:
            # Remove only channels outside the new range, preserving names/IDs/permissions of kept channels
            for ch, cid in list(existing_map.items()):
                if ch not in target_channels:
                    conn.execute("DELETE FROM cameras WHERE id = ?", (cid,))
                    removed_cam_ids.append(int(cid))
                    del existing_map[ch]
            if removed_cam_ids:
                _prune_deleted_cameras_from_layouts(conn, removed_cam_ids)

        rec_pass = decrypt_secret(rec["password"])
        created = 0
        updated = 0
        for ch in range(body.start_channel, body.start_channel + body.count):
            main_u = _validate_camera_stream_url(
                build_rtsp_url(
                    rec["vendor_preset"],
                    rec["host"],
                    rec["rtsp_port"],
                    rec["username"],
                    rec_pass,
                    ch,
                    "main",
                    rec["custom_main_tpl"],
                    rec["custom_sub_tpl"],
                ),
                allow_empty=False,
            )
            sub_u = _validate_camera_stream_url(
                build_rtsp_url(
                    rec["vendor_preset"],
                    rec["host"],
                    rec["rtsp_port"],
                    rec["username"],
                    rec_pass,
                    ch,
                    "sub",
                    rec["custom_main_tpl"],
                    rec["custom_sub_tpl"],
                ),
                allow_empty=True,
            )
            if ch in existing_map:
                # Never overwrite custom camera names — only refresh RTSP URLs
                if body.replace_existing:
                    conn.execute(
                        "UPDATE cameras SET rtsp_url = ?, rtsp_sub_url = ? WHERE id = ?",
                        (encrypt_secret(main_u), encrypt_secret(sub_u), existing_map[ch]),
                    )
                    updated += 1
                continue
            conn.execute(
                """
                INSERT INTO cameras (recorder_id, name, channel, rtsp_url, rtsp_sub_url, enabled, show_clock, sort_order)
                VALUES (?, ?, ?, ?, ?, 1, ?, ?)
                """,
                (recorder_id, f"Канал {ch}", ch, encrypt_secret(main_u), encrypt_secret(sub_u), int(rec["show_clock"] or 0), ch),
            )
            created += 1

    invalidate_auth_cache()
    await sync_all_streams()
    return {"ok": True, "created": created, "updated": updated}


def _probe_rtsp_describe(rtsp_url: str, username: str, password: str, timeout: float = 2.5):
    """Return (status_code, content_base) or (0, '') on network error."""
    raw = rtsp_url
    if raw.startswith("ffmpeg:"):
        raw = raw[len("ffmpeg:"):]
    if "#" in raw:
        raw = raw.split("#", 1)[0]
    parsed = urlparse(raw)
    host = parsed.hostname
    port = parsed.port or 554
    if not host or _is_blocked_ssrf_host(host):
        return 0, ""
    path = parsed.path or "/"
    if parsed.query:
        path += f"?{parsed.query}"
    clean_url = f"rtsp://{host}:{port}{path}".replace("\r", "").replace("\n", "").replace("\x00", "")
    safe_user = (username or "").replace("\r", "").replace("\n", "").replace("\x00", "")
    safe_pass = (password or "").replace("\r", "").replace("\n", "").replace("\x00", "")

    try:
        s = socket.create_connection((host, port), timeout=timeout)
        s.settimeout(timeout)
        try:
            req1 = f"DESCRIBE {clean_url} RTSP/1.0\r\nCSeq: 1\r\nUser-Agent: CCTVWeb\r\nAccept: application/sdp\r\n\r\n"
            s.sendall(req1.encode())
            data = s.recv(4096).decode(errors="replace")
            first = data.splitlines()[0] if data else ""
            m = re.search(r"RTSP/\d\.\d\s+(\d{3})", first)
            code = int(m.group(1)) if m else 0
            resp_data = data

            if code == 401:
                auth_header = ""
                if "Digest" in data:
                    realm_m = re.search(r'realm="([^"\r\n]+)"', data)
                    nonce_m = re.search(r'nonce="([^"\r\n]+)"', data)
                    if realm_m and nonce_m:
                        realm = realm_m.group(1).replace("\r", "").replace("\n", "")
                        nonce = nonce_m.group(1).replace("\r", "").replace("\n", "")
                        ha1 = hashlib.md5(f"{safe_user}:{realm}:{safe_pass}".encode()).hexdigest()
                        ha2 = hashlib.md5(f"DESCRIBE:{clean_url}".encode()).hexdigest()
                        resp_h = hashlib.md5(f"{ha1}:{nonce}:{ha2}".encode()).hexdigest()
                        quoted_u = safe_user.replace("\\", "\\\\").replace('"', '\\"')
                        auth_header = (
                            f'Digest username="{quoted_u}", realm="{realm}", '
                            f'nonce="{nonce}", uri="{clean_url}", response="{resp_h}"'
                        )
                elif "Basic" in data:
                    b64 = base64.b64encode(f"{safe_user}:{safe_pass}".encode()).decode()
                    auth_header = f"Basic {b64}"

                if auth_header:
                    req2 = (
                        f"DESCRIBE {clean_url} RTSP/1.0\r\nCSeq: 2\r\nUser-Agent: CCTVWeb\r\n"
                        f"Accept: application/sdp\r\nAuthorization: {auth_header}\r\n\r\n"
                    )
                    s.sendall(req2.encode())
                    data2 = s.recv(4096).decode(errors="replace")
                    first2 = data2.splitlines()[0] if data2 else ""
                    m2 = re.search(r"RTSP/\d\.\d\s+(\d{3})", first2)
                    code = int(m2.group(1)) if m2 else code
                    resp_data = data2

            cb_m = re.search(r"(?i)^Content-Base:\s*(.+)$", resp_data, re.MULTILINE)
            content_base = cb_m.group(1).strip() if cb_m else ""
            return code, content_base
        finally:
            s.close()
    except Exception:
        return 0, ""


def _rtsp_status_reason(code: int) -> str:
    if code == 404:
        return "RTSP 404 (поток не найден / отключён)"
    if code == 401:
        return "RTSP 401 (ошибка авторизации)"
    if code == 551:
        return "RTSP 551 (пустой канал)"
    if code == 0:
        return "Нет ответа по RTSP (таймаут)"
    return f"RTSP {code}"


@app.post("/api/admin/recorders/{recorder_id}/auto-detect")
async def auto_detect_channels(
    recorder_id: int,
    request: Request,
    max_channels: int = Query(default=32, ge=1, le=64),
    refresh_names: bool = Query(default=False),
    verify_rtsp: bool = Query(default=True),
    dry_run: bool = Query(default=False),
    prune_missing: bool = Query(default=False),
    body: Optional[AutoDetectRequest] = None,
    current_admin=Depends(require_admin),
):
    if body is not None:
        max_channels = body.max_channels
        refresh_names = body.refresh_names
        verify_rtsp = body.verify_rtsp
        dry_run = body.dry_run
        prune_missing = body.prune_missing
        explicit_delete_ids = set(body.delete_camera_ids) if body.delete_camera_ids is not None else None
    else:
        explicit_delete_ids = None

    with get_db() as conn:
        rec = conn.execute("SELECT * FROM recorders WHERE id = ?", (recorder_id,)).fetchone()
        if not rec:
            raise HTTPException(status_code=404, detail="Регистратор не найден")
        rec_dict = dict(rec)
        existing_rows = conn.execute(
            "SELECT id, channel, name, enabled FROM cameras WHERE recorder_id = ? ORDER BY channel, id",
            (recorder_id,),
        ).fetchall()

    existing_by_ch: Dict[int, Dict[str, Any]] = {int(r["channel"]): dict(r) for r in existing_rows}
    rec_pass = decrypt_secret(rec_dict["password"])
    detected: List[int] = []
    probe_codes: Dict[int, int] = {}
    offline_found: List[Dict[str, Any]] = []
    seen_bases = set()
    auth_failed = False

    async def _probe_ch(ch: int) -> Tuple[int, str]:
        url = build_rtsp_url(
            rec_dict["vendor_preset"],
            rec_dict["host"],
            rec_dict["rtsp_port"],
            rec_dict["username"],
            rec_pass,
            ch,
            "main",
            rec_dict["custom_main_tpl"],
            rec_dict["custom_sub_tpl"],
        )
        return await asyncio.to_thread(_probe_rtsp_describe, url, rec_dict["username"], rec_pass)

    # 1. For DevLine, pull channel list & names from HTTP API (:9786/cameras) and optionally verify each live RTSP stream
    devline_names: Dict[int, str] = {}
    devline_api_channels: List[int] = []
    if rec_dict["vendor_preset"] == "devline":
        try:
            async with httpx.AsyncClient(timeout=5.0) as client:
                r = await client.get(
                    f"http://{rec_dict['host']}:9786/cameras",
                    auth=(rec_dict["username"], rec_pass),
                    headers={"Accept": "application/json"},
                )
                if r.status_code == 200:
                    for item in r.json():
                        if isinstance(item, dict) and item.get("uri"):
                            m = re.search(r"/cameras/(\d+)$", str(item["uri"]))
                            if m:
                                ch_num = int(m.group(1)) + 1
                                devline_api_channels.append(ch_num)
                                if item.get("name"):
                                    devline_names[ch_num] = str(item["name"])
                    devline_api_channels = sorted(set(devline_api_channels))
                elif r.status_code == 401:
                    logger.warning("DevLine /cameras auth failed (401) for %s", rec_dict["host"])
                    if refresh_names:
                        raise HTTPException(
                            status_code=400,
                            detail="Линия HTTP API (порт 9786) отклонил логин/пароль (401 Unauthorized).",
                        )
                else:
                    logger.warning("DevLine /cameras returned HTTP %s for %s", r.status_code, rec_dict["host"])
                    if refresh_names:
                        raise HTTPException(
                            status_code=502,
                            detail=f"Линия HTTP API ({rec_dict['host']}:9786) вернул HTTP {r.status_code}",
                        )
        except HTTPException:
            raise
        except Exception as exc:
            logger.warning("DevLine /cameras request failed for %s: %s", rec_dict["host"], exc)
            if refresh_names:
                raise HTTPException(
                    status_code=502,
                    detail=f"Не удалось получить имена камер с Линии ({rec_dict['host']}:9786): {mask_rtsp_url(str(exc))}",
                )
        if refresh_names and not devline_names:
            raise HTTPException(
                status_code=502,
                detail="Линия HTTP API не вернул список имён камер",
            )

        if devline_api_channels:
            if verify_rtsp:
                sem = asyncio.Semaphore(6)

                async def _check_devline_ch(ch: int):
                    async with sem:
                        c, _ = await _probe_ch(ch)
                        return ch, c

                probe_res = await asyncio.gather(*(_check_devline_ch(ch) for ch in devline_api_channels))
                for ch, code in probe_res:
                    probe_codes[ch] = code
                    if code == 200:
                        detected.append(ch)
                    elif code == 401:
                        auth_failed = True
                    else:
                        offline_found.append(
                            {
                                "channel": ch,
                                "name": devline_names.get(ch, f"Канал {ch}"),
                                "status_code": code,
                                "reason": _rtsp_status_reason(code),
                            }
                        )
                detected.sort()
            else:
                detected = list(devline_api_channels)
                for ch in detected:
                    probe_codes[ch] = 200

    # 2. Universal RTSP scan for all other recorders (or DevLine fallback if :9786 wasn't reachable)
    if not detected and not auth_failed and not devline_api_channels:
        consecutive_misses = 0
        for ch in range(1, max_channels + 1):
            code, cbase = await _probe_ch(ch)
            probe_codes[ch] = code
            if code == 200:
                # Guard against NVRs that ignore channel number and return identical Content-Base
                if rec_dict["vendor_preset"] != "altcam":
                    if cbase and cbase in seen_bases:
                        break
                    if cbase:
                        seen_bases.add(cbase)
                detected.append(ch)
                consecutive_misses = 0
            elif code == 401 and ch == 1:
                auth_failed = True
                break
            elif code == 0 and ch == 1:
                raise HTTPException(
                    status_code=502,
                    detail=f"Не удалось подключиться к {rec_dict['host']}:{rec_dict['rtsp_port']} — проверьте IP и доступность порта",
                )
            else:
                consecutive_misses += 1
                if ch >= 4 and consecutive_misses >= 4:
                    break

    # Always explicitly verify any existing DB channels that weren't probed yet (e.g. high channel numbers past a gap)
    unprobed_existing = [ch for ch in existing_by_ch.keys() if ch not in probe_codes]
    if unprobed_existing and not auth_failed:
        sem_ex = asyncio.Semaphore(6)

        async def _check_existing_ch(ch: int):
            async with sem_ex:
                c, _ = await _probe_ch(ch)
                return ch, c

        for ch, code in await asyncio.gather(*(_check_existing_ch(ch) for ch in unprobed_existing)):
            probe_codes[ch] = code
            if code == 200 and ch not in detected:
                detected.append(ch)
        detected.sort()

    if auth_failed:
        raise HTTPException(
            status_code=400,
            detail="Регистратор отклонил логин/пароль (401 Unauthorized). Проверьте учётные данные регистратора.",
        )

    if not detected:
        raise HTTPException(
            status_code=404,
            detail="Активные каналы не найдены. Проверьте доступность регистратора или выберите другой шаблон RTSP.",
        )

    detected_set = set(detected)
    _default_name_re = re.compile(r"^(канал|камера|channel|camera)\s*\d+$", re.I)

    to_add: List[Dict[str, Any]] = []
    to_update: List[Dict[str, Any]] = []
    to_remove: List[Dict[str, Any]] = []

    for ch in detected:
        if ch in existing_by_ch:
            ex = existing_by_ch[ch]
            cur_name = ex["name"] or ""
            nvr_name = (devline_names.get(ch) or "").strip()
            will_rename = bool(
                nvr_name
                and nvr_name != cur_name
                and (refresh_names or _default_name_re.match(cur_name.strip()))
            )
            to_update.append(
                {
                    "id": ex["id"],
                    "channel": ch,
                    "name": cur_name,
                    "new_name": nvr_name if will_rename else cur_name,
                    "will_rename": will_rename,
                }
            )
        else:
            to_add.append({"channel": ch, "name": devline_names.get(ch, f"Канал {ch}")})

    for ch, ex in sorted(existing_by_ch.items()):
        if ch not in detected_set:
            code = probe_codes.get(ch, 404)
            to_remove.append(
                {
                    "id": ex["id"],
                    "channel": ch,
                    "name": ex["name"] or f"Канал {ch}",
                    "status_code": code,
                    "reason": _rtsp_status_reason(code),
                }
            )

    if dry_run:
        return {
            "ok": True,
            "dry_run": True,
            "detected_channels": detected,
            "to_add": to_add,
            "to_update": to_update,
            "to_remove": to_remove,
            "offline_found": [o for o in offline_found if o["channel"] not in existing_by_ch],
        }

    created = 0
    updated = 0
    renamed = 0
    deleted = 0
    removable_ids = {item["id"] for item in to_remove}
    touched_hub_cam_ids: List[int] = []
    deleted_cam_ids: List[int] = []

    with get_db() as conn:
        existing_urls_by_id = {
            int(r["id"]): (decrypt_secret(r["rtsp_url"]), decrypt_secret(r["rtsp_sub_url"]))
            for r in conn.execute(
                "SELECT id, rtsp_url, rtsp_sub_url FROM cameras WHERE recorder_id = ?",
                (recorder_id,),
            ).fetchall()
        }
        for ch in detected:
            main_u = _validate_camera_stream_url(
                build_rtsp_url(
                    rec_dict["vendor_preset"],
                    rec_dict["host"],
                    rec_dict["rtsp_port"],
                    rec_dict["username"],
                    rec_pass,
                    ch,
                    "main",
                    rec_dict["custom_main_tpl"],
                    rec_dict["custom_sub_tpl"],
                ),
                allow_empty=False,
            )
            sub_u = _validate_camera_stream_url(
                build_rtsp_url(
                    rec_dict["vendor_preset"],
                    rec_dict["host"],
                    rec_dict["rtsp_port"],
                    rec_dict["username"],
                    rec_pass,
                    ch,
                    "sub",
                    rec_dict["custom_main_tpl"],
                    rec_dict["custom_sub_tpl"],
                ),
                allow_empty=True,
            )
            if ch in existing_by_ch:
                cam_id = existing_by_ch[ch]["id"]
                cur_name = existing_by_ch[ch]["name"] or ""
                nvr_name = (devline_names.get(ch) or "").strip()
                should_rename = bool(
                    nvr_name
                    and nvr_name != cur_name
                    and (refresh_names or _default_name_re.match(cur_name.strip()))
                )
                prev_main, prev_sub = existing_urls_by_id.get(int(cam_id), ("", ""))
                urls_changed = (prev_main != main_u) or (prev_sub != sub_u)
                if should_rename:
                    conn.execute(
                        "UPDATE cameras SET name = ?, rtsp_url = ?, rtsp_sub_url = ? WHERE id = ?",
                        (nvr_name, encrypt_secret(main_u), encrypt_secret(sub_u), cam_id),
                    )
                    renamed += 1
                    updated += 1
                elif urls_changed:
                    # Preserve custom camera name, permissions, and aliases — only refresh changed RTSP URLs
                    conn.execute(
                        "UPDATE cameras SET rtsp_url = ?, rtsp_sub_url = ? WHERE id = ?",
                        (encrypt_secret(main_u), encrypt_secret(sub_u), cam_id),
                    )
                    updated += 1
                if urls_changed:
                    touched_hub_cam_ids.append(int(cam_id))
                continue
            cname = devline_names.get(ch, f"Канал {ch}")
            conn.execute(
                """
                INSERT INTO cameras (recorder_id, name, channel, rtsp_url, rtsp_sub_url, enabled, show_clock, sort_order)
                VALUES (?, ?, ?, ?, ?, 1, ?, ?)
                """,
                (recorder_id, cname, ch, encrypt_secret(main_u), encrypt_secret(sub_u), int(rec_dict.get("show_clock") or 0), ch),
            )
            created += 1

        # Safe pruning: ONLY delete verified-missing/dead channels belonging to this recorder
        if prune_missing and removable_ids:
            ids_to_del = (
                removable_ids.intersection(explicit_delete_ids)
                if explicit_delete_ids is not None
                else removable_ids
            )
            for cid in ids_to_del:
                cur = conn.execute(
                    "DELETE FROM cameras WHERE id = ? AND recorder_id = ?",
                    (int(cid), recorder_id),
                )
                if cur.rowcount:
                    deleted += int(cur.rowcount)
                    deleted_cam_ids.append(int(cid))
                    touched_hub_cam_ids.append(int(cid))
            if deleted_cam_ids:
                _prune_deleted_cameras_from_layouts(conn, deleted_cam_ids)

    invalidate_auth_cache()
    for cid in touched_hub_cam_ids:
        stream_hub_manager.close_camera_hubs(cid)
    await sync_all_streams()
    record_audit_event(
        "recorder_sync_channels",
        user_id=current_admin["id"],
        username=current_admin["username"],
        ip=_client_ip_for_rate_limit(request),
        target=f"rec#{recorder_id} ({rec_dict['name']})",
        detail=f"detected={len(detected)} created={created} updated={updated} renamed={renamed} deleted={deleted}",
    )
    return {
        "ok": True,
        "detected_channels": detected,
        "created": created,
        "updated": updated,
        "renamed": renamed,
        "deleted": deleted,
        "missing_count": len(to_remove),
    }


# ---------- Admin: Cameras ----------

@app.get("/api/admin/cameras")
def admin_list_cameras(_=Depends(require_admin)):
    with get_db() as conn:
        rows = conn.execute(
            """
            SELECT c.*,
                   COALESCE(NULLIF(c.group_name, ''), r.name, 'Отдельные камеры') AS recorder_name,
                   COALESCE(r.name, '') AS actual_recorder_name,
                   COALESCE(r.archive_support, 'none') AS archive_support,
                   COALESCE(r.archive_driver, '') AS archive_driver
            FROM cameras c
            LEFT JOIN recorders r ON r.id = c.recorder_id
            ORDER BY COALESCE(r.id, 999999), c.sort_order, c.channel, c.id
            """
        ).fetchall()
        alias_rows = conn.execute(
            """
            SELECT a.camera_id, a.user_id, a.alias, u.username, u.first_name, u.last_name
            FROM user_camera_aliases a
            INNER JOIN users u ON u.id = a.user_id
            ORDER BY u.username
            """
        ).fetchall()

    alias_map: Dict[int, List[Dict[str, Any]]] = {}
    for a in alias_rows:
        full_name = " ".join(p for p in (a["first_name"], a["last_name"]) if p).strip()
        alias_map.setdefault(a["camera_id"], []).append(
            {
                "user_id": a["user_id"],
                "username": a["username"],
                "full_name": full_name,
                "alias": a["alias"],
            }
        )

    result = []
    for r in rows:
        item = _sanitize_camera(dict(r))
        item["aliases"] = alias_map.get(item["id"], [])
        result.append(item)
    return result


@app.delete("/api/admin/cameras/{camera_id}/aliases/{user_id}")
def admin_delete_camera_alias(camera_id: int, user_id: int, _=Depends(require_admin)):
    with get_db() as conn:
        conn.execute(
            "DELETE FROM user_camera_aliases WHERE camera_id = ? AND user_id = ?",
            (camera_id, user_id),
        )
    return {"ok": True}


@app.post("/api/admin/cameras")
async def admin_create_camera(body: CameraIn, request: Request, current_admin=Depends(require_admin)):
    safe_main = _validate_camera_stream_url(body.rtsp_url, allow_empty=False)
    safe_sub = _validate_camera_stream_url(body.rtsp_sub_url, allow_empty=True)
    with get_db() as conn:
        cur = conn.execute(
            """
            INSERT INTO cameras (recorder_id, group_name, name, channel, rtsp_url, rtsp_sub_url, enabled, show_clock, sort_order)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                body.recorder_id,
                body.group_name.strip(),
                body.name.strip(),
                body.channel,
                encrypt_secret(safe_main),
                encrypt_secret(safe_sub),
                1 if body.enabled else 0,
                1 if body.show_clock else 0,
                body.sort_order,
            ),
        )
        cam = conn.execute("SELECT * FROM cameras WHERE id = ?", (cur.lastrowid,)).fetchone()
    invalidate_auth_cache()
    await sync_all_streams()
    record_audit_event("camera_create", user_id=current_admin["id"], username=current_admin["username"], ip=_client_ip_for_rate_limit(request), target=body.name.strip())
    return _sanitize_camera(dict(cam))


@app.put("/api/admin/cameras/clock")
def admin_update_cameras_clock(body: CameraClockBulkIn, request: Request, current_admin=Depends(require_admin)):
    clean_ids = sorted({int(cid) for cid in body.camera_ids if isinstance(cid, int) and cid > 0})
    with get_db() as conn:
        conn.execute("UPDATE cameras SET show_clock = 0")
        enabled_count = 0
        if clean_ids:
            placeholders = ",".join("?" for _ in clean_ids)
            cur = conn.execute(
                f"UPDATE cameras SET show_clock = 1 WHERE id IN ({placeholders})",
                clean_ids,
            )
            enabled_count = int(cur.rowcount or 0)
    record_audit_event(
        "camera_clock_update",
        user_id=current_admin["id"],
        username=current_admin["username"],
        ip=_client_ip_for_rate_limit(request),
        detail=f"enabled={enabled_count}",
    )
    return {"ok": True, "enabled_count": enabled_count}


@app.put("/api/admin/cameras/{camera_id}")
async def admin_update_camera(camera_id: int, body: CameraIn, request: Request, current_admin=Depends(require_admin)):
    with get_db() as conn:
        existing = conn.execute("SELECT rtsp_url, rtsp_sub_url FROM cameras WHERE id = ?", (camera_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Камера не найдена")

        # If admin left masked URL unchanged, keep the original encrypted URL
        existing_main_masked = mask_rtsp_url(decrypt_secret(existing["rtsp_url"]))
        existing_sub_masked = mask_rtsp_url(decrypt_secret(existing["rtsp_sub_url"]))
        submitted_main = body.rtsp_url.strip()
        submitted_sub = body.rtsp_sub_url.strip()
        if submitted_main == existing_main_masked:
            new_main = existing["rtsp_url"]
        else:
            new_main = encrypt_secret(_validate_camera_stream_url(submitted_main, allow_empty=False))
        if submitted_sub == existing_sub_masked:
            new_sub = existing["rtsp_sub_url"]
        else:
            new_sub = encrypt_secret(_validate_camera_stream_url(submitted_sub, allow_empty=True))

        conn.execute(
            """
            UPDATE cameras
            SET recorder_id = ?, group_name = ?, name = ?, channel = ?, rtsp_url = ?, rtsp_sub_url = ?, enabled = ?, show_clock = ?, sort_order = ?
            WHERE id = ?
            """,
            (
                body.recorder_id,
                body.group_name.strip(),
                body.name.strip(),
                body.channel,
                new_main,
                new_sub,
                1 if body.enabled else 0,
                1 if body.show_clock else 0,
                body.sort_order,
                camera_id,
            ),
        )
        cam = conn.execute("SELECT * FROM cameras WHERE id = ?", (camera_id,)).fetchone()
    invalidate_auth_cache()
    stream_hub_manager.close_camera_hubs(camera_id)
    await sync_all_streams()
    record_audit_event("camera_update", user_id=current_admin["id"], username=current_admin["username"], ip=_client_ip_for_rate_limit(request), target=f"cam#{camera_id} ({body.name.strip()})")
    return _sanitize_camera(dict(cam))


class CameraRename(BaseModel):
    name: str = Field(min_length=1, max_length=128)


@app.patch("/api/admin/cameras/{camera_id}/rename")
def admin_rename_camera(camera_id: int, body: CameraRename, _=Depends(require_admin)):
    with get_db() as conn:
        cur = conn.execute("UPDATE cameras SET name = ? WHERE id = ?", (body.name.strip(), camera_id))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Камера не найдена")
    return {"ok": True, "id": camera_id, "name": body.name.strip()}


@app.delete("/api/admin/cameras/{camera_id}")
async def admin_delete_camera(camera_id: int, request: Request, current_admin=Depends(require_admin)):
    with get_db() as conn:
        row = conn.execute("SELECT name FROM cameras WHERE id = ?", (camera_id,)).fetchone()
        cur = conn.execute("DELETE FROM cameras WHERE id = ?", (camera_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Камера не найдена")
        _prune_deleted_cameras_from_layouts(conn, [camera_id])
        cname = row["name"] if row else f"cam#{camera_id}"
    invalidate_auth_cache()
    stream_hub_manager.close_camera_hubs(camera_id)
    await sync_all_streams()
    record_audit_event("camera_delete", user_id=current_admin["id"], username=current_admin["username"], ip=_client_ip_for_rate_limit(request), target=f"cam#{camera_id} ({cname})")
    return {"ok": True}


@app.post("/api/admin/sync")
async def admin_sync_streams(request: Request, current_admin=Depends(require_admin)):
    invalidate_auth_cache()
    stream_hub_manager.close_all_hubs()
    await sync_all_streams(force=True)
    record_audit_event("streams_sync", user_id=current_admin["id"], username=current_admin["username"], ip=_client_ip_for_rate_limit(request))
    return {"ok": True}


# ---------- Admin: Roles (Presets) ----------

@app.get("/api/admin/roles")
def admin_list_roles(_=Depends(require_admin)):
    with get_db() as conn:
        roles = rows_to_list(
            conn.execute(
                """
                SELECT r.*, COUNT(DISTINCT u.id) AS user_count
                FROM roles r
                LEFT JOIN users u ON u.custom_role_id = r.id
                GROUP BY r.id
                ORDER BY r.id
                """
            ).fetchall()
        )
        perms = conn.execute("SELECT role_id, camera_id, allow_archive, allow_download FROM role_camera_permissions").fetchall()
    perm_map: Dict[int, List[int]] = {}
    arch_map: Dict[int, List[int]] = {}
    dl_map: Dict[int, List[int]] = {}
    for p in perms:
        perm_map.setdefault(p["role_id"], []).append(p["camera_id"])
        if p["allow_archive"]:
            arch_map.setdefault(p["role_id"], []).append(p["camera_id"])
        if p["allow_download"]:
            dl_map.setdefault(p["role_id"], []).append(p["camera_id"])
    for r in roles:
        r["camera_ids"] = perm_map.get(r["id"], [])
        r["archive_camera_ids"] = arch_map.get(r["id"], [])
        r["download_camera_ids"] = dl_map.get(r["id"], [])
    return roles


@app.post("/api/admin/roles")
def admin_create_role(body: RoleIn, request: Request, current_admin=Depends(require_admin)):
    dl_set = set(body.download_camera_ids)
    arch_set = set(body.archive_camera_ids) | dl_set
    cam_set = set(body.camera_ids) | arch_set
    eff_allow_arch = 1 if (body.allow_archive or len(arch_set) > 0) else 0
    eff_allow_dl = 1 if (eff_allow_arch and (body.allow_archive_download or len(dl_set) > 0)) else 0
    if not eff_allow_dl:
        dl_set = set()
    with get_db() as conn:
        existing = conn.execute("SELECT id FROM roles WHERE name = ?", (body.name.strip(),)).fetchone()
        if existing:
            raise HTTPException(status_code=400, detail="Роль с таким названием уже существует")
        cur = conn.execute(
            """
            INSERT INTO roles (
                name, description, allow_hd, rename_mode, allow_reorder, allow_fullscreen,
                allow_archive, allow_archive_download, allow_audit_log, allow_server_stats, session_ttl_minutes
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                body.name.strip(),
                body.description.strip(),
                1 if body.allow_hd else 0,
                body.rename_mode,
                1 if body.allow_reorder else 0,
                1 if body.allow_fullscreen else 0,
                eff_allow_arch,
                eff_allow_dl,
                1 if body.allow_audit_log else 0,
                1 if body.allow_server_stats else 0,
                body.session_ttl_minutes,
            ),
        )
        rid = cur.lastrowid
        for cid in cam_set:
            conn.execute(
                "INSERT OR IGNORE INTO role_camera_permissions (role_id, camera_id, allow_archive, allow_download) VALUES (?, ?, ?, ?)",
                (rid, cid, 1 if cid in arch_set else 0, 1 if cid in dl_set else 0),
            )
    record_audit_event("role_create", user_id=current_admin["id"], username=current_admin["username"], ip=_client_ip_for_rate_limit(request), target=body.name.strip())
    return {"id": rid, "name": body.name.strip()}


@app.put("/api/admin/roles/{role_id}")
def admin_update_role(role_id: int, body: RoleIn, request: Request, current_admin=Depends(require_admin)):
    dl_set = set(body.download_camera_ids)
    arch_set = set(body.archive_camera_ids) | dl_set
    cam_set = set(body.camera_ids) | arch_set
    eff_allow_arch = 1 if (body.allow_archive or len(arch_set) > 0) else 0
    eff_allow_dl = 1 if (eff_allow_arch and (body.allow_archive_download or len(dl_set) > 0)) else 0
    if not eff_allow_dl:
        dl_set = set()
    with get_db() as conn:
        existing = conn.execute("SELECT id FROM roles WHERE id = ?", (role_id,)).fetchone()
        if not existing:
            raise HTTPException(status_code=404, detail="Роль не найдена")
        dup = conn.execute(
            "SELECT id FROM roles WHERE name = ? AND id != ?", (body.name.strip(), role_id)
        ).fetchone()
        if dup:
            raise HTTPException(status_code=400, detail="Роль с таким названием уже существует")
        conn.execute(
            """
            UPDATE roles
            SET name = ?, description = ?, allow_hd = ?, rename_mode = ?, allow_reorder = ?, allow_fullscreen = ?,
                allow_archive = ?, allow_archive_download = ?, allow_audit_log = ?, allow_server_stats = ?, session_ttl_minutes = ?
            WHERE id = ?
            """,
            (
                body.name.strip(),
                body.description.strip(),
                1 if body.allow_hd else 0,
                body.rename_mode,
                1 if body.allow_reorder else 0,
                1 if body.allow_fullscreen else 0,
                eff_allow_arch,
                eff_allow_dl,
                1 if body.allow_audit_log else 0,
                1 if body.allow_server_stats else 0,
                body.session_ttl_minutes,
                role_id,
            ),
        )
        conn.execute("DELETE FROM role_camera_permissions WHERE role_id = ?", (role_id,))
        for cid in cam_set:
            conn.execute(
                "INSERT OR IGNORE INTO role_camera_permissions (role_id, camera_id, allow_archive, allow_download) VALUES (?, ?, ?, ?)",
                (role_id, cid, 1 if cid in arch_set else 0, 1 if cid in dl_set else 0),
            )
    invalidate_auth_cache()
    record_audit_event("role_update", user_id=current_admin["id"], username=current_admin["username"], ip=_client_ip_for_rate_limit(request), target=f"role#{role_id} ({body.name.strip()})")
    return {"ok": True}


@app.delete("/api/admin/roles/{role_id}")
def admin_delete_role(role_id: int, request: Request, current_admin=Depends(require_admin)):
    with get_db() as conn:
        row = conn.execute("SELECT name FROM roles WHERE id = ?", (role_id,)).fetchone()
        cur = conn.execute("DELETE FROM roles WHERE id = ?", (role_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Роль не найдена")
        rname = row["name"] if row else f"role#{role_id}"
    invalidate_auth_cache()
    record_audit_event("role_delete", user_id=current_admin["id"], username=current_admin["username"], ip=_client_ip_for_rate_limit(request), target=f"role#{role_id} ({rname})")
    return {"ok": True}


# ---------- Admin: Users & Permissions ----------

@app.get("/api/admin/users")
def admin_list_users(_=Depends(require_admin)):
    with get_db() as conn:
        users = rows_to_list(
            conn.execute(
                """
                SELECT u.id, u.username, u.first_name, u.last_name, u.role, u.custom_role_id, r.name AS custom_role_name,
                       u.is_active, u.allow_hd, u.rename_mode, u.allow_archive, u.allow_archive_download, u.allow_audit_log, u.allow_server_stats,
                       u.archive_override, u.session_ttl_minutes, u.session_ttl_override, u.last_login_at, u.last_seen_at, u.created_at
                FROM users u
                LEFT JOIN roles r ON r.id = u.custom_role_id
                ORDER BY u.id
                """
            ).fetchall()
        )
        perms = conn.execute("SELECT user_id, camera_id, allow_archive, allow_download FROM user_camera_permissions").fetchall()
    perm_map: Dict[int, List[int]] = {}
    arch_map: Dict[int, List[int]] = {}
    dl_map: Dict[int, List[int]] = {}
    for p in perms:
        perm_map.setdefault(p["user_id"], []).append(p["camera_id"])
        if p["allow_archive"]:
            arch_map.setdefault(p["user_id"], []).append(p["camera_id"])
        if p["allow_download"]:
            dl_map.setdefault(p["user_id"], []).append(p["camera_id"])
    sess_counts = get_active_session_counts()
    for u in users:
        u["camera_ids"] = perm_map.get(u["id"], [])
        u["archive_camera_ids"] = arch_map.get(u["id"], [])
        u["download_camera_ids"] = dl_map.get(u["id"], [])
        u["is_online"] = is_user_online(u["id"], u.get("last_seen_at"))
        sc = sess_counts.get(int(u["id"]))
        u["active_sessions_count"] = sc["count"] if sc else 0
        u["last_session_ip"] = sc["last_ip"] if sc else ""
        u["last_session_device"] = sc["last_device"] if sc else ""
    return users


@app.post("/api/admin/users")
def admin_create_user(body: UserCreate, request: Request, current_admin=Depends(require_admin)):
    dl_set = set(body.download_camera_ids)
    arch_set = set(body.archive_camera_ids) | dl_set
    cam_set = set(body.camera_ids) | arch_set
    with get_db() as conn:
        existing = conn.execute(
            "SELECT id FROM users WHERE username = ?", (body.username.strip(),)
        ).fetchone()
        if existing:
            raise HTTPException(status_code=400, detail="Пользователь с таким логином уже существует")
        eff_rename = "global" if body.role == "admin" else body.rename_mode
        custom_rid = None if body.role == "admin" else body.custom_role_id
        eff_arch = 1 if (body.role == "admin" or body.allow_archive or len(arch_set) > 0) else 0
        eff_arch_dl = 1 if (body.role == "admin" or (eff_arch and (body.allow_archive_download or len(dl_set) > 0))) else 0
        eff_ov = None if body.role == "admin" else body.archive_override
        eff_ttl_ov = None if (body.role == "admin" or not custom_rid) else body.session_ttl_override
        cur = conn.execute(
            """
            INSERT INTO users (
                username, first_name, last_name, password_hash, role, custom_role_id,
                is_active, allow_hd, rename_mode, allow_archive, allow_archive_download,
                allow_audit_log, allow_server_stats, archive_override, session_ttl_minutes, session_ttl_override
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                body.username.strip(),
                body.first_name.strip(),
                body.last_name.strip(),
                hash_password(body.password),
                body.role,
                custom_rid,
                1 if body.is_active else 0,
                1 if (body.role == "admin" or body.allow_hd) else 0,
                eff_rename,
                eff_arch,
                eff_arch_dl,
                1 if (body.role == "admin" or body.allow_audit_log) else 0,
                1 if (body.role == "admin" or body.allow_server_stats) else 0,
                eff_ov,
                body.session_ttl_minutes,
                eff_ttl_ov,
            ),
        )
        uid = cur.lastrowid
        for cid in cam_set:
            conn.execute(
                "INSERT OR IGNORE INTO user_camera_permissions (user_id, camera_id, allow_archive, allow_download) VALUES (?, ?, ?, ?)",
                (uid, cid, 1 if cid in arch_set else 0, 1 if cid in dl_set else 0),
            )
    record_audit_event("user_create", user_id=current_admin["id"], username=current_admin["username"], ip=_client_ip_for_rate_limit(request), target=body.username.strip(), detail=f"role={body.role}")
    return {"id": uid, "username": body.username.strip(), "role": body.role}


@app.put("/api/admin/users/{user_id}")
def admin_update_user(user_id: int, body: UserUpdate, request: Request, current_admin=Depends(require_admin)):
    should_revoke = False
    with get_db() as conn:
        user = conn.execute("SELECT * FROM users WHERE id = ?", (user_id,)).fetchone()
        if not user:
            raise HTTPException(status_code=404, detail="Пользователь не найден")

        # Prevent admin from locking themselves out
        if user_id == current_admin["id"]:
            if body.is_active is False:
                raise HTTPException(status_code=400, detail="Нельзя отключить самого себя")
            if body.role is not None and body.role != "admin":
                raise HTTPException(status_code=400, detail="Нельзя снять права admin с самого себя")

        if body.first_name is not None:
            conn.execute("UPDATE users SET first_name = ? WHERE id = ?", (body.first_name.strip(), user_id))
        if body.last_name is not None:
            conn.execute("UPDATE users SET last_name = ? WHERE id = ?", (body.last_name.strip(), user_id))
        if body.password:
            conn.execute(
                "UPDATE users SET password_hash = ?, token_version = COALESCE(token_version, 1) + 1 WHERE id = ?",
                (hash_password(body.password), user_id),
            )
            should_revoke = True
        if body.role is not None:
            if body.role != user["role"]:
                should_revoke = True
                conn.execute(
                    "UPDATE users SET role = ?, token_version = COALESCE(token_version, 1) + 1 WHERE id = ?",
                    (body.role, user_id),
                )
            else:
                conn.execute("UPDATE users SET role = ? WHERE id = ?", (body.role, user_id))
            if body.role == "admin":
                conn.execute("UPDATE users SET custom_role_id = NULL, archive_override = NULL, session_ttl_override = NULL WHERE id = ?", (user_id,))
        if body.clear_custom_role:
            conn.execute("UPDATE users SET custom_role_id = NULL, session_ttl_override = NULL WHERE id = ?", (user_id,))
        elif body.custom_role_id is not None:
            conn.execute("UPDATE users SET custom_role_id = ? WHERE id = ?", (body.custom_role_id, user_id))
        if body.is_active is not None:
            conn.execute("UPDATE users SET is_active = ? WHERE id = ?", (1 if body.is_active else 0, user_id))
            if not body.is_active:
                should_revoke = True
                conn.execute("UPDATE users SET token_version = COALESCE(token_version, 1) + 1 WHERE id = ?", (user_id,))
        if body.allow_hd is not None:
            conn.execute("UPDATE users SET allow_hd = ? WHERE id = ?", (1 if body.allow_hd else 0, user_id))
        if body.rename_mode is not None:
            conn.execute("UPDATE users SET rename_mode = ? WHERE id = ?", (body.rename_mode, user_id))
        if body.allow_archive is not None:
            conn.execute("UPDATE users SET allow_archive = ? WHERE id = ?", (1 if body.allow_archive else 0, user_id))
        if body.allow_archive_download is not None:
            conn.execute("UPDATE users SET allow_archive_download = ? WHERE id = ?", (1 if body.allow_archive_download else 0, user_id))
        if body.allow_audit_log is not None:
            conn.execute("UPDATE users SET allow_audit_log = ? WHERE id = ?", (1 if body.allow_audit_log else 0, user_id))
        if body.allow_server_stats is not None:
            conn.execute("UPDATE users SET allow_server_stats = ? WHERE id = ?", (1 if body.allow_server_stats else 0, user_id))
        if body.clear_archive_override:
            conn.execute("UPDATE users SET archive_override = NULL WHERE id = ?", (user_id,))
        elif body.archive_override is not None:
            conn.execute("UPDATE users SET archive_override = ? WHERE id = ?", (body.archive_override, user_id))
        if body.session_ttl_minutes is not None:
            conn.execute(
                "UPDATE users SET session_ttl_minutes = ? WHERE id = ?",
                (body.session_ttl_minutes, user_id),
            )
        if body.clear_session_ttl_override:
            conn.execute("UPDATE users SET session_ttl_override = NULL WHERE id = ?", (user_id,))
        elif body.session_ttl_override is not None:
            conn.execute(
                "UPDATE users SET session_ttl_override = ? WHERE id = ?",
                (body.session_ttl_override, user_id),
            )
        if body.camera_ids is not None or body.archive_camera_ids is not None or body.download_camera_ids is not None:
            dl_set = set(body.download_camera_ids or [])
            arch_set = set(body.archive_camera_ids or []) | dl_set
            cam_set = set(body.camera_ids or []) | arch_set
            conn.execute("DELETE FROM user_camera_permissions WHERE user_id = ?", (user_id,))
            for cid in cam_set:
                conn.execute(
                    "INSERT OR IGNORE INTO user_camera_permissions (user_id, camera_id, allow_archive, allow_download) VALUES (?, ?, ?, ?)",
                    (user_id, cid, 1 if cid in arch_set else 0, 1 if cid in dl_set else 0),
                )
        target_uname = user["username"]
    if should_revoke:
        mark_user_offline(user_id)
        mark_user_sessions_revoked_in_db(user_id)
    invalidate_auth_cache()
    record_audit_event("user_update", user_id=current_admin["id"], username=current_admin["username"], ip=_client_ip_for_rate_limit(request), target=target_uname, detail="revoked_sessions" if should_revoke else "")
    return {"ok": True}


@app.post("/api/admin/users/{user_id}/revoke-sessions")
def admin_revoke_user_sessions(user_id: int, request: Request, current_admin=Depends(require_admin)):
    with get_db() as conn:
        user = conn.execute("SELECT id, username FROM users WHERE id = ?", (user_id,)).fetchone()
        if not user:
            raise HTTPException(status_code=404, detail="Пользователь не найден")
        uname = user["username"]
    revoke_user_sessions(user_id)
    record_audit_event(
        "sessions_revoked",
        user_id=current_admin["id"],
        username=current_admin["username"],
        ip=_client_ip_for_rate_limit(request),
        target=uname,
    )
    return {"ok": True}


@app.get("/api/security/users/{user_id}/sessions")
def security_list_user_sessions(user_id: int, request: Request, current_user=Depends(require_audit_access)):
    with get_db() as conn:
        user = conn.execute(
            "SELECT id, username, first_name, last_name, is_active FROM users WHERE id = ?",
            (user_id,),
        ).fetchone()
    if not user:
        raise HTTPException(status_code=404, detail="Пользователь не найден")
    cur_jti = extract_token_jti(request.cookies.get(SESSION_COOKIE_NAME)) if int(current_user["id"]) == int(user_id) else None
    full_name = " ".join(p for p in (user["first_name"], user["last_name"]) if p).strip()
    return {
        "user_id": int(user["id"]),
        "username": user["username"],
        "full_name": full_name,
        "is_active": bool(user["is_active"]),
        "can_revoke": current_user["role"] == "admin",
        "sessions": list_user_sessions(
            int(user_id),
            current_jti=cur_jti,
            stream_counts=_active_ws_counts_by_jti(),
        ),
    }


@app.post("/api/admin/users/{user_id}/sessions/{jti}/revoke")
def admin_revoke_single_user_session(
    user_id: int,
    jti: str,
    request: Request,
    response: Response,
    current_admin=Depends(require_admin),
):
    with get_db() as conn:
        user = conn.execute("SELECT id, username FROM users WHERE id = ?", (user_id,)).fetchone()
        if not user:
            raise HTTPException(status_code=404, detail="Пользователь не найден")
        uname = user["username"]
    cur_jti = extract_token_jti(request.cookies.get(SESSION_COOKIE_NAME)) if int(current_admin["id"]) == int(user_id) else None
    info = revoke_user_session_by_jti(int(user_id), jti)
    if not info:
        raise HTTPException(status_code=404, detail="Сессия не найдена или уже завершена")
    signed_out_current = bool(cur_jti and info["jti"] == cur_jti)
    if signed_out_current:
        response.delete_cookie(key=SESSION_COOKIE_NAME, path="/", secure=_is_https_request(request), samesite="lax")
    record_audit_event(
        "session_revoked",
        user_id=current_admin["id"],
        username=current_admin["username"],
        ip=_client_ip_for_rate_limit(request),
        target=uname,
        detail=f"{info['device_label']} ({info['ip']})",
    )
    return {"ok": True, "signed_out_current": signed_out_current}


@app.delete("/api/admin/users/{user_id}")
def admin_delete_user(user_id: int, request: Request, current_admin=Depends(require_admin)):
    if user_id == current_admin["id"]:
        raise HTTPException(status_code=400, detail="Нельзя удалить самого себя")
    with get_db() as conn:
        row = conn.execute("SELECT username FROM users WHERE id = ?", (user_id,)).fetchone()
        cur = conn.execute("DELETE FROM users WHERE id = ?", (user_id,))
        if cur.rowcount == 0:
            raise HTTPException(status_code=404, detail="Пользователь не найден")
        uname = row["username"] if row else f"user#{user_id}"
    mark_user_offline(user_id)
    mark_user_sessions_revoked_in_db(user_id)
    invalidate_auth_cache()
    record_audit_event("user_delete", user_id=current_admin["id"], username=current_admin["username"], ip=_client_ip_for_rate_limit(request), target=uname)
    return {"ok": True}


@app.get("/api/admin/audit-log")
def admin_get_audit_log(limit: int = Query(default=150, ge=1, le=500), _=Depends(require_audit_access)):
    with get_db() as conn:
        rows = conn.execute(
            """
            SELECT id, ts, user_id, username, ip, action, target, status, detail
            FROM security_audit_log
            ORDER BY id DESC
            LIMIT ?
            """,
            (limit,),
        ).fetchall()
    return rows_to_list(rows)


@app.get("/api/security/online-users")
def security_list_online_users(_=Depends(require_audit_access)):
    """Read-only user presence & last-login summary for admins and Security Auditors."""
    with get_db() as conn:
        rows = rows_to_list(
            conn.execute(
                """
                SELECT u.id, u.username, u.first_name, u.last_name, u.role, r.name AS custom_role_name,
                       u.is_active, u.last_login_at, u.last_seen_at
                FROM users u
                LEFT JOIN roles r ON r.id = u.custom_role_id
                ORDER BY u.id
                """
            ).fetchall()
        )
    sess_counts = get_active_session_counts()
    for u in rows:
        u["is_online"] = is_user_online(u["id"], u.get("last_seen_at"))
        sc = sess_counts.get(int(u["id"]))
        u["active_sessions_count"] = sc["count"] if sc else 0
        u["last_session_ip"] = sc["last_ip"] if sc else ""
        u["last_session_device"] = sc["last_device"] if sc else ""
    return rows


@app.get("/api/admin/security-status")
def admin_security_status(request: Request, _=Depends(require_audit_access)):
    is_https = _is_https_request(request)
    uid = os.getuid() if hasattr(os, "getuid") else -1
    now = time.time()
    cutoff = now - _LOGIN_WINDOW_SEC
    active_lockouts = sum(1 for v in _LOGIN_FAILURES_IP_USER.values() if len([t for t in v if t > cutoff]) >= _LOGIN_MAX_IP_USER)
    with get_db() as conn:
        fails_24h = conn.execute(
            "SELECT COUNT(*) FROM security_audit_log WHERE action IN ('login_fail', 'login_locked') AND ts >= datetime('now', '-1 day')"
        ).fetchone()[0]
        total_events = conn.execute("SELECT COUNT(*) FROM security_audit_log").fetchone()[0]
    return {
        "https_active": is_https,
        "https_enforced": _HTTPS_ENABLED and not _ALLOW_INSECURE_HTTP,
        "secure_cookies": is_https,
        "non_root_runtime": uid > 0,
        "runtime_uid": uid,
        "api_docs_disabled": not _ENABLE_API_DOCS,
        "csp_enabled": True,
        "csrf_origin_guard": True,
        "ws_origin_guard": True,
        "encrypted_backups_supported": True,
        "encrypted_backups_only": False,
        "fails_24h": int(fails_24h),
        "active_lockouts": int(active_lockouts),
        "audit_events_count": int(total_events),
    }


# ---------- Admin: Backup Export & Import ----------

BENC_PREFIX = "benc::"
BACKUP_CHECK_MAGIC = "cctv-backup-ok"


def _derive_backup_fernet(passphrase: str, salt_hex: str) -> Fernet:
    dk = hashlib.pbkdf2_hmac("sha256", passphrase.encode("utf-8"), bytes.fromhex(salt_hex), 120_000)
    return Fernet(base64.urlsafe_b64encode(dk))


def _backup_encrypt(f: Fernet, plain: str) -> str:
    if not plain:
        return ""
    return BENC_PREFIX + f.encrypt(plain.encode("utf-8")).decode("ascii")


def _backup_decrypt(f: Optional[Fernet], value: str) -> str:
    if not value:
        return ""
    if value.startswith(BENC_PREFIX) and f is not None:
        try:
            return f.decrypt(value[len(BENC_PREFIX):].encode("ascii")).decode("utf-8")
        except InvalidToken:
            return ""
    # Backwards-compatibility with old enc:: backups
    return decrypt_secret(value)


class BackupExportRequest(BaseModel):
    password: str = Field(default="", max_length=128)


def _build_export_response(passphrase: str = "") -> JSONResponse:
    use_pass = bool(passphrase)
    if use_pass:
        backup_salt = os.urandom(16).hex()
        bf = _derive_backup_fernet(passphrase, backup_salt)
        backup_key = None
        backup_check = _backup_encrypt(bf, BACKUP_CHECK_MAGIC)
    else:
        backup_salt = None
        backup_key = Fernet.generate_key().decode("ascii")
        bf = Fernet(backup_key.encode("ascii"))
        backup_check = None

    with get_db() as conn:
        recorders = []
        for r in conn.execute("SELECT * FROM recorders ORDER BY id").fetchall():
            d = dict(r)
            d["password"] = _backup_encrypt(bf, decrypt_secret(d.get("password")))
            recorders.append(d)

        cameras = []
        for c in conn.execute("SELECT * FROM cameras ORDER BY id").fetchall():
            d = dict(c)
            d["rtsp_url"] = _backup_encrypt(bf, decrypt_secret(d.get("rtsp_url")))
            d["rtsp_sub_url"] = _backup_encrypt(bf, decrypt_secret(d.get("rtsp_sub_url")))
            cameras.append(d)

        roles = rows_to_list(conn.execute("SELECT * FROM roles ORDER BY id").fetchall())
        role_permissions = rows_to_list(conn.execute("SELECT role_id, camera_id, allow_archive, allow_download FROM role_camera_permissions").fetchall())
        users = rows_to_list(conn.execute("SELECT * FROM users ORDER BY id").fetchall())
        permissions = rows_to_list(conn.execute("SELECT user_id, camera_id, allow_archive, allow_download FROM user_camera_permissions").fetchall())
        aliases = rows_to_list(conn.execute("SELECT user_id, camera_id, alias FROM user_camera_aliases").fetchall())
        user_layouts = rows_to_list(
            conn.execute("SELECT user_id, grid_size, slots_json, views_json FROM user_layouts").fetchall()
        )

    payload = {
        "version": 4,
        "exported_at": datetime.now(timezone.utc).isoformat(),
        "encrypted_with_passphrase": use_pass,
        "backup_key": backup_key,
        "backup_salt": backup_salt,
        "backup_check": backup_check,
        "recorders": recorders,
        "cameras": cameras,
        "roles": roles,
        "role_permissions": role_permissions,
        "users": users,
        "permissions": permissions,
        "aliases": aliases,
        "user_layouts": user_layouts,
    }
    date_str = datetime.now().strftime("%Y-%m-%d")
    suffix = "-protected" if use_pass else ""
    return JSONResponse(
        content=payload,
        headers={"Content-Disposition": f'attachment; filename="cctv-backup-{date_str}{suffix}.json"'},
    )


@app.post("/api/admin/export")
def admin_export_settings_post(body: BackupExportRequest, request: Request, current_admin=Depends(require_admin)):
    pwd = (body.password or "").strip()
    if pwd and len(pwd) < 6:
        raise HTTPException(
            status_code=400,
            detail="Пароль должен содержать минимум 6 символов",
        )
    record_audit_event(
        "backup_export",
        user_id=current_admin["id"],
        username=current_admin["username"],
        ip=_client_ip_for_rate_limit(request),
        detail="protected" if pwd else "unprotected",
    )
    return _build_export_response(pwd)


@app.post("/api/admin/import")
async def admin_import_settings(body: BackupImportPayload, request: Request, response: Response, current_admin=Depends(require_admin)):
    client_ip = _client_ip_for_rate_limit(request)
    _check_login_rate_limit(client_ip, "backup_import")
    try:
        res = await _perform_backup_import(body)
    except HTTPException as exc:
        if exc.status_code == 400 and "пароль" in str(exc.detail).lower():
            _record_login_failure(client_ip, "backup_import")
            record_audit_event("backup_import", user_id=current_admin["id"], username=current_admin["username"], ip=client_ip, status="fail", detail="Invalid backup password")
        raise
    _clear_login_failures(client_ip, "backup_import")
    # Re-issue session cookie if the same admin username still exists after autoincrement user re-creation
    with get_db() as conn:
        restored_admin = conn.execute(
            "SELECT id, password_hash, COALESCE(token_version, 1) AS token_version FROM users WHERE username = ? AND role = 'admin' AND is_active = 1",
            (current_admin["username"],),
        ).fetchone()
    if restored_admin:
        ttl_sec = resolve_user_ttl_seconds(int(restored_admin["id"]))
        new_tok = create_session_token(
            int(restored_admin["id"]),
            ttl_seconds=ttl_sec,
            password_hash=restored_admin["password_hash"],
            token_version=int(restored_admin["token_version"]),
        )
        register_user_session(new_tok, int(restored_admin["id"]), ip=client_ip, user_agent=request.headers.get("user-agent", ""))
        response.set_cookie(
            key=SESSION_COOKIE_NAME,
            value=new_tok,
            httponly=True,
            secure=_is_https_request(request),
            samesite="lax",
            max_age=ttl_sec,
            path="/",
        )
    record_audit_event(
        "backup_import",
        user_id=int(restored_admin["id"]) if restored_admin else current_admin["id"],
        username=current_admin["username"],
        ip=client_ip,
        detail=f"recorders={res.get('recorders')} cameras={res.get('cameras')} users={res.get('users')}",
    )
    return res


_VALID_PWD_HASH_RE = re.compile(r"^[0-9a-f]{16,128}\$[0-9a-f]{32,128}$")


async def _perform_backup_import(body: BackupImportPayload):
    if (
        len(body.recorders) > 200
        or len(body.cameras) > 2000
        or len(body.roles) > 200
        or len(body.users) > 500
        or len(body.permissions) > 20000
        or len(body.role_permissions) > 20000
        or len(body.aliases) > 20000
        or len(body.user_layouts) > 500
    ):
        raise HTTPException(status_code=400, detail="Слишком большой файл бэкапа (превышены лимиты записей)")

    active_admins = [u for u in body.users if u.get("role") == "admin" and u.get("is_active", 1)]
    if not active_admins:
        raise HTTPException(
            status_code=400,
            detail="В файле настроек должен быть хотя бы один активный администратор",
        )

    bf: Optional[Fernet] = None
    if body.encrypted_with_passphrase:
        if not body.backup_password or not body.backup_salt:
            raise HTTPException(status_code=400, detail="Этот бэкап защищён паролем — введите пароль")
        try:
            bf = _derive_backup_fernet(body.backup_password, body.backup_salt)
            if body.backup_check and _backup_decrypt(bf, body.backup_check) != BACKUP_CHECK_MAGIC:
                raise HTTPException(status_code=400, detail="Неверный пароль от файла бэкапа")
        except HTTPException:
            raise
        except Exception:
            raise HTTPException(status_code=400, detail="Неверный пароль от файла бэкапа")
    elif body.backup_key:
        try:
            bf = Fernet(body.backup_key.encode("ascii"))
        except Exception:
            bf = None

    with get_db() as conn:
        conn.execute("DELETE FROM user_sessions")
        conn.execute("DELETE FROM user_layouts")
        conn.execute("DELETE FROM user_camera_aliases")
        conn.execute("DELETE FROM user_camera_permissions")
        conn.execute("DELETE FROM role_camera_permissions")
        conn.execute("DELETE FROM users")
        conn.execute("DELETE FROM roles")
        conn.execute("DELETE FROM cameras")
        conn.execute("DELETE FROM recorders")

        rec_id_map: Dict[int, int] = {}
        for r in body.recorders:
            plain_pwd = _backup_decrypt(bf, r.get("password", ""))
            safe_host = _validate_recorder_host(r.get("host", ""))
            rec_port = int(r.get("rtsp_port", 554))
            if rec_port < 1 or rec_port > 65535:
                raise HTTPException(status_code=400, detail="Некорректный порт регистратора в бэкапе")
            v_preset = str(r.get("vendor_preset", "xm") or "xm")
            if v_preset not in VENDOR_PRESETS:
                v_preset = "xm"
            safe_main_tpl = _validate_recorder_template(
                str(r.get("custom_main_tpl", "") or ""), allow_empty=(v_preset != "custom")
            )
            safe_sub_tpl = _validate_recorder_template(str(r.get("custom_sub_tpl", "") or ""), allow_empty=True)
            cur = conn.execute(
                """
                INSERT INTO recorders (
                    name, host, rtsp_port, username, password, vendor_preset,
                    custom_main_tpl, custom_sub_tpl, archive_support, archive_driver, archive_note, show_clock
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    str(r.get("name", "Регистратор"))[:128],
                    safe_host,
                    rec_port,
                    str(r.get("username", "admin"))[:128],
                    encrypt_secret(plain_pwd),
                    v_preset,
                    safe_main_tpl,
                    safe_sub_tpl,
                    str(r.get("archive_support", "unknown"))[:32],
                    str(r.get("archive_driver", ""))[:32],
                    str(r.get("archive_note", ""))[:256],
                    1 if r.get("show_clock", 0) else 0,
                ),
            )
            if r.get("id") is not None:
                rec_id_map[int(r["id"])] = cur.lastrowid

        cam_id_map: Dict[int, int] = {}
        for c in body.cameras:
            old_rec_id = c.get("recorder_id")
            new_rec_id = rec_id_map.get(int(old_rec_id)) if old_rec_id is not None else None
            plain_main = _validate_camera_stream_url(_backup_decrypt(bf, c.get("rtsp_url", "")), allow_empty=False)
            plain_sub = _validate_camera_stream_url(_backup_decrypt(bf, c.get("rtsp_sub_url", "")), allow_empty=True)
            cur = conn.execute(
                """
                INSERT INTO cameras (recorder_id, group_name, name, channel, rtsp_url, rtsp_sub_url, enabled, show_clock, sort_order)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    new_rec_id,
                    str(c.get("group_name") or "").strip()[:128],
                    str(c.get("name", "Камера"))[:128],
                    max(1, min(128, int(c.get("channel", 1)))),
                    encrypt_secret(plain_main),
                    encrypt_secret(plain_sub),
                    1 if c.get("enabled", 1) else 0,
                    1 if c.get("show_clock", 0) else 0,
                    int(c.get("sort_order", 0)),
                ),
            )
            if c.get("id") is not None:
                cam_id_map[int(c["id"])] = cur.lastrowid

        role_id_map: Dict[int, int] = {}
        old_role_allow_dl: Dict[int, bool] = {}
        for rl in body.roles:
            r_mode = str(rl.get("rename_mode", "none") or "none")
            if r_mode not in ("none", "personal", "global"):
                r_mode = "none"
            cur = conn.execute(
                """
                INSERT INTO roles (
                    name, description, allow_hd, rename_mode, allow_reorder, allow_fullscreen,
                    allow_archive, allow_archive_download, allow_audit_log, allow_server_stats, session_ttl_minutes
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    str(rl["name"])[:64],
                    str(rl.get("description", ""))[:256],
                    1 if rl.get("allow_hd", 1) else 0,
                    r_mode,
                    1 if rl.get("allow_reorder", 1) else 0,
                    1 if rl.get("allow_fullscreen", 1) else 0,
                    1 if rl.get("allow_archive", 0) else 0,
                    1 if rl.get("allow_archive_download", 0) else 0,
                    1 if rl.get("allow_audit_log", 0) else 0,
                    1 if rl.get("allow_server_stats", 0) else 0,
                    max(0, min(525600, int(rl.get("session_ttl_minutes", 10080)))),
                ),
            )
            if rl.get("id") is not None:
                role_id_map[int(rl["id"])] = cur.lastrowid
                old_role_allow_dl[int(rl["id"])] = bool(rl.get("allow_archive_download", 0))

        for rp in body.role_permissions:
            old_rid = int(rp["role_id"]) if rp.get("role_id") is not None else None
            nr = role_id_map.get(old_rid) if old_rid is not None else None
            nc = cam_id_map.get(int(rp["camera_id"])) if rp.get("camera_id") is not None else None
            if nr and nc:
                arch_v = 1 if rp.get("allow_archive", 0) else 0
                if "allow_download" in rp:
                    dl_v = 1 if rp.get("allow_download", 0) else 0
                else:
                    dl_v = 1 if (arch_v and old_role_allow_dl.get(old_rid, False)) else 0
                conn.execute(
                    "INSERT OR IGNORE INTO role_camera_permissions (role_id, camera_id, allow_archive, allow_download) VALUES (?, ?, ?, ?)",
                    (nr, nc, 1 if (arch_v or dl_v) else 0, dl_v),
                )

        user_id_map: Dict[int, int] = {}
        old_user_allow_dl: Dict[int, bool] = {}
        for u in body.users:
            old_rid = u.get("custom_role_id")
            new_rid = role_id_map.get(int(old_rid)) if old_rid is not None else None
            u_role = str(u.get("role", "user") or "user")
            if u_role not in ("admin", "user"):
                raise HTTPException(status_code=400, detail="Некорректная роль пользователя в бэкапе")
            u_ren = str(u.get("rename_mode", "none") or "none")
            if u_ren not in ("none", "personal", "global"):
                u_ren = "none"
            pwd_h = str(u.get("password_hash") or "")
            if not _VALID_PWD_HASH_RE.match(pwd_h):
                raise HTTPException(status_code=400, detail="Некорректный формат хэша пароля в бэкапе")
            raw_arch_ov = u.get("archive_override")
            safe_arch_ov = max(0, min(2, int(raw_arch_ov))) if raw_arch_ov is not None else None
            raw_ttl_ov = u.get("session_ttl_override")
            safe_ttl_ov = max(0, min(525600, int(raw_ttl_ov))) if raw_ttl_ov is not None else None
            cur = conn.execute(
                """
                INSERT INTO users (
                    username, first_name, last_name, password_hash, role, custom_role_id,
                    is_active, allow_hd, rename_mode, allow_archive, allow_archive_download,
                    allow_audit_log, allow_server_stats, archive_override, session_ttl_minutes, session_ttl_override, last_login_at, last_seen_at
                )
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    str(u["username"])[:64],
                    str(u.get("first_name", ""))[:64],
                    str(u.get("last_name", ""))[:64],
                    pwd_h,
                    u_role,
                    new_rid,
                    1 if u.get("is_active", 1) else 0,
                    1 if u.get("allow_hd", 1) else 0,
                    u_ren,
                    1 if u.get("allow_archive", 0) else 0,
                    1 if u.get("allow_archive_download", 0) else 0,
                    1 if u.get("allow_audit_log", 0) else 0,
                    1 if u.get("allow_server_stats", 0) else 0,
                    safe_arch_ov,
                    max(0, min(525600, int(u.get("session_ttl_minutes", 10080)))),
                    safe_ttl_ov,
                    u.get("last_login_at"),
                    u.get("last_seen_at"),
                ),
            )
            if u.get("id") is not None:
                user_id_map[int(u["id"])] = cur.lastrowid
                old_user_allow_dl[int(u["id"])] = bool(u.get("allow_archive_download", 0))

        for p in body.permissions:
            old_uid = int(p["user_id"]) if p.get("user_id") is not None else None
            nu = user_id_map.get(old_uid) if old_uid is not None else None
            nc = cam_id_map.get(int(p["camera_id"])) if p.get("camera_id") is not None else None
            if nu and nc:
                arch_v = 1 if p.get("allow_archive", 0) else 0
                if "allow_download" in p:
                    dl_v = 1 if p.get("allow_download", 0) else 0
                else:
                    dl_v = 1 if (arch_v and old_user_allow_dl.get(old_uid, False)) else 0
                conn.execute(
                    "INSERT OR IGNORE INTO user_camera_permissions (user_id, camera_id, allow_archive, allow_download) VALUES (?, ?, ?, ?)",
                    (nu, nc, 1 if (arch_v or dl_v) else 0, dl_v),
                )

        for a in body.aliases:
            nu = user_id_map.get(int(a["user_id"])) if a.get("user_id") is not None else None
            nc = cam_id_map.get(int(a["camera_id"])) if a.get("camera_id") is not None else None
            if nu and nc and a.get("alias"):
                conn.execute(
                    "INSERT OR REPLACE INTO user_camera_aliases (user_id, camera_id, alias) VALUES (?, ?, ?)",
                    (nu, nc, str(a["alias"])),
                )

        def _remap_slots(slots_list):
            if not isinstance(slots_list, list):
                return []
            out = []
            for s in slots_list:
                if isinstance(s, dict) and s.get("cameraId") is not None:
                    new_cid = cam_id_map.get(int(s["cameraId"]))
                    if new_cid:
                        out.append({"cameraId": new_cid, "quality": s.get("quality", "sub")})
                    else:
                        out.append(None)
                else:
                    out.append(None)
            return out

        for ul in body.user_layouts:
            nu = user_id_map.get(int(ul["user_id"])) if ul.get("user_id") is not None else None
            if not nu:
                continue
            try:
                raw_slots = json.loads(ul.get("slots_json") or "[]")
            except Exception:
                raw_slots = []
            try:
                raw_views = json.loads(ul.get("views_json") or "{}")
            except Exception:
                raw_views = {}
            remapped_views = {}
            if isinstance(raw_views, dict):
                for vname, vobj in raw_views.items():
                    if isinstance(vobj, dict):
                        remapped_views[vname] = {
                            "gridSize": int(vobj.get("gridSize", 2)),
                            "page": int(vobj.get("page", 0)),
                            "slots": _remap_slots(vobj.get("slots", [])),
                        }
            conn.execute(
                """
                INSERT OR REPLACE INTO user_layouts (user_id, grid_size, slots_json, views_json, updated_at)
                VALUES (?, ?, ?, ?, datetime('now'))
                """,
                (
                    nu,
                    int(ul.get("grid_size", 2)),
                    json.dumps(_remap_slots(raw_slots), ensure_ascii=False, separators=(",", ":")),
                    json.dumps(remapped_views, ensure_ascii=False, separators=(",", ":")),
                ),
            )

    invalidate_auth_cache()
    stream_hub_manager.close_all_hubs()
    await sync_all_streams()
    return {
        "ok": True,
        "recorders": len(rec_id_map),
        "cameras": len(cam_id_map),
        "roles": len(role_id_map),
        "users": len(user_id_map),
    }
