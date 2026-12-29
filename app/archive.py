import asyncio
import base64
import calendar
import hashlib
import json
import logging
import os
import re
import shutil
import struct
import tempfile
import time
import uuid
import zipfile
from datetime import date, datetime, timedelta, timezone
from typing import Any, AsyncGenerator, Dict, List, Optional, Tuple
from urllib.parse import quote

import httpx
import websockets
from fastapi import HTTPException, Request
from fastapi.responses import StreamingResponse

from db import mask_rtsp_url

logger = logging.getLogger("cctv.archive")

# Track active playback cancel events per (host, user_id) so rapid timeline scrubbing
# immediately tears down the previous NVR WebSocket & ffmpeg process before opening a new one.
_ACTIVE_STREAM_CANCELS: Dict[Tuple[str, int], asyncio.Event] = {}

# Shared HTTP client pool for NVR archive API calls (avoids per-request connection pool churn)
_HTTP_CLIENT: Optional[httpx.AsyncClient] = None


def _get_http_client() -> httpx.AsyncClient:
    global _HTTP_CLIENT
    if _HTTP_CLIENT is None or _HTTP_CLIENT.is_closed:
        _HTTP_CLIENT = httpx.AsyncClient(
            limits=httpx.Limits(max_connections=40, max_keepalive_connections=15, keepalive_expiry=30.0),
            timeout=httpx.Timeout(connect=5.0, read=15.0, write=5.0, pool=5.0),
        )
    return _HTTP_CLIENT


async def close_archive_http_client() -> None:
    global _HTTP_CLIENT
    if _HTTP_CLIENT is not None and not _HTTP_CLIENT.is_closed:
        await _HTTP_CLIENT.aclose()
    _HTTP_CLIENT = None


# Bound concurrent archive ffmpeg processes to protect server / Raspberry Pi CPU and RAM
_FFMPEG_MAX_CONCURRENT = max(1, int(os.environ.get("MAX_ARCHIVE_FFMPEG", "6")))
_FFMPEG_SEM: Optional[asyncio.Semaphore] = None


def _get_ffmpeg_sem() -> asyncio.Semaphore:
    global _FFMPEG_SEM
    if _FFMPEG_SEM is None:
        _FFMPEG_SEM = asyncio.Semaphore(_FFMPEG_MAX_CONCURRENT)
    return _FFMPEG_SEM

# Suppress httpx INFO logging so URLs with credentials never leak into logs
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)


# ---------- Tantos / Qualvision TCP :34567 Protocol ----------

# Short-lived in-memory cache of Tantos day record lists so seeking/scrubbing
# on the timeline doesn't re-query 0x3d every time (saves ~150-300ms per seek).
_QV_RECORDS_CACHE: Dict[Tuple[str, int, str], Tuple[float, List[Dict[str, Any]]]] = {}
_QV_RECORDS_CACHE_TTL = 30.0


def _qv_pack_time(dt: datetime) -> int:
    return (
        ((dt.year - 2000) << 26)
        | (dt.month << 22)
        | (dt.day << 17)
        | (dt.hour << 12)
        | (dt.minute << 6)
        | dt.second
    )


def _qv_make_hdr(b0: int, b1: int = 0, b2: int = 0, b3: int = 0, plen: int = 0, extra: bytes = b"") -> bytes:
    h = bytearray(32)
    h[0], h[1], h[2], h[3] = b0, b1, b2, b3
    struct.pack_into("<I", h, 4, plen)
    if extra:
        h[8 : 8 + min(24, len(extra))] = extra[:24]
    return bytes(h)


async def _qv_recv_pkt(reader: asyncio.StreamReader, timeout: float = 6.0) -> Tuple[bytes, bytes]:
    hdr = await asyncio.wait_for(reader.readexactly(32), timeout=timeout)
    plen = struct.unpack_from("<I", hdr, 4)[0]
    if plen > 16 * 1024 * 1024:
        raise RuntimeError(f"QV packet too large: {plen}")
    body = await asyncio.wait_for(reader.readexactly(plen), timeout=timeout) if plen > 0 else b""
    return hdr, body


async def _qv_login(
    host: str,
    username: str,
    password: str,
    port: int = 34567,
    timeout: float = 4.0,
) -> Tuple[asyncio.StreamReader, asyncio.StreamWriter, int]:
    reader, writer = await asyncio.wait_for(asyncio.open_connection(host, port), timeout=timeout)
    try:
        cred = f"{username}&&{password}".encode("utf-8")
        login_extra = b"\xffC0006" + b"\x00" * 10 + b"\x04\x01\x00\x00\x00\x00\xa1\xaa"
        writer.write(_qv_make_hdr(0x0A, 0x00, 0x01, 0x50, len(cred), login_extra) + cred)
        writer.write(_qv_make_hdr(0xA0, 0x00, 0x01, 0x50, len(cred), login_extra) + cred)
        await asyncio.wait_for(writer.drain(), timeout=timeout)
        hdr, _ = await _qv_recv_pkt(reader, timeout=timeout)
        if hdr[0] != 0xB0:
            raise RuntimeError(f"QV unexpected login reply 0x{hdr[0]:02x}")
        if hdr[8] != 0:
            raise PermissionError("Tantos / Qualvision отклонил логин/пароль")
        session_id = struct.unpack_from("<I", hdr, 16)[0]
        return reader, writer, session_id
    except Exception:
        try:
            writer.close()
        except Exception:
            pass
        raise


async def _qv_query_days(
    host: str,
    username: str,
    password: str,
    channel: int,
    year: int,
    month: int,
) -> List[int]:
    last_day = calendar.monthrange(year, month)[1]
    ch0 = max(0, int(channel) - 1)
    ch_mask = (1 << ch0) if ch0 < 32 else 0xFF
    reader, writer, _ = await _qv_login(host, username, password, timeout=4.0)
    try:
        req = bytearray(68)
        struct.pack_into("<II", req, 0, 0x3E, 60)
        struct.pack_into("<III", req, 12, year, month, 1)
        struct.pack_into("<II", req, 44, 23, ch_mask)
        writer.write(_qv_make_hdr(0, 0, 0, 0, len(req)) + bytes(req))
        await asyncio.wait_for(writer.drain(), timeout=4.0)
        _, rb = await _qv_recv_pkt(reader, timeout=5.0)
        if len(rb) < 12:
            return []
        mask = struct.unpack_from("<I", rb, 8)[0]
        return [d for d in range(1, last_day + 1) if (mask >> (d - 1)) & 1]
    finally:
        try:
            writer.close()
        except Exception:
            pass


def _qv_parse_rec_filename(fn: str) -> Optional[Dict[str, Any]]:
    # Format: 00_2026-12-15-09-00-05_2026-12-15-09-03-17_00_01_21889025_334_00_01_134531
    parts = fn.strip().split("_")
    if len(parts) < 7:
        return None
    try:
        st = datetime.strptime(parts[1], "%Y-%m-%d-%H-%M-%S")
        en = datetime.strptime(parts[2], "%Y-%m-%d-%H-%M-%S")
        rec_id = int(parts[5])
        file_idx = int(parts[6])
        return {"start": st, "end": en, "rec_id": rec_id, "file_idx": file_idx}
    except Exception:
        return None


async def _qv_query_records(
    host: str,
    username: str,
    password: str,
    channel: int,
    start_dt: datetime,
    end_dt: datetime,
    max_pages: int = 25,
) -> List[Dict[str, Any]]:
    ch0 = max(0, int(channel) - 1)
    reader, writer, _ = await _qv_login(host, username, password, timeout=4.0)
    results: List[Dict[str, Any]] = []
    seen_ids = set()
    cur = start_dt
    try:
        for _ in range(max_pages):
            if cur >= end_dt:
                break
            req = bytearray(172)
            struct.pack_into("<II", req, 0, 0x3D, 164)
            req[8] = 0x00
            req[9] = 0x17  # all record types
            req[10] = ch0 & 0xFF  # 0-based channel index
            struct.pack_into(
                "<IIIIIII", req, 12,
                cur.year, cur.month, cur.day, 0, cur.hour, cur.minute, cur.second,
            )
            struct.pack_into(
                "<IIIIIII", req, 44,
                end_dt.year, end_dt.month, end_dt.day, 0, end_dt.hour, end_dt.minute, end_dt.second,
            )
            writer.write(_qv_make_hdr(0, 0, 0, 0, len(req)) + bytes(req))
            await asyncio.wait_for(writer.drain(), timeout=4.0)
            _, rb = await _qv_recv_pkt(reader, timeout=6.0)
            if len(rb) < 8:
                break
            sublen = struct.unpack_from("<I", rb, 4)[0]
            nrecs = sublen // 164
            if nrecs <= 0:
                break
            last_end = cur
            for i in range(nrecs):
                off = 8 + i * 164
                if off + 164 > len(rb):
                    break
                rec_bytes = rb[off : off + 164]
                fn = rec_bytes[68:].split(b"\x00", 1)[0].decode("ascii", "ignore")
                parsed = _qv_parse_rec_filename(fn)
                if not parsed:
                    continue
                if parsed["rec_id"] not in seen_ids:
                    seen_ids.add(parsed["rec_id"])
                    results.append(parsed)
                if parsed["end"] > last_end:
                    last_end = parsed["end"]
            if nrecs < 80:
                break
            cur = last_end if last_end > cur else (cur + timedelta(seconds=1))
    finally:
        try:
            writer.close()
        except Exception:
            pass
    results.sort(key=lambda r: r["start"])
    return results


# ---------- AltCam / Longse Session Cache & Auth ----------

_ALTCAM_SESSIONS: Dict[Tuple[str, str], Tuple[str, float]] = {}
_ALTCAM_SESSION_TTL = 120.0  # seconds


def _sha256_hex(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def _altcam_compute_password(
    username: str,
    salt: str,
    b64_dt: str,
    password: str,
    challenge: str,
    enable_iter: bool,
    iterations: int,
) -> str:
    g = _sha256_hex((username + salt + b64_dt + password).encode("latin1"))
    f = _sha256_hex(bytes.fromhex(g) + challenge.encode("latin1"))
    if enable_iter and iterations > 0:
        for _ in range(int(iterations)):
            f = _sha256_hex(bytes.fromhex(f))
    return f


async def _altcam_login(host: str, username: str, password: str, force_new: bool = False) -> Tuple[str, str]:
    """Return (cookie_header, session_id) for AltCam / Longse HTTP & WS API."""
    cache_key = (host, username)
    now_ts = time.time()
    if not force_new and cache_key in _ALTCAM_SESSIONS:
        cookie, exp = _ALTCAM_SESSIONS[cache_key]
        if exp > now_ts:
            sid = cookie.split("=", 1)[1] if "=" in cookie else cookie
            return cookie, sid

    client = _get_http_client()
    r1 = await client.post(
        f"http://{host}/api/session/login-capabilities",
        json={"action": "get", "data": {"username": username}},
        timeout=5.0,
    )
    if r1.status_code != 200:
        raise RuntimeError(f"AltCam login-capabilities HTTP {r1.status_code}")
    j1 = r1.json()
    if j1.get("code") != 0:
        raise RuntimeError(f"AltCam login-capabilities code={j1.get('code')}")
    d1 = j1.get("data") or {}
    param = d1.get("param") or {}
    enc_types = d1.get("encryptionType") or ["sha256-1"]
    now_str = datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
    b64_dt = base64.b64encode(now_str.encode("ascii")).decode("ascii")
    hashed = _altcam_compute_password(
        username,
        str(param.get("salt", "")),
        b64_dt,
        password,
        str(param.get("challenge", "")),
        bool(param.get("enableIteration", False)),
        int(param.get("iterations", 0)),
    )
    r2 = await client.post(
        f"http://{host}/api/session/login",
        json={
            "action": "set",
            "data": {
                "username": username,
                "loginEncryptionType": enc_types[0],
                "password": hashed,
                "sessionID": d1.get("sessionID", ""),
                "datetime": now_str,
            },
        },
        timeout=5.0,
    )
    j2 = r2.json()
    if j2.get("code") != 0:
        raise PermissionError("AltCam отклонил логин/пароль")
    cookie = str((j2.get("data") or {}).get("cookie", ""))
    if not cookie:
        raise RuntimeError("AltCam не вернул sessionID")
    _ALTCAM_SESSIONS[cache_key] = (cookie, now_ts + _ALTCAM_SESSION_TTL)
    sid = cookie.split("=", 1)[1] if "=" in cookie else cookie
    return cookie, sid


async def _altcam_post(host: str, username: str, password: str, path: str, payload: dict) -> dict:
    cookie, _ = await _altcam_login(host, username, password, force_new=False)
    client = _get_http_client()
    r = await client.post(f"http://{host}{path}", headers={"Cookie": cookie}, json=payload, timeout=6.0)
    j = r.json()
    # Retry once with fresh session if expired
    if j.get("code") != 0:
        cookie, _ = await _altcam_login(host, username, password, force_new=True)
        r = await client.post(f"http://{host}{path}", headers={"Cookie": cookie}, json=payload, timeout=6.0)
        j = r.json()
    return j


# ---------- Auto-Probe Recorder Archive Capability ----------

async def probe_recorder_archive(
    host: str,
    rtsp_port: int,
    username: str,
    password: str,
    vendor_preset: str,
) -> Dict[str, str]:
    """
    Probe a recorder to automatically determine whether direct archive playback is supported.
    Returns dict with keys: archive_support ('full'|'partial'|'none'), archive_driver, archive_note.
    """
    host = (host or "").strip()
    if not host:
        return {
            "archive_support": "none",
            "archive_driver": "",
            "archive_note": "Не указан адрес регистратора",
        }

    # 1. DevLine («Линия») — HTTP JSON-RPC on port 9786
    if vendor_preset == "devline" or rtsp_port == 9784:
        try:
            async with httpx.AsyncClient(timeout=3.5) as c:
                rv = await c.post(
                    f"http://{host}:9786/rpc",
                    json={"method": "get_version"},
                    auth=(username, password),
                )
                if rv.status_code == 200 and "result" in rv.text:
                    today = date.today()
                    tomorrow = today + timedelta(days=1)
                    rc = await c.post(
                        f"http://{host}:9786/rpc",
                        json={
                            "method": "archive.get_channels_list",
                            "version": 12,
                            "params": {
                                "start_time": [today.year, today.month, today.day, 0, 0, 0],
                                "end_time": [tomorrow.year, tomorrow.month, tomorrow.day, 0, 0, 0],
                            },
                        },
                        auth=(username, password),
                    )
                    if rc.status_code == 200 and "result" in rc.text:
                        return {
                            "archive_support": "full",
                            "archive_driver": "devline",
                            "archive_note": "Линия HTTP RPC + MP4 (календарь, таймлайн, просмотр, экспорт)",
                        }
                    return {
                        "archive_support": "partial",
                        "archive_driver": "devline",
                        "archive_note": "Линия RPC найден, но нет прав на чтение архива у указанного логина",
                    }
                if rv.status_code == 401:
                    return {
                        "archive_support": "partial",
                        "archive_driver": "devline",
                        "archive_note": "Линия HTTP API найден (порт 9786), проверьте логин/пароль",
                    }
        except Exception:
            pass

    # 2. AltCam / Longse HTTP JSON + WebSocket /playback
    if vendor_preset in ("altcam", "altcam_sub1", "tvt", "xm", "xm_auth", "novicam", "generic_h264", "custom"):
        try:
            async with httpx.AsyncClient(timeout=3.5) as c:
                rcap = await c.post(
                    f"http://{host}/api/session/login-capabilities",
                    json={"action": "get", "data": {"username": username or "admin"}},
                )
                if rcap.status_code == 200:
                    jcap = rcap.json()
                    if jcap.get("code") == 0 and (jcap.get("data") or {}).get("encryptionType"):
                        try:
                            cookie, _ = await _altcam_login(host, username, password, force_new=True)
                            today = date.today()
                            s_m = int(datetime(today.year, today.month, 1, 0, 0, 0, tzinfo=timezone.utc).timestamp())
                            last_day = calendar.monthrange(today.year, today.month)[1]
                            e_m = int(datetime(today.year, today.month, last_day, 23, 59, 59, tzinfo=timezone.utc).timestamp())
                            rd = await c.post(
                                f"http://{host}/api/record/query-days",
                                headers={"Cookie": cookie},
                                json={
                                    "action": "get",
                                    "data": {
                                        "channel": 0,
                                        "streamNo": 0,
                                        "fileType": 5,
                                        "startTime": str(s_m),
                                        "endTime": str(e_m),
                                    },
                                },
                            )
                            if rd.status_code == 200 and rd.json().get("code") == 0:
                                return {
                                    "archive_support": "full",
                                    "archive_driver": "altcam_longse",
                                    "archive_note": "AltCam / Longse API + WS (календарь, таймлайн, просмотр, экспорт)",
                                }
                            return {
                                "archive_support": "partial",
                                "archive_driver": "altcam_longse",
                                "archive_note": "AltCam API авторизован, но список записей не ответил",
                            }
                        except PermissionError:
                            return {
                                "archive_support": "partial",
                                "archive_driver": "altcam_longse",
                                "archive_note": "AltCam / Longse API найден, но логин/пароль отклонены",
                            }
        except Exception:
            pass

    # 2b. Tantos / Qualvision binary TCP protocol on port 34567
    if vendor_preset in ("tantos", "tantos_qv", "xm", "xm_auth", "custom", "generic_h264"):
        try:
            today = date.today()
            await _qv_query_days(host, username, password, 1, today.year, today.month)
            return {
                "archive_support": "full",
                "archive_driver": "tantos_qv",
                "archive_note": "Tantos / Qualvision TCP :34567 (календарь, таймлайн, просмотр, экспорт)",
            }
        except PermissionError:
            return {
                "archive_support": "partial",
                "archive_driver": "tantos_qv",
                "archive_note": "Tantos / Qualvision :34567 найден, проверьте логин/пароль",
            }
        except Exception:
            pass

    # 3. Hikvision ISAPI ContentMgmt + RTSP Playback
    if vendor_preset in ("hikvision", "custom", "generic_h264"):
        try:
            today = date.today()
            search_xml = f"""<?xml version="1.0" encoding="utf-8"?>
<CMSearchDescription>
  <searchID>{uuid.uuid4()}</searchID>
  <trackList><trackID>101</trackID></trackList>
  <timeSpanList>
    <timeSpan>
      <startTime>{today.isoformat()}T00:00:00Z</startTime>
      <endTime>{today.isoformat()}T23:59:59Z</endTime>
    </timeSpan>
  </timeSpanList>
  <maxResults>1</maxResults>
  <searchResultPostion>0</searchResultPostion>
</CMSearchDescription>"""
            async with httpx.AsyncClient(timeout=3.5) as c:
                r = await c.post(
                    f"http://{host}/ISAPI/ContentMgmt/search",
                    content=search_xml,
                    auth=httpx.DigestAuth(username, password),
                    headers={"Content-Type": "application/xml"},
                )
                if r.status_code == 200 and "CMSearchResult" in r.text:
                    return {
                        "archive_support": "full",
                        "archive_driver": "hikvision",
                        "archive_note": "Hikvision ISAPI + RTSP Playback (таймлайн, просмотр, экспорт)",
                    }
                if r.status_code == 401 and "hikvision" in vendor_preset:
                    return {
                        "archive_support": "partial",
                        "archive_driver": "hikvision",
                        "archive_note": "Hikvision ISAPI найден, проверьте права доступа к архиву",
                    }
        except Exception:
            pass

    # 4. Dahua HTTP CGI mediaFileFind + RTSP Playback
    if vendor_preset in ("dahua", "custom", "generic_h264"):
        try:
            async with httpx.AsyncClient(timeout=3.5) as c:
                r = await c.get(
                    f"http://{host}/cgi-bin/mediaFileFind.cgi?action=factory.create",
                    auth=httpx.DigestAuth(username, password),
                )
                if r.status_code == 200 and "result=" in r.text:
                    obj_id = r.text.strip().split("=", 1)[1].strip()
                    try:
                        await c.get(
                            f"http://{host}/cgi-bin/mediaFileFind.cgi?action=destroy&object={obj_id}",
                            auth=httpx.DigestAuth(username, password),
                        )
                    except Exception:
                        pass
                    return {
                        "archive_support": "full",
                        "archive_driver": "dahua",
                        "archive_note": "Dahua CGI + RTSP Playback (таймлайн, просмотр, экспорт)",
                    }
                if r.status_code == 401 and vendor_preset == "dahua":
                    return {
                        "archive_support": "partial",
                        "archive_driver": "dahua",
                        "archive_note": "Dahua CGI найден, проверьте логин/пароль",
                    }
        except Exception:
            pass

    # 5. ONVIF Profile G check (Recording / Search / Replay)
    soap_services = """<?xml version="1.0" encoding="utf-8"?>
<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope">
  <s:Body>
    <GetServices xmlns="http://www.onvif.org/ver10/device/wsdl">
      <IncludeCapability>false</IncludeCapability>
    </GetServices>
  </s:Body>
</s:Envelope>"""
    for port in (80, 8899, 8080):
        try:
            async with httpx.AsyncClient(timeout=2.0) as c:
                r = await c.post(
                    f"http://{host}:{port}/onvif/device_service",
                    content=soap_services,
                    headers={"Content-Type": "application/soap+xml; charset=utf-8"},
                )
                low = r.text.lower()
                if r.status_code == 200 and any(k in low for k in ("/replay/", "/search/", "/recording/")):
                    return {
                        "archive_support": "partial",
                        "archive_driver": "onvif",
                        "archive_note": f"Обнаружен ONVIF Profile G (порт {port}), просмотр в разработке",
                    }
        except Exception:
            pass

    # 6. No open archive API detected
    if vendor_preset == "tantos_qv":
        note = "Tantos (QV RTSP): нет открытого API архива (только живой поток)"
    else:
        note = "Нет открытого API архива (только живой поток)"
    return {
        "archive_support": "none",
        "archive_driver": "",
        "archive_note": note,
    }


# Short-lived in-memory cache of calendar day lists (avoids repeated NVR RPC when switching months/cameras)
_DAYS_CACHE: Dict[Tuple[str, int, int, int], Tuple[float, List[int]]] = {}
_DAYS_CACHE_CURRENT_TTL = 60.0
_DAYS_CACHE_PAST_TTL = 600.0


def prune_archive_caches() -> None:
    """Drop expired in-memory archive cache entries (called periodically by lightweight janitor)."""
    now_ts = time.time()
    for cache in (_TIMELINE_CACHE, _DAYS_CACHE, _QV_RECORDS_CACHE):
        for k in [ck for ck, (exp, _) in list(cache.items()) if exp <= now_ts]:
            cache.pop(k, None)
    for k in [ck for ck, (_, exp) in list(_ALTCAM_SESSIONS.items()) if exp <= now_ts]:
        _ALTCAM_SESSIONS.pop(k, None)
    for k in [ck for ck, ev in list(_ACTIVE_STREAM_CANCELS.items()) if ev.is_set()]:
        _ACTIVE_STREAM_CANCELS.pop(k, None)


# ---------- Calendar Days With Recordings ----------

async def get_archive_days(
    rec: Dict[str, Any],
    plain_pass: str,
    channel: int,
    year: int,
    month: int,
) -> List[int]:
    driver = rec.get("archive_driver") or ""
    host = rec["host"]
    user = rec.get("username", "")

    if month < 1 or month > 12 or year < 2000 or year > 2100:
        raise HTTPException(status_code=400, detail="Некорректный год или месяц")

    now_ts = time.time()
    days_key = (host, int(channel), int(year), int(month))
    cached_days = _DAYS_CACHE.get(days_key)
    if cached_days and cached_days[0] > now_ts:
        return list(cached_days[1])

    today = date.today()
    is_past_month = (year, month) < (today.year, today.month)
    ttl = _DAYS_CACHE_PAST_TTL if is_past_month else _DAYS_CACHE_CURRENT_TTL

    def _store_days(vals: List[int]) -> List[int]:
        if len(_DAYS_CACHE) > 256:
            for k in [ck for ck, (exp, _) in list(_DAYS_CACHE.items()) if exp <= now_ts]:
                _DAYS_CACHE.pop(k, None)
        _DAYS_CACHE[days_key] = (time.time() + ttl, list(vals))
        return vals

    last_day = calendar.monthrange(year, month)[1]
    next_y, next_m = (year + 1, 1) if month == 12 else (year, month + 1)

    if driver == "devline":
        ch0 = max(0, int(channel) - 1)
        c = _get_http_client()
        for stream_name in ("video", "video2", "video3"):
            r = await c.post(
                f"http://{host}:9786/rpc",
                json={
                    "method": "archive.get_frames_timeline",
                    "version": 12,
                    "params": {
                        "channel": ch0,
                        "stream": stream_name,
                        "start_time": [year, month, 1],
                        "end_time": [next_y, next_m, 1],
                        "unit_len": 86400,
                    },
                },
                auth=(user, plain_pass),
                timeout=6.0,
            )
            if r.status_code == 200:
                tl = (r.json().get("result") or {}).get("timeline")
                if isinstance(tl, list):
                    days = [i + 1 for i, v in enumerate(tl[:last_day]) if v]
                    if days:
                        return _store_days(days)
        return _store_days([])

    if driver == "altcam_longse":
        ch0 = max(0, int(channel) - 1)
        s_m = int(datetime(year, month, 1, 0, 0, 0, tzinfo=timezone.utc).timestamp())
        e_m = int(datetime(year, month, last_day, 23, 59, 59, tzinfo=timezone.utc).timestamp())
        found_days = set()
        for ft in (5, 2):
            try:
                j = await _altcam_post(
                    host,
                    user,
                    plain_pass,
                    "/api/record/query-days",
                    {
                        "action": "get",
                        "data": {
                            "channel": ch0,
                            "streamNo": 0,
                            "fileType": ft,
                            "startTime": str(s_m),
                            "endTime": str(e_m),
                        },
                    },
                )
                for d in (j.get("data") or {}).get("days") or []:
                    di = int(d)
                    if 1 <= di <= last_day:
                        found_days.add(di)
            except Exception:
                continue
        return _store_days(sorted(found_days))

    if driver == "tantos_qv":
        try:
            return _store_days(await _qv_query_days(host, user, plain_pass, channel, year, month))
        except Exception as exc:
            logger.debug("Tantos QV query_days error: %s", exc)
            return []

    if driver == "hikvision":
        search_xml = f"""<?xml version="1.0" encoding="utf-8"?>
<CMSearchDescription>
  <searchID>{uuid.uuid4()}</searchID>
  <trackList><trackID>{int(channel)}01</trackID></trackList>
  <timeSpanList>
    <timeSpan>
      <startTime>{year:04d}-{month:02d}-01T00:00:00Z</startTime>
      <endTime>{year:04d}-{month:02d}-{last_day:02d}T23:59:59Z</endTime>
    </timeSpan>
  </timeSpanList>
  <maxResults>200</maxResults>
  <searchResultPostion>0</searchResultPostion>
</CMSearchDescription>"""
        found_days = set()
        async with httpx.AsyncClient(timeout=8.0) as c:
            r = await c.post(
                f"http://{host}/ISAPI/ContentMgmt/search",
                content=search_xml,
                auth=httpx.DigestAuth(user, plain_pass),
                headers={"Content-Type": "application/xml"},
            )
            if r.status_code == 200:
                for m in re.finditer(r"<startTime>(\d{4})-(\d{2})-(\d{2})T", r.text):
                    if int(m.group(1)) == year and int(m.group(2)) == month:
                        found_days.add(int(m.group(3)))
        return _store_days(sorted(found_days))

    if driver == "dahua":
        found_days = set()
        async with httpx.AsyncClient(timeout=8.0) as c:
            auth = httpx.DigestAuth(user, plain_pass)
            rc = await c.get(f"http://{host}/cgi-bin/mediaFileFind.cgi?action=factory.create", auth=auth)
            if rc.status_code != 200 or "result=" not in rc.text:
                return []
            obj = rc.text.strip().split("=", 1)[1].strip()
            try:
                st = f"{year:04d}-{month:02d}-01 00:00:00"
                et = f"{year:04d}-{month:02d}-{last_day:02d} 23:59:59"
                await c.get(
                    f"http://{host}/cgi-bin/mediaFileFind.cgi",
                    params={
                        "action": "findFile",
                        "object": obj,
                        "condition.Channel": int(channel),
                        "condition.StartTime": st,
                        "condition.EndTime": et,
                    },
                    auth=auth,
                )
                rn = await c.get(
                    f"http://{host}/cgi-bin/mediaFileFind.cgi?action=findNextFile&object={obj}&count=100",
                    auth=auth,
                )
                for m in re.finditer(r"StartTime=(\d{4})-(\d{2})-(\d{2})\s", rn.text):
                    if int(m.group(1)) == year and int(m.group(2)) == month:
                        found_days.add(int(m.group(3)))
            finally:
                try:
                    await c.get(f"http://{host}/cgi-bin/mediaFileFind.cgi?action=close&object={obj}", auth=auth)
                    await c.get(f"http://{host}/cgi-bin/mediaFileFind.cgi?action=destroy&object={obj}", auth=auth)
                except Exception:
                    pass
        return _store_days(sorted(found_days))

    return []


# ---------- Day Timeline Segments (0..86400 sec) ----------

def _merge_segments(segs: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    if not segs:
        return []
    segs_sorted = sorted(segs, key=lambda x: (x["type"], x["start"], x["end"]))
    merged: List[Dict[str, Any]] = []
    for s in segs_sorted:
        st = max(0, min(86400, int(s["start"])))
        en = max(st, min(86400, int(s["end"])))
        if en <= st:
            continue
        if merged and merged[-1]["type"] == s["type"] and st <= merged[-1]["end"] + 2:
            merged[-1]["end"] = max(merged[-1]["end"], en)
        else:
            merged.append({"start": st, "end": en, "type": s["type"]})
    merged.sort(key=lambda x: (x["start"], x["type"] != "continuous"))
    return merged


# Short-lived in-memory cache of timeline responses (avoids hitting the NVR twice when switching to Events tab)
_TIMELINE_CACHE: Dict[Tuple[str, int, str], Tuple[float, Dict[str, Any]]] = {}
_TIMELINE_CACHE_TTL = 15.0


async def get_archive_timeline(
    rec: Dict[str, Any],
    plain_pass: str,
    channel: int,
    date_str: str,
) -> Dict[str, Any]:
    try:
        d = date.fromisoformat(date_str)
    except ValueError:
        raise HTTPException(status_code=400, detail="Некорректная дата (формат YYYY-MM-DD)")

    driver = rec.get("archive_driver") or ""
    host = rec["host"]
    user = rec.get("username", "")
    next_d = d + timedelta(days=1)

    now_ts = time.time()
    tl_key = (host, int(channel), d.isoformat())
    cached_tl = _TIMELINE_CACHE.get(tl_key)
    if cached_tl and cached_tl[0] > now_ts:
        return cached_tl[1]

    segments: List[Dict[str, Any]] = []

    if driver == "devline":
        ch0 = max(0, int(channel) - 1)
        c = _get_http_client()
        for stream_name in ("video", "video2", "video3"):
            r = await c.post(
                f"http://{host}:9786/rpc",
                json={
                    "method": "archive.get_frames_timeline",
                    "version": 12,
                    "params": {
                        "channel": ch0,
                        "stream": stream_name,
                        "start_time": [d.year, d.month, d.day],
                        "end_time": [next_d.year, next_d.month, next_d.day],
                        "unit_len": 60,
                    },
                },
                auth=(user, plain_pass),
                timeout=8.0,
            )
            if r.status_code == 200:
                tl = (r.json().get("result") or {}).get("timeline") or []
                cur_start = None
                for i, v in enumerate(tl):
                    if v and cur_start is None:
                        cur_start = i * 60
                    elif not v and cur_start is not None:
                        segments.append({"start": cur_start, "end": i * 60, "type": "continuous"})
                        cur_start = None
                if cur_start is not None:
                    segments.append({"start": cur_start, "end": min(86400, len(tl) * 60), "type": "continuous"})
                if segments:
                    break

    elif driver == "altcam_longse":
        ch0 = max(0, int(channel) - 1)
        day_start = int(datetime(d.year, d.month, d.day, 0, 0, 0, tzinfo=timezone.utc).timestamp())
        day_end = day_start + 86399
        # Warm session once before parallel queries so we don't trigger 4 redundant logins
        try:
            await _altcam_login(host, user, plain_pass, force_new=False)
        except Exception:
            pass

        async def _query_ft(ft: int, seg_type: str) -> List[Dict[str, Any]]:
            out_s: List[Dict[str, Any]] = []
            try:
                j = await _altcam_post(
                    host,
                    user,
                    plain_pass,
                    "/api/record/record-list",
                    {
                        "action": "get",
                        "data": {
                            "channel": ch0,
                            "streamNo": 0,
                            "fileType": ft,
                            "pageIndex": 0,
                            "pageItems": 2000,
                            "startTime": str(day_start),
                            "endTime": str(day_end),
                        },
                    },
                )
                for it in (j.get("data") or {}).get("itemList") or []:
                    st = int(it.get("startTime", 0)) - day_start
                    en = int(it.get("endTime", 0)) - day_start
                    out_s.append({"start": st, "end": en, "type": seg_type})
            except Exception:
                pass
            return out_s

        batches = await asyncio.gather(
            _query_ft(5, "continuous"),
            _query_ft(2, "motion"),
            _query_ft(3, "alarm"),
            _query_ft(4, "smart"),
        )
        for batch in batches:
            segments.extend(batch)

    elif driver == "tantos_qv":
        day_start = datetime(d.year, d.month, d.day, 0, 0, 0)
        day_end = datetime(d.year, d.month, d.day, 23, 59, 59)
        try:
            recs = await _qv_query_records(host, user, plain_pass, channel, day_start, day_end, max_pages=25)
            now_ts = time.time()
            for k in [ck for ck, (exp, _) in _QV_RECORDS_CACHE.items() if exp <= now_ts]:
                _QV_RECORDS_CACHE.pop(k, None)
            _QV_RECORDS_CACHE[(host, int(channel), d.isoformat())] = (now_ts + _QV_RECORDS_CACHE_TTL, recs)
            for r in recs:
                st = r["start"]
                en = r["end"]
                if en < day_start or st > day_end:
                    continue
                s_sec = 0 if st < day_start else (st.hour * 3600 + st.minute * 60 + st.second)
                e_sec = 86400 if en > day_end else (en.hour * 3600 + en.minute * 60 + en.second)
                if e_sec <= s_sec:
                    e_sec = min(86400, s_sec + 1)
                segments.append({"start": s_sec, "end": e_sec, "type": "continuous"})
        except Exception as exc:
            logger.debug("Tantos QV timeline error: %s", exc)

    elif driver == "hikvision":
        search_xml = f"""<?xml version="1.0" encoding="utf-8"?>
<CMSearchDescription>
  <searchID>{uuid.uuid4()}</searchID>
  <trackList><trackID>{int(channel)}01</trackID></trackList>
  <timeSpanList>
    <timeSpan>
      <startTime>{d.isoformat()}T00:00:00Z</startTime>
      <endTime>{d.isoformat()}T23:59:59Z</endTime>
    </timeSpan>
  </timeSpanList>
  <maxResults>200</maxResults>
  <searchResultPostion>0</searchResultPostion>
</CMSearchDescription>"""
        async with httpx.AsyncClient(timeout=8.0) as c:
            r = await c.post(
                f"http://{host}/ISAPI/ContentMgmt/search",
                content=search_xml,
                auth=httpx.DigestAuth(user, plain_pass),
                headers={"Content-Type": "application/xml"},
            )
            if r.status_code == 200:
                item_pat = re.compile(r"<searchMatchItem>(.*?)</searchMatchItem>", re.S)
                ts_pat = re.compile(
                    r"<startTime>(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})[^<]*</startTime>.*?"
                    r"<endTime>(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})[^<]*</endTime>",
                    re.S,
                )
                ev_pat = re.compile(r"<eventType>([^<]+)</eventType>", re.I)
                for im in item_pat.finditer(r.text):
                    block = im.group(1)
                    m = ts_pat.search(block)
                    if not m:
                        continue
                    s_sec = int(m.group(2)) * 3600 + int(m.group(3)) * 60 + int(m.group(4))
                    e_sec = int(m.group(6)) * 3600 + int(m.group(7)) * 60 + int(m.group(8))
                    if m.group(1) != d.isoformat():
                        s_sec = 0
                    if m.group(5) != d.isoformat():
                        e_sec = 86400
                    seg_t = "continuous"
                    em = ev_pat.search(block)
                    if em:
                        ev_low = em.group(1).strip().lower()
                        if any(k in ev_low for k in ("line", "field", "human", "vehicle", "smart", "intrusion")):
                            seg_t = "smart"
                        elif any(k in ev_low for k in ("alarm", "io")):
                            seg_t = "alarm"
                        elif any(k in ev_low for k in ("vmd", "motion")):
                            seg_t = "motion"
                    segments.append({"start": s_sec, "end": e_sec, "type": seg_t})

    elif driver == "dahua":
        async with httpx.AsyncClient(timeout=8.0) as c:
            auth = httpx.DigestAuth(user, plain_pass)
            rc = await c.get(f"http://{host}/cgi-bin/mediaFileFind.cgi?action=factory.create", auth=auth)
            if rc.status_code == 200 and "result=" in rc.text:
                obj = rc.text.strip().split("=", 1)[1].strip()
                try:
                    await c.get(
                        f"http://{host}/cgi-bin/mediaFileFind.cgi",
                        params={
                            "action": "findFile",
                            "object": obj,
                            "condition.Channel": int(channel),
                            "condition.StartTime": f"{d.isoformat()} 00:00:00",
                            "condition.EndTime": f"{d.isoformat()} 23:59:59",
                        },
                        auth=auth,
                    )
                    rn = await c.get(
                        f"http://{host}/cgi-bin/mediaFileFind.cgi?action=findNextFile&object={obj}&count=100",
                        auth=auth,
                    )
                    starts = {}
                    ends = {}
                    flags_map = {}
                    for line in rn.text.splitlines():
                        ms = re.match(r"items\[(\d+)\]\.StartTime=(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d{2}):(\d{2})", line)
                        if ms:
                            starts[ms.group(1)] = (ms.group(2), int(ms.group(3)) * 3600 + int(ms.group(4)) * 60 + int(ms.group(5)))
                        me = re.match(r"items\[(\d+)\]\.EndTime=(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d{2}):(\d{2})", line)
                        if me:
                            ends[me.group(1)] = (me.group(2), int(me.group(3)) * 3600 + int(me.group(4)) * 60 + int(me.group(5)))
                        mf = re.match(r"items\[(\d+)\]\.Flags\[\d+\]=(.+)", line)
                        if mf:
                            flags_map.setdefault(mf.group(1), []).append(mf.group(2).strip().lower())
                    for idx, (sd, ss) in starts.items():
                        if idx in ends:
                            ed, es = ends[idx]
                            if sd != d.isoformat():
                                ss = 0
                            if ed != d.isoformat():
                                es = 86400
                            fl = " ".join(flags_map.get(idx, []))
                            seg_t = "smart" if "event" in fl or "ivs" in fl else ("alarm" if "alarm" in fl else ("motion" if "motion" in fl else "continuous"))
                            segments.append({"start": ss, "end": es, "type": seg_t})
                finally:
                    try:
                        await c.get(f"http://{host}/cgi-bin/mediaFileFind.cgi?action=close&object={obj}", auth=auth)
                        await c.get(f"http://{host}/cgi-bin/mediaFileFind.cgi?action=destroy&object={obj}", auth=auth)
                    except Exception:
                        pass

    result = {
        "date": d.isoformat(),
        "driver": driver,
        "segments": _merge_segments(segments),
    }
    if len(_TIMELINE_CACHE) > 256:
        for k in [ck for ck, (exp, _) in list(_TIMELINE_CACHE.items()) if exp <= now_ts]:
            _TIMELINE_CACHE.pop(k, None)
    tl_ttl = 300.0 if d < date.today() else _TIMELINE_CACHE_TTL
    _TIMELINE_CACHE[tl_key] = (time.time() + tl_ttl, result)
    return result


# ---------- MP4 Archive Streaming & Export ----------

def _parse_start_dt(start_str: str) -> datetime:
    cleaned = (start_str or "").strip().replace(" ", "T")
    for fmt in ("%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M"):
        try:
            return datetime.strptime(cleaned, fmt)
        except ValueError:
            continue
    raise HTTPException(status_code=400, detail="Некорректное время начала (YYYY-MM-DDTHH:MM:SS)")


def _fmt_hms(seconds: int) -> str:
    seconds = max(5, min(3600, int(seconds)))
    h = seconds // 3600
    m = (seconds % 3600) // 60
    s = seconds % 60
    return f"{h:02d}:{m:02d}:{s:02d}"


_DOWNLOAD_QUALITY_PROFILES: Dict[str, Tuple[int, int]] = {
    "720p": (720, 26),
    "sub": (480, 28),
    "480p": (480, 28),
    "360p": (360, 30),
}


def _download_video_encode_args(quality: str, force_h264: bool = False) -> Tuple[str, List[str]]:
    """Return (ffmpeg_threads, video_encode_args) for download quality selection."""
    prof = _DOWNLOAD_QUALITY_PROFILES.get((quality or "main").lower())
    if prof is not None:
        max_h, crf = prof
        return "2", [
            "-vf", f"scale=-2:'min(ih,{max_h})'",
            "-c:v", "libx264", "-preset", "ultrafast",
            "-crf", str(crf), "-pix_fmt", "yuv420p",
        ]
    if force_h264:
        return "2", [
            "-c:v", "libx264", "-preset", "ultrafast",
            "-crf", "25", "-pix_fmt", "yuv420p",
        ]
    return "1", ["-c:v", "copy"]


async def _transcode_mp4_stream(
    raw_gen: AsyncGenerator[bytes, None],
    quality: str,
    request: Optional[Request] = None,
    cancel_ev: Optional[asyncio.Event] = None,
) -> AsyncGenerator[bytes, None]:
    """Transcode an incoming MP4 byte stream (e.g. DevLine HTTP MP4) to a lower resolution on the fly."""
    threads, v_args = _download_video_encode_args(quality, force_h264=False)
    sem = _get_ffmpeg_sem()
    sem_acquired = False
    proc: Optional[asyncio.subprocess.Process] = None
    feeder_task: Optional[asyncio.Task] = None

    async def should_stop() -> bool:
        if cancel_ev and cancel_ev.is_set():
            return True
        if request and await request.is_disconnected():
            return True
        return False

    try:
        try:
            await asyncio.wait_for(sem.acquire(), timeout=15.0)
            sem_acquired = True
        except asyncio.TimeoutError:
            logger.warning("Archive ffmpeg concurrency limit (%d) reached", _FFMPEG_MAX_CONCURRENT)
            return

        cmd = [
            "ffmpeg", "-hide_banner", "-loglevel", "error",
            "-threads", threads,
            "-i", "pipe:0",
            *v_args,
            "-c:a", "aac", "-b:a", "64k",
            "-flush_packets", "1",
            "-movflags", "frag_keyframe+empty_moov+default_base_moof",
            "-f", "mp4", "pipe:1",
        ]
        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )

        async def _feed() -> None:
            assert proc is not None and proc.stdin is not None
            try:
                async for chunk in raw_gen:
                    if await should_stop():
                        break
                    if chunk:
                        proc.stdin.write(chunk)
                        await asyncio.wait_for(proc.stdin.drain(), timeout=8.0)
            except (BrokenPipeError, ConnectionResetError, asyncio.CancelledError):
                pass
            except Exception as exc:
                logger.debug("MP4 transcode feeder ended: %s", exc)
            finally:
                try:
                    proc.stdin.close()
                except Exception:
                    pass

        feeder_task = asyncio.create_task(_feed())
        assert proc.stdout is not None
        idle_ticks = 0
        while True:
            if await should_stop():
                break
            try:
                chunk = await asyncio.wait_for(proc.stdout.read(32768), timeout=0.6)
            except asyncio.TimeoutError:
                idle_ticks += 1
                if idle_ticks > 40 or proc.returncode is not None:
                    break
                continue
            if not chunk:
                break
            idle_ticks = 0
            yield chunk
    finally:
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
            except Exception:
                pass
        if feeder_task is not None and not feeder_task.done():
            feeder_task.cancel()
        if proc is not None and proc.returncode is None:
            try:
                await asyncio.wait_for(proc.wait(), timeout=1.0)
            except Exception:
                pass
        if sem_acquired:
            sem.release()


async def _stream_devline_mp4(
    host: str,
    user: str,
    plain_pass: str,
    channel: int,
    start_dt: datetime,
    duration_sec: int,
    quality: str,
    request: Optional[Request] = None,
    cancel_ev: Optional[asyncio.Event] = None,
    allow_main_fallback: bool = True,
) -> AsyncGenerator[bytes, None]:
    ch0 = max(0, int(channel) - 1)
    stream_name = "main" if quality == "main" else "sub"
    time_param = start_dt.strftime("%Y-%m-%dT%H:%M:%S")
    dur_param = _fmt_hms(duration_sec)

    client = _get_http_client()
    stream_timeout = httpx.Timeout(connect=5.0, read=25.0, write=5.0, pool=5.0)
    streams_to_try = [stream_name, "main"] if (stream_name != "main" and allow_main_fallback) else [stream_name]
    for idx, st in enumerate(streams_to_try):
        url = f"http://{host}:9786/cameras/{ch0}/streaming/{st}.mp4?time={time_param}&duration={dur_param}&audio=1"
        try:
            async with client.stream("GET", url, auth=(user, plain_pass), timeout=stream_timeout) as resp:
                if resp.status_code != 200:
                    continue
                check_video_hdr = (idx + 1 < len(streams_to_try)) or (st == "sub" and not allow_main_fallback)
                head_buf = bytearray()
                yielded = False
                aiter = resp.aiter_bytes(chunk_size=32768).__aiter__()
                while True:
                    if (cancel_ev and cancel_ev.is_set()) or (request and await request.is_disconnected()):
                        return
                    next_task = asyncio.create_task(aiter.__anext__())
                    if cancel_ev is not None:
                        cancel_task = asyncio.create_task(cancel_ev.wait())
                        done, pending = await asyncio.wait(
                            {next_task, cancel_task},
                            return_when=asyncio.FIRST_COMPLETED,
                        )
                        for p in pending:
                            p.cancel()
                        if pending:
                            await asyncio.gather(*pending, return_exceptions=True)
                        if cancel_task in done or cancel_ev.is_set():
                            return
                    try:
                        chunk = await next_task
                    except StopAsyncIteration:
                        break
                    if (cancel_ev and cancel_ev.is_set()) or (request and await request.is_disconnected()):
                        return
                    if not chunk:
                        continue
                    if not yielded and check_video_hdr:
                        head_buf.extend(chunk)
                        # Wait for enough header bytes to verify a video track exists in the MP4
                        has_video = any(m in head_buf for m in (b"avcC", b"hvcC", b"avc1", b"hev1", b"hvc1"))
                        if has_video or len(head_buf) >= 32768:
                            if has_video:
                                yielded = True
                                yield bytes(head_buf)
                                head_buf.clear()
                            else:
                                # Substream header lacks a video track — abort this stream
                                break
                    else:
                        yielded = True
                        yield chunk
                if not yielded and head_buf:
                    # Stream ended before 32KB: only yield if it has a video track
                    if any(m in head_buf for m in (b"avcC", b"hvcC", b"avc1", b"hev1", b"hvc1")):
                        yielded = True
                        yield bytes(head_buf)
                if yielded:
                    return
        except Exception as exc:
            logger.debug("DevLine archive stream error (%s): %s", st, exc)
            continue


async def _stream_devline_sub_or_transcode(
    host: str,
    user: str,
    plain_pass: str,
    channel: int,
    start_dt: datetime,
    duration_sec: int,
    request: Optional[Request] = None,
    cancel_ev: Optional[asyncio.Event] = None,
) -> AsyncGenerator[bytes, None]:
    """For DevLine SD downloads: use native sub.mp4 if it has video, else transcode main.mp4 to 480p."""
    yielded = False
    sub_gen = _stream_devline_mp4(
        host, user, plain_pass, channel, start_dt, duration_sec, "sub",
        request=request, cancel_ev=cancel_ev, allow_main_fallback=False,
    )
    try:
        async for chunk in sub_gen:
            yielded = True
            yield chunk
    finally:
        await sub_gen.aclose()
    if yielded:
        return
    if (cancel_ev and cancel_ev.is_set()) or (request and await request.is_disconnected()):
        return
    main_gen = _stream_devline_mp4(
        host, user, plain_pass, channel, start_dt, duration_sec, "main",
        request=request, cancel_ev=cancel_ev, allow_main_fallback=False,
    )
    tc_gen = _transcode_mp4_stream(main_gen, "480p", request=request, cancel_ev=cancel_ev)
    try:
        async for chunk in tc_gen:
            yield chunk
    finally:
        await tc_gen.aclose()
        await main_gen.aclose()


async def _stream_altcam_mp4(
    host: str,
    user: str,
    plain_pass: str,
    channel: int,
    start_dt: datetime,
    duration_sec: int,
    file_type: int = 5,
    quality: str = "main",
    download: bool = False,
    request: Optional[Request] = None,
    cancel_ev: Optional[asyncio.Event] = None,
) -> AsyncGenerator[bytes, None]:
    ch0 = max(0, int(channel) - 1)
    _, sid = await _altcam_login(host, user, plain_pass, force_new=False)
    ts_start = int(
        datetime(
            start_dt.year, start_dt.month, start_dt.day,
            start_dt.hour, start_dt.minute, start_dt.second,
            tzinfo=timezone.utc,
        ).timestamp()
    )
    ts_end = ts_start + max(5, min(1800, int(duration_sec)))

    proc: Optional[asyncio.subprocess.Process] = None
    feeder_task: Optional[asyncio.Task] = None
    ws_conn = None
    sem = _get_ffmpeg_sem()
    sem_acquired = False

    async def should_stop() -> bool:
        if cancel_ev and cancel_ev.is_set():
            return True
        if request and await request.is_disconnected():
            return True
        return False

    try:
        # Try requested file_type (5=continuous), then fall back to motion recordings (fileType=2).
        # For each file_type, retry once with a fresh session if AltCam rejects with non-zero code.
        first_payload: Optional[bytes] = None
        fps = 25
        is_hevc = False
        file_types_to_try = [int(file_type), 2] if int(file_type) == 5 else [int(file_type)]

        for ft in file_types_to_try:
            for attempt in range(2):
                if await should_stop():
                    return
                if ws_conn is not None:
                    try:
                        await ws_conn.close()
                    except Exception:
                        pass
                    ws_conn = None
                if attempt == 1:
                    _, sid = await _altcam_login(host, user, plain_pass, force_new=True)

                ws_conn = await websockets.connect(f"ws://{host}:80/playback", max_size=16 * 1024 * 1024, open_timeout=6.0)
                await ws_conn.send(
                    json.dumps(
                        {
                            "action": "play",
                            "data": {
                                "channel": ch0,
                                "streamNo": 0,
                                "fileType": ft,
                                "startTime": str(ts_start),
                                "endTime": str(ts_end),
                                "speed": 0,
                                "sessionID": sid,
                            },
                        }
                    )
                )

                need_relogin = False
                for _ in range(40):
                    if await should_stop():
                        return
                    try:
                        msg = await asyncio.wait_for(ws_conn.recv(), timeout=4.0)
                    except asyncio.TimeoutError:
                        break
                    if isinstance(msg, str):
                        try:
                            j = json.loads(msg)
                            if j.get("code") not in (None, 0):
                                need_relogin = True
                                break
                        except Exception:
                            pass
                        continue
                    if isinstance(msg, bytes) and len(msg) > 40:
                        payload = msg[36:]
                        if payload[:4] == b"\x00\x00\x00\x01" or payload[:3] == b"\x00\x00\x01":
                            try:
                                hdr_fps = struct.unpack_from("<I", msg, 16)[0]
                                if 1 <= hdr_fps <= 60:
                                    fps = int(hdr_fps)
                            except Exception:
                                pass
                            codec_byte = msg[28]
                            nal_start = 4 if payload[:4] == b"\x00\x00\x00\x01" else 3
                            nal_byte = payload[nal_start] if len(payload) > nal_start else 0
                            if codec_byte in (98, 100) or (nal_byte & 0x7E) in (0x40, 0x42, 0x44):
                                is_hevc = True
                            first_payload = payload
                            break

                if first_payload or not need_relogin:
                    break
            if first_payload:
                break

        if not first_payload or await should_stop():
            return

        try:
            await asyncio.wait_for(sem.acquire(), timeout=10.0)
            sem_acquired = True
        except asyncio.TimeoutError:
            logger.warning("Archive ffmpeg concurrency limit (%d) reached", _FFMPEG_MAX_CONCURRENT)
            return

        movflags = (
            "frag_keyframe+empty_moov+default_base_moof"
            if download
            else "frag_every_frame+empty_moov+default_base_moof"
        )
        if download or quality != "main":
            threads, v_args = _download_video_encode_args(quality, force_h264=is_hevc)
            in_fmt = "hevc" if is_hevc else "h264"
            extra_in = ["-fflags", "+genpts"] if (is_hevc or quality != "main") else [
                "-fflags", "nobuffer+genpts+discardcorrupt", "-probesize", "32768", "-analyzeduration", "0"
            ]
            cmd = [
                "ffmpeg", "-hide_banner", "-loglevel", "error",
                "-threads", threads,
                *extra_in,
                "-f", in_fmt, "-r", str(fps), "-i", "pipe:0",
                *v_args,
                "-video_track_timescale", "90000",
                "-flush_packets", "1",
                "-movflags", movflags,
                "-f", "mp4", "pipe:1",
            ]
        elif is_hevc:
            cmd = [
                "ffmpeg", "-hide_banner", "-loglevel", "error",
                "-fflags", "+genpts",
                "-f", "hevc", "-r", str(fps), "-i", "pipe:0",
                "-c:v", "libx264", "-preset", "ultrafast", "-threads", "2", "-crf", "25", "-pix_fmt", "yuv420p",
                "-flush_packets", "1",
                "-movflags", movflags,
                "-f", "mp4", "pipe:1",
            ]
        else:
            cmd = [
                "ffmpeg", "-hide_banner", "-loglevel", "error",
                "-threads", "1",
                "-fflags", "nobuffer+genpts+discardcorrupt",
                "-probesize", "32768", "-analyzeduration", "0",
                "-f", "h264", "-r", str(fps), "-i", "pipe:0",
                "-c:v", "copy",
                "-video_track_timescale", "90000",
                "-flush_packets", "1",
                "-movflags", movflags,
                "-f", "mp4", "pipe:1",
            ]

        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )

        async def feed_ffmpeg():
            try:
                assert proc is not None and proc.stdin is not None
                proc.stdin.write(first_payload)
                await asyncio.wait_for(proc.stdin.drain(), timeout=8.0)
                while not (cancel_ev and cancel_ev.is_set()):
                    try:
                        msg = await asyncio.wait_for(ws_conn.recv(), timeout=2.0)
                    except asyncio.TimeoutError:
                        if await should_stop():
                            break
                        continue
                    except websockets.exceptions.ConnectionClosed:
                        break
                    if isinstance(msg, bytes) and len(msg) > 40:
                        pl = msg[36:]
                        if pl[:4] == b"\x00\x00\x00\x01" or pl[:3] == b"\x00\x00\x01":
                            proc.stdin.write(pl)
                            await asyncio.wait_for(proc.stdin.drain(), timeout=8.0)
                    elif isinstance(msg, str):
                        if "stop" in msg.lower() or "end" in msg.lower():
                            break
            except (BrokenPipeError, ConnectionResetError, asyncio.CancelledError):
                pass
            except Exception as exc:
                logger.debug("AltCam WS feeder ended: %s", exc)
            finally:
                try:
                    if proc and proc.stdin:
                        proc.stdin.close()
                except Exception:
                    pass

        feeder_task = asyncio.create_task(feed_ffmpeg())
        assert proc.stdout is not None
        idle_ticks = 0
        while True:
            if await should_stop():
                break
            try:
                chunk = await asyncio.wait_for(proc.stdout.read(32768), timeout=0.6)
            except asyncio.TimeoutError:
                idle_ticks += 1
                if idle_ticks > 20 or proc.returncode is not None:
                    break
                continue
            if not chunk:
                break
            idle_ticks = 0
            yield chunk

    finally:
        # Kill ffmpeg and cancel feeder synchronously FIRST so GeneratorExit/CancelledError
        # can never skip process cleanup!
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
            except Exception:
                pass
        if feeder_task and not feeder_task.done():
            feeder_task.cancel()
        if ws_conn is not None:
            try:
                await asyncio.wait_for(
                    ws_conn.send(json.dumps({"action": "stop", "data": {"sessionID": sid}})),
                    timeout=0.5,
                )
            except Exception:
                pass
            try:
                await asyncio.wait_for(ws_conn.close(), timeout=0.5)
            except Exception:
                pass
        if proc is not None and proc.returncode is None:
            try:
                await asyncio.wait_for(proc.wait(), timeout=1.0)
            except Exception:
                pass
        if sem_acquired:
            sem.release()


async def _stream_rtsp_ffmpeg_mp4(
    rtsp_url: str,
    duration_sec: int,
    quality: str = "main",
    download: bool = False,
    request: Optional[Request] = None,
    cancel_ev: Optional[asyncio.Event] = None,
) -> AsyncGenerator[bytes, None]:
    sem = _get_ffmpeg_sem()
    sem_acquired = False
    proc: Optional[asyncio.subprocess.Process] = None
    try:
        try:
            await asyncio.wait_for(sem.acquire(), timeout=10.0)
            sem_acquired = True
        except asyncio.TimeoutError:
            logger.warning("Archive ffmpeg concurrency limit (%d) reached", _FFMPEG_MAX_CONCURRENT)
            return

        movflags = (
            "frag_keyframe+empty_moov+default_base_moof"
            if download
            else "frag_every_frame+empty_moov+default_base_moof"
        )
        threads, v_args = _download_video_encode_args(quality) if (download or quality != "main") else ("1", ["-c:v", "copy"])
        proc = await asyncio.create_subprocess_exec(
            "ffmpeg", "-hide_banner", "-loglevel", "error",
            "-threads", threads,
            "-rtsp_transport", "tcp",
            "-rw_timeout", "10000000",
            "-i", rtsp_url,
            "-t", str(max(5, min(1800, int(duration_sec)))),
            *v_args, "-an",
            "-flush_packets", "1",
            "-movflags", movflags,
            "-f", "mp4", "pipe:1",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )
        assert proc.stdout is not None
        idle_ticks = 0
        while True:
            if (cancel_ev and cancel_ev.is_set()) or (request and await request.is_disconnected()):
                break
            try:
                chunk = await asyncio.wait_for(proc.stdout.read(32768), timeout=0.6)
            except asyncio.TimeoutError:
                idle_ticks += 1
                if idle_ticks > 25 or proc.returncode is not None:
                    break
                continue
            if not chunk:
                break
            idle_ticks = 0
            yield chunk
    finally:
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
            except Exception:
                pass
            try:
                await asyncio.wait_for(proc.wait(), timeout=2.0)
            except Exception:
                pass
        if sem_acquired:
            sem.release()


async def _stream_tantos_qv_mp4(
    host: str,
    user: str,
    plain_pass: str,
    channel: int,
    start_dt: datetime,
    duration_sec: int,
    quality: str = "main",
    download: bool = False,
    request: Optional[Request] = None,
    cancel_ev: Optional[asyncio.Event] = None,
) -> AsyncGenerator[bytes, None]:
    ch0 = max(0, int(channel) - 1)
    dur = max(5, min(1800, int(duration_sec)))
    end_dt = start_dt + timedelta(seconds=dur)

    async def should_stop() -> bool:
        if cancel_ev and cancel_ev.is_set():
            return True
        if request and await request.is_disconnected():
            return True
        return False

    # Use cached day records from timeline if fresh (saves ~180ms on every seek)
    cache_key = (host, int(channel), start_dt.date().isoformat())
    cached = _QV_RECORDS_CACHE.get(cache_key)
    all_recs: Optional[List[Dict[str, Any]]] = None
    if cached and cached[0] > time.time() and start_dt.date() == end_dt.date():
        all_recs = cached[1]
    if all_recs is None:
        search_from = start_dt - timedelta(minutes=10)
        search_to = end_dt + timedelta(minutes=2)
        try:
            all_recs = await _qv_query_records(host, user, plain_pass, channel, search_from, search_to, max_pages=10)
        except Exception as exc:
            logger.debug("Tantos QV stream search error: %s", exc)
            return

    recs = [r for r in all_recs if r["end"] > start_dt and r["start"] < end_dt]
    if not recs:
        # If exact timestamp falls in a brief gap, pick nearest upcoming segment within window
        recs = [r for r in all_recs if r["start"] >= start_dt and r["start"] < end_dt]
    if not recs:
        return

    proc: Optional[asyncio.subprocess.Process] = None
    feeder_task: Optional[asyncio.Task] = None
    conns: Dict[str, Optional[asyncio.StreamWriter]] = {"ctrl": None, "data": None}
    sem = _get_ffmpeg_sem()
    sem_acquired = False

    try:
        if await should_stop():
            return

        try:
            await asyncio.wait_for(sem.acquire(), timeout=10.0)
            sem_acquired = True
        except asyncio.TimeoutError:
            logger.warning("Archive ffmpeg concurrency limit (%d) reached", _FFMPEG_MAX_CONCURRENT)
            return

        movflags = (
            "frag_keyframe+empty_moov+default_base_moof"
            if download
            else "frag_every_frame+empty_moov+default_base_moof"
        )
        threads, v_args = _download_video_encode_args(quality) if (download or quality != "main") else ("1", ["-c:v", "copy"])
        is_transcoding = quality != "main"
        in_flags = (
            ["-fflags", "+genpts+discardcorrupt"]
            if is_transcoding
            else ["-fflags", "nobuffer+genpts+discardcorrupt", "-probesize", "32768", "-analyzeduration", "0"]
        )
        proc = await asyncio.create_subprocess_exec(
            "ffmpeg", "-hide_banner", "-loglevel", "error",
            "-threads", threads,
            *in_flags,
            "-f", "h264", "-r", "25",
            "-i", "pipe:0",
            "-t", str(dur),
            *v_args, "-an",
            "-video_track_timescale", "90000",
            "-flush_packets", "1",
            "-movflags", movflags,
            "-f", "mp4", "pipe:1",
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
        )

        async def _feed_qv() -> None:
            assert proc is not None and proc.stdin is not None
            frames_written = 0
            max_frames = int(dur * 30) + 50
            try:
                for idx, rec in enumerate(recs):
                    if await should_stop() or frames_written >= max_frames:
                        break
                    seek_dt = max(start_dt, rec["start"]) if idx == 0 else rec["start"]
                    seg_end = min(end_dt, rec["end"])
                    if seek_dt >= seg_end:
                        continue

                    # The NVR serves exactly one clip per login session, so every
                    # recording segment gets its own control login + data socket.
                    for w in (conns.get("data"), conns.get("ctrl")):
                        if w is not None:
                            try:
                                w.close()
                            except Exception:
                                pass
                    conns["data"] = conns["ctrl"] = None
                    try:
                        _cr, ctrl_w, session_id = await _qv_login(host, user, plain_pass, timeout=5.0)
                        conns["ctrl"] = ctrl_w
                        data_reader, data_w = await asyncio.wait_for(
                            asyncio.open_connection(host, 34567), timeout=5.0
                        )
                        conns["data"] = data_w
                    except Exception as exc:
                        logger.debug("Tantos QV segment connect failed: %s", exc)
                        continue
                    f1_extra = bytearray(24)
                    struct.pack_into("<I", f1_extra, 0, session_id)
                    f1_extra[4] = 0x02
                    f1_extra[5] = 0x11
                    data_w.write(_qv_make_hdr(0xF1, 0, 0, 0, 0, bytes(f1_extra)))
                    await asyncio.wait_for(data_w.drain(), timeout=4.0)
                    await asyncio.sleep(0.02)

                    c2_extra = bytearray(24)
                    c2_extra[0] = 0x01  # single-channel playback (channel is identified by rec_id/file_idx)
                    struct.pack_into("<H", c2_extra, 1, seek_dt.year)
                    c2_extra[3] = seek_dt.month
                    c2_extra[4] = seek_dt.day
                    c2_extra[5] = seek_dt.hour
                    c2_extra[6] = seek_dt.minute
                    c2_extra[7] = seek_dt.second
                    struct.pack_into("<I", c2_extra, 9, rec["rec_id"])
                    # Keep bytes 14..15 zeroed: rec_id already encodes file_idx in its high 16 bits,
                    # and writing file_idx >= 512 into bytes 14..15 causes the NVR to return 0-byte EOF.
                    c2_extra[19] = 0x01
                    struct.pack_into("<I", c2_extra, 20, _qv_pack_time(rec["end"]))
                    ctrl_w.write(_qv_make_hdr(0xC2, 0, 0, 0, 0, bytes(c2_extra)))
                    await asyncio.wait_for(ctrl_w.drain(), timeout=4.0)

                    end_packed = _qv_pack_time(seg_end)
                    saw_video = False
                    while not await should_stop() and frames_written < max_frames:
                        try:
                            fh, fb = await _qv_recv_pkt(data_reader, timeout=(1.5 if saw_video else 5.0))
                        except (asyncio.TimeoutError, asyncio.IncompleteReadError, OSError):
                            break
                        if fh[:4] != b"\xbb\x11\xee\x00":
                            continue
                        if len(fb) == 0:
                            # End of segment marker from NVR
                            break
                        if len(fb) < 24:
                            continue
                        sm = fb[:4]
                        if sm not in (b"\x00\x00\x01\xe1", b"\x00\x00\x01\xe0"):
                            continue
                        # Wait for first I-frame before feeding ffmpeg
                        if not saw_video and sm != b"\x00\x00\x01\xe1":
                            continue
                        saw_video = True
                        sub_len = struct.unpack_from("<I", fb, 4)[0]
                        ts_packed = struct.unpack_from("<I", fb, 8)[0]
                        payload = fb[20 : 20 + sub_len]
                        if payload:
                            proc.stdin.write(payload)
                            await asyncio.wait_for(proc.stdin.drain(), timeout=8.0)
                            frames_written += 1
                        if ts_packed >= end_packed and frames_written > 10:
                            break
            except (BrokenPipeError, ConnectionResetError, asyncio.CancelledError):
                pass
            except Exception as exc:
                logger.debug("Tantos QV feeder ended: %s", exc)
            finally:
                try:
                    if proc and proc.stdin:
                        proc.stdin.close()
                except Exception:
                    pass

        feeder_task = asyncio.create_task(_feed_qv())
        assert proc.stdout is not None
        idle_ticks = 0
        while True:
            if await should_stop():
                break
            try:
                chunk = await asyncio.wait_for(proc.stdout.read(32768), timeout=0.6)
            except asyncio.TimeoutError:
                idle_ticks += 1
                if idle_ticks > 25 or proc.returncode is not None:
                    break
                continue
            if not chunk:
                break
            idle_ticks = 0
            yield chunk
    finally:
        # Kill ffmpeg synchronously FIRST so CancelledError / generator close never leaks a zombie
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
            except Exception:
                pass
        if feeder_task is not None and not feeder_task.done():
            feeder_task.cancel()
        for w in (conns.get("data"), conns.get("ctrl")):
            if w is not None:
                try:
                    w.close()
                except Exception:
                    pass
        if proc is not None and proc.returncode is None:
            try:
                await asyncio.wait_for(proc.wait(), timeout=1.0)
            except Exception:
                pass
        if sem_acquired:
            sem.release()


def _build_driver_generator(
    rec: Dict[str, Any],
    plain_pass: str,
    channel: int,
    start_dt: datetime,
    dur: int,
    quality: str = "sub",
    download: bool = False,
    request: Optional[Request] = None,
    cancel_ev: Optional[asyncio.Event] = None,
) -> AsyncGenerator[bytes, None]:
    driver = rec.get("archive_driver") or ""
    host = rec["host"]
    user = rec.get("username", "")
    rtsp_port = int(rec.get("rtsp_port", 554))

    if driver == "devline":
        if download and quality in ("720p", "480p", "360p"):
            raw = _stream_devline_mp4(host, user, plain_pass, channel, start_dt, dur, "main", request=request, cancel_ev=cancel_ev)
            return _transcode_mp4_stream(raw, quality, request=request, cancel_ev=cancel_ev)
        if download and quality == "sub":
            return _stream_devline_sub_or_transcode(host, user, plain_pass, channel, start_dt, dur, request=request, cancel_ev=cancel_ev)
        return _stream_devline_mp4(host, user, plain_pass, channel, start_dt, dur, quality, request=request, cancel_ev=cancel_ev)
    if driver == "altcam_longse":
        return _stream_altcam_mp4(host, user, plain_pass, channel, start_dt, dur, file_type=5, quality=quality, download=download, request=request, cancel_ev=cancel_ev)
    if driver == "tantos_qv":
        return _stream_tantos_qv_mp4(host, user, plain_pass, channel, start_dt, dur, quality=quality, download=download, request=request, cancel_ev=cancel_ev)
    if driver == "hikvision":
        end_dt = start_dt + timedelta(seconds=dur)
        u_enc = quote(user, safe="")
        p_enc = quote(plain_pass, safe="")
        st_s = start_dt.strftime("%Y%m%dT%H%M%SZ")
        en_s = end_dt.strftime("%Y%m%dT%H%M%SZ")
        rtsp_u = f"rtsp://{u_enc}:{p_enc}@{host}:{rtsp_port}/Streaming/tracks/{int(channel)}01?starttime={st_s}&endtime={en_s}"
        return _stream_rtsp_ffmpeg_mp4(rtsp_u, dur, quality=quality, download=download, request=request, cancel_ev=cancel_ev)
    if driver == "dahua":
        end_dt = start_dt + timedelta(seconds=dur)
        u_enc = quote(user, safe="")
        p_enc = quote(plain_pass, safe="")
        st_s = start_dt.strftime("%Y_%m_%d_%H_%M_%S")
        en_s = end_dt.strftime("%Y_%m_%d_%H_%M_%S")
        rtsp_u = f"rtsp://{u_enc}:{p_enc}@{host}:{rtsp_port}/cam/playback?channel={int(channel)}&starttime={st_s}&endtime={en_s}"
        return _stream_rtsp_ffmpeg_mp4(rtsp_u, dur, quality=quality, download=download, request=request, cancel_ev=cancel_ev)
    raise HTTPException(
        status_code=501,
        detail=f"Воспроизведение для драйвера «{driver}» пока поддерживается только частично",
    )


def build_archive_stream_response(
    rec: Dict[str, Any],
    plain_pass: str,
    camera_name: str,
    channel: int,
    start_str: str,
    duration_sec: int = 300,
    quality: str = "sub",
    download: bool = False,
    request: Optional[Request] = None,
    user_id: int = 0,
) -> StreamingResponse:
    driver = rec.get("archive_driver") or ""
    if rec.get("archive_support") not in ("full", "partial") or not driver:
        raise HTTPException(status_code=400, detail="Этот регистратор не поддерживает просмотр архива")

    start_dt = _parse_start_dt(start_str)
    dur = max(5, min(1800, int(duration_sec)))
    host = rec["host"]

    # For interactive playback (not download), cancel any previous playback stream for this user on this NVR
    cancel_ev: Optional[asyncio.Event] = None
    cancel_key: Optional[Tuple[str, int]] = None
    if not download:
        cancel_key = (host, int(user_id))
        prev = _ACTIVE_STREAM_CANCELS.get(cancel_key)
        if prev is not None:
            prev.set()
        cancel_ev = asyncio.Event()
        _ACTIVE_STREAM_CANCELS[cancel_key] = cancel_ev

    raw_gen = _build_driver_generator(
        rec,
        plain_pass,
        channel,
        start_dt,
        dur,
        quality=quality,
        download=download,
        request=request,
        cancel_ev=cancel_ev,
    )

    async def _managed_gen() -> AsyncGenerator[bytes, None]:
        try:
            async for chunk in raw_gen:
                yield chunk
        finally:
            try:
                await raw_gen.aclose()
            except Exception:
                pass
            if cancel_key is not None and _ACTIVE_STREAM_CANCELS.get(cancel_key) is cancel_ev:
                _ACTIVE_STREAM_CANCELS.pop(cancel_key, None)

    gen = _managed_gen()

    headers: Dict[str, str] = {"Cache-Control": "no-store"}
    if download:
        safe_cam = re.sub(r"[^a-zA-Z0-9а-яА-ЯёЁ_-]+", "_", camera_name or f"cam{channel}").strip("_") or "camera"
        stamp = start_dt.strftime("%Y-%m-%d_%H-%M-%S")
        fname = f"{safe_cam}_{stamp}.mp4"
        # Use ASCII fallback + UTF-8 filename* per RFC 5987
        ascii_fname = re.sub(r"[^a-zA-Z0-9._-]+", "_", fname)
        headers["Content-Disposition"] = f"attachment; filename=\"{ascii_fname}\"; filename*=UTF-8''{quote(fname)}"

    return StreamingResponse(gen, media_type="video/mp4", headers=headers)


# ---------- Multi-Camera Date-Range Archive Export Jobs (ZIP / MP4) ----------

_EXPORT_ROOT = os.path.join(tempfile.gettempdir(), "cctv_exports")
_EXPORT_TTL_SEC = 3600.0  # auto-delete completed exports after 1 hour
_EXPORT_MAX_BYTES = max(64, int(os.environ.get("MAX_ARCHIVE_EXPORT_MB", "4096"))) * 1024 * 1024
_EXPORT_JOBS: Dict[str, Dict[str, Any]] = {}


def _safe_fs_name(name: str, fallback: str = "camera") -> str:
    cleaned = re.sub(r"[^a-zA-Z0-9а-яА-ЯёЁ _-]+", "_", str(name or "")).strip(" ._-")
    return (cleaned[:64].strip(" ._-") or fallback)


def _fmt_sec_hms(sec: int, sep: str = "-") -> str:
    sec = max(0, min(86399, int(sec)))
    return f"{sec // 3600:02d}{sep}{(sec % 3600) // 60:02d}{sep}{sec % 60:02d}"


def _split_recorded_chunks(
    segments: List[Dict[str, Any]],
    day_start_sec: int,
    day_end_sec: int,
    chunk_sec: int,
) -> List[Tuple[int, int]]:
    """Intersect timeline segments with [day_start_sec, day_end_sec] and split into <= chunk_sec pieces."""
    clipped: List[Tuple[int, int]] = []
    for s in segments or []:
        st = max(day_start_sec, int(s.get("start", 0)))
        en = min(day_end_sec, int(s.get("end", 0)))
        if en - st >= 2:
            clipped.append((st, en))
    if not clipped:
        return []
    clipped.sort()
    merged: List[List[int]] = []
    for st, en in clipped:
        if merged and st <= merged[-1][1] + 5:
            merged[-1][1] = max(merged[-1][1], en)
        else:
            merged.append([st, en])

    out: List[Tuple[int, int]] = []
    step = max(60, min(1800, int(chunk_sec)))
    for st, en in merged:
        cur = st
        while cur < en:
            dur = min(step, en - cur)
            if dur >= 3:
                out.append((cur, dur))
            cur += dur
    return out


def cleanup_expired_export_jobs(force_all: bool = False) -> None:
    now = time.time()
    for jid in list(_EXPORT_JOBS.keys()):
        job = _EXPORT_JOBS.get(jid)
        if not job:
            continue
        done = job["status"] in ("ready", "empty", "failed", "cancelled")
        expired = done and (now - (job.get("finished_at") or job["created_at"]) > _EXPORT_TTL_SEC)
        stuck = (not done) and (now - job["created_at"] > 6 * 3600)
        if force_all or expired or stuck:
            if not done and job.get("cancel_ev"):
                job["cancel_ev"].set()
            if job.get("job_dir"):
                shutil.rmtree(job["job_dir"], ignore_errors=True)
            _EXPORT_JOBS.pop(jid, None)
    if force_all and os.path.isdir(_EXPORT_ROOT):
        shutil.rmtree(_EXPORT_ROOT, ignore_errors=True)


def _serialize_export_job(job: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "job_id": job["id"],
        "status": job["status"],
        "phase": job["phase"],
        "current_camera": job["current_camera"],
        "current_date": job["current_date"],
        "current_time": job["current_time"],
        "done_chunks": job["done_chunks"],
        "total_chunks": job["total_chunks"],
        "files_count": job["files_count"],
        "skipped_chunks": job["skipped_chunks"],
        "bytes_written": job["bytes_written"],
        "truncated": job["truncated"],
        "filename": job["filename"],
        "error": job["error"],
    }


async def _concat_mp4_files(
    part_paths: List[str],
    out_path: str,
    job_dir: str,
    cancel_ev: asyncio.Event,
) -> bool:
    """Losslessly merge/remux MP4 parts into a single seekable +faststart MP4 via ffmpeg -c copy."""
    if not part_paths:
        return False

    sem = _get_ffmpeg_sem()
    sem_acquired = False
    proc: Optional[asyncio.subprocess.Process] = None
    list_path = os.path.join(job_dir, f"concat_{uuid.uuid4().hex[:8]}.txt")
    try:
        try:
            await asyncio.wait_for(sem.acquire(), timeout=30.0)
            sem_acquired = True
        except asyncio.TimeoutError:
            return False

        if len(part_paths) == 1:
            cmd = [
                "ffmpeg", "-hide_banner", "-loglevel", "error",
                "-threads", "1",
                "-i", part_paths[0],
                "-c", "copy",
                "-movflags", "+faststart",
                "-y", out_path,
            ]
        else:
            with open(list_path, "w", encoding="utf-8") as lf:
                for p in part_paths:
                    safe_p = p.replace("'", "'\\''")
                    lf.write(f"file '{safe_p}'\n")
            cmd = [
                "ffmpeg", "-hide_banner", "-loglevel", "error",
                "-threads", "1",
                "-f", "concat", "-safe", "0",
                "-i", list_path,
                "-c", "copy",
                "-movflags", "+faststart",
                "-y", out_path,
            ]

        proc = await asyncio.create_subprocess_exec(
            *cmd,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
        )
        while proc.returncode is None:
            if cancel_ev.is_set():
                try:
                    proc.kill()
                except Exception:
                    pass
                return False
            try:
                await asyncio.wait_for(proc.wait(), timeout=0.5)
            except asyncio.TimeoutError:
                continue

        if proc.returncode == 0 and os.path.exists(out_path) and os.path.getsize(out_path) > 1024:
            return True
    except asyncio.CancelledError:
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
            except Exception:
                pass
        raise
    except Exception as exc:
        logger.debug("MP4 concat failed: %s", exc)
    finally:
        if proc is not None and proc.returncode is None:
            try:
                proc.kill()
                await asyncio.wait_for(proc.wait(), timeout=1.0)
            except Exception:
                pass
        if os.path.exists(list_path):
            try:
                os.remove(list_path)
            except OSError:
                pass
        if sem_acquired:
            sem.release()

    # For a single valid chunk (e.g. non-ffmpeg mock or non-standard header), keep it directly
    if len(part_paths) == 1 and os.path.exists(part_paths[0]) and os.path.getsize(part_paths[0]) > 1024:
        try:
            if os.path.exists(out_path):
                os.remove(out_path)
            os.replace(part_paths[0], out_path)
            return True
        except OSError:
            return False
    if os.path.exists(out_path):
        try:
            os.remove(out_path)
        except OSError:
            pass
    return False


async def _run_export_job(job: Dict[str, Any]) -> None:
    cancel_ev: asyncio.Event = job["cancel_ev"]
    job_dir: str = job["job_dir"]
    cameras_data: List[Dict[str, Any]] = job["cameras_data"]
    start_dt: datetime = job["start_dt"]
    end_dt: datetime = job["end_dt"]
    quality: str = job["quality"]
    merge_mode: str = job.get("merge_mode") or ("chunks" if job["chunk_minutes"] > 0 else "per_day")
    chunk_minutes: int = int(job.get("chunk_minutes") or 0)
    internal_step_sec: int = (
        max(300, min(1800, (chunk_minutes or 15) * 60))
        if merge_mode == "chunks"
        else 1200  # 20-min reliable NVR segments, merged losslessly afterward
    )

    os.makedirs(_EXPORT_ROOT, mode=0o700, exist_ok=True)
    os.makedirs(job_dir, mode=0o700, exist_ok=True)
    try:
        os.chmod(_EXPORT_ROOT, 0o700)
        os.chmod(job_dir, 0o700)
    except OSError:
        pass
    zf: Optional[zipfile.ZipFile] = None

    try:
        # Build unique safe folder names per camera
        name_counts: Dict[str, int] = {}
        for item in cameras_data:
            base = _safe_fs_name(item["cam"]["name"], f"cam_{item['cam']['id']}")
            name_counts[base] = name_counts.get(base, 0) + 1
        used_folders: Dict[str, int] = {}
        for item in cameras_data:
            base = _safe_fs_name(item["cam"]["name"], f"cam_{item['cam']['id']}")
            if name_counts[base] > 1:
                rec_part = _safe_fs_name(item["rec"].get("name", ""), "rec")
                folder = _safe_fs_name(f"{rec_part}_{base}", f"cam_{item['cam']['id']}")
            else:
                folder = base
            cnt = used_folders.get(folder, 0)
            used_folders[folder] = cnt + 1
            item["folder"] = f"{folder}_{cnt + 1}" if cnt > 0 else folder

        # Phase 1: Scan timelines for each camera and date in range
        job["phase"] = "scanning"
        all_days: List[date] = []
        cur_d = start_dt.date()
        end_d = end_dt.date()
        while cur_d <= end_d:
            all_days.append(cur_d)
            cur_d += timedelta(days=1)

        total_span_sec = (end_dt - start_dt).total_seconds()
        groups: List[Dict[str, Any]] = []
        total_segs = 0

        for item in cameras_data:
            if cancel_ev.is_set():
                break
            cam = item["cam"]
            rec = item["rec"]
            plain_pass = item["plain_pass"]
            job["current_camera"] = cam["name"]

            cam_segs_all: List[Tuple[date, int, int]] = []
            for d in all_days:
                if cancel_ev.is_set():
                    break
                job["current_date"] = d.isoformat()
                day_start_sec = (
                    start_dt.hour * 3600 + start_dt.minute * 60 + start_dt.second
                    if d == start_dt.date()
                    else 0
                )
                day_end_sec = (
                    end_dt.hour * 3600 + end_dt.minute * 60 + end_dt.second
                    if d == end_dt.date()
                    else 86400
                )
                if day_end_sec == 86399:
                    day_end_sec = 86400
                if day_end_sec <= day_start_sec:
                    continue
                tl_failed = False
                try:
                    tl = await get_archive_timeline(rec, plain_pass, int(cam["channel"]), d.isoformat())
                    segs = tl.get("segments") or []
                except Exception as exc:
                    logger.debug("Export timeline scan error cam=%s date=%s: %s", cam["id"], d, exc)
                    segs = []
                    tl_failed = True

                # Partial drivers (Hikvision/Dahua RTSP) may not expose a timeline API; also allow short direct export if timeline errored
                if not segs and (
                    (rec.get("archive_support") == "partial" and total_span_sec <= 6 * 3600)
                    or (tl_failed and total_span_sec <= 1800)
                ):
                    segs = [{"start": day_start_sec, "end": day_end_sec, "type": "continuous"}]

                chunks = _split_recorded_chunks(segs, day_start_sec, day_end_sec, internal_step_sec)
                if not chunks:
                    continue

                if merge_mode == "chunks":
                    for s_sec, dur_sec in chunks:
                        end_sec_label = min(86399, s_sec + dur_sec)
                        groups.append({
                            "item": item,
                            "segments": [(d, s_sec, dur_sec)],
                            "single_name": f"{item['folder']}_{d.isoformat()}_{_fmt_sec_hms(s_sec)}_{_fmt_sec_hms(end_sec_label)}.mp4",
                            "arcname": f"{item['folder']}/{d.isoformat()}/{_fmt_sec_hms(s_sec)}_{_fmt_sec_hms(end_sec_label)}.mp4",
                            "merge": False,
                        })
                        total_segs += 1
                elif merge_mode == "per_day":
                    is_full_day = (day_start_sec == 0 and day_end_sec >= 86399)
                    if is_full_day:
                        day_label = d.isoformat()
                    else:
                        day_label = f"{d.isoformat()}_{_fmt_sec_hms(day_start_sec)}_{_fmt_sec_hms(min(86399, day_end_sec))}"
                    groups.append({
                        "item": item,
                        "segments": [(d, s_sec, dur_sec) for s_sec, dur_sec in chunks],
                        "single_name": f"{item['folder']}_{day_label}.mp4",
                        "arcname": f"{item['folder']}/{day_label}.mp4",
                        "merge": True,
                    })
                    total_segs += len(chunks)
                else:  # per_camera
                    for s_sec, dur_sec in chunks:
                        cam_segs_all.append((d, s_sec, dur_sec))
                    total_segs += len(chunks)

                job["total_chunks"] = total_segs

            if merge_mode == "per_camera" and cam_segs_all:
                d1 = start_dt.strftime("%Y-%m-%d")
                d2 = end_dt.strftime("%Y-%m-%d")
                t1 = start_dt.strftime("%H-%M-%S")
                t2 = end_dt.strftime("%H-%M-%S")
                if d1 == d2:
                    period_label = d1 if (t1 == "00-00-00" and t2 >= "23-59-59") else f"{d1}_{t1}_{t2}"
                else:
                    period_label = f"{d1}_to_{d2}"
                groups.append({
                    "item": item,
                    "segments": cam_segs_all,
                    "single_name": f"{item['folder']}_{period_label}.mp4",
                    "arcname": f"{item['folder']}/{period_label}.mp4",
                    "merge": True,
                })

        if cancel_ev.is_set():
            job["status"] = "cancelled"
            return

        if not groups:
            job["status"] = "empty"
            job["error"] = "За выбранный период записей на указанных камерах не найдено"
            return

        # Phase 2: Stream segments, optionally merge losslessly per group, and package as MP4 or ZIP
        job["phase"] = "downloading"
        single_output = len(groups) == 1
        zip_path = os.path.join(job_dir, "archive_export.zip")
        completed_bytes = 0

        if not single_output:
            zf = zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_STORED, allowZip64=True)

        for g_idx, grp in enumerate(groups):
            if cancel_ev.is_set():
                break
            if completed_bytes >= _EXPORT_MAX_BYTES:
                job["truncated"] = True
                break

            item = grp["item"]
            cam = item["cam"]
            rec = item["rec"]
            plain_pass = item["plain_pass"]
            downloaded_parts: List[Tuple[str, date, int, int]] = []
            group_bytes = 0

            for seg_idx, (d, s_sec, dur_sec) in enumerate(grp["segments"]):
                if cancel_ev.is_set():
                    break
                if completed_bytes + group_bytes >= _EXPORT_MAX_BYTES:
                    job["truncated"] = True
                    break

                chunk_start_dt = datetime(d.year, d.month, d.day) + timedelta(seconds=s_sec)
                job["phase"] = "downloading"
                job["current_camera"] = cam["name"]
                job["current_date"] = d.isoformat()
                job["current_time"] = _fmt_sec_hms(s_sec, ":")

                part_path = os.path.join(job_dir, f"g{g_idx}_p{seg_idx}.mp4")
                chunk_bytes = 0
                try:
                    gen = _build_driver_generator(
                        rec,
                        plain_pass,
                        int(cam["channel"]),
                        chunk_start_dt,
                        dur_sec,
                        quality=quality,
                        download=True,
                        request=None,
                        cancel_ev=cancel_ev,
                    )

                    async def _write_chunk() -> None:
                        nonlocal chunk_bytes
                        try:
                            with open(part_path, "wb") as fp:
                                async for data in gen:
                                    if cancel_ev.is_set():
                                        break
                                    if data:
                                        fp.write(data)
                                        chunk_bytes += len(data)
                                        if completed_bytes + group_bytes + chunk_bytes >= _EXPORT_MAX_BYTES:
                                            job["truncated"] = True
                                            break
                        finally:
                            try:
                                await gen.aclose()
                            except Exception:
                                pass

                    per_chunk_timeout = max(180.0, float(dur_sec) * (3.0 if quality != "main" else 2.0))
                    await asyncio.wait_for(_write_chunk(), timeout=per_chunk_timeout)
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    logger.debug("Export chunk failed cam=%s %s: %s", cam["id"], chunk_start_dt, exc)

                if cancel_ev.is_set():
                    try:
                        if os.path.exists(part_path):
                            os.remove(part_path)
                    except OSError:
                        pass
                    break

                if chunk_bytes > 1024 and os.path.exists(part_path):
                    downloaded_parts.append((part_path, d, s_sec, dur_sec))
                    group_bytes += chunk_bytes
                    job["bytes_written"] = completed_bytes + group_bytes
                else:
                    try:
                        if os.path.exists(part_path):
                            os.remove(part_path)
                    except OSError:
                        pass
                    job["skipped_chunks"] += 1

                job["done_chunks"] += 1

            if cancel_ev.is_set():
                for p, _, _, _ in downloaded_parts:
                    try:
                        os.remove(p)
                    except OSError:
                        pass
                break

            if not downloaded_parts:
                continue

            # Finalize group: remux/merge into a clean seekable +faststart MP4
            final_mp4_path = os.path.join(job_dir, f"out_{g_idx}.mp4")
            job["phase"] = "merging"
            job["current_camera"] = cam["name"]
            merged_ok = await _concat_mp4_files(
                [p for p, _, _, _ in downloaded_parts],
                final_mp4_path,
                job_dir,
                cancel_ev,
            )

            if cancel_ev.is_set():
                for p, _, _, _ in downloaded_parts:
                    if os.path.exists(p):
                        try:
                            os.remove(p)
                        except OSError:
                            pass
                if os.path.exists(final_mp4_path):
                    try:
                        os.remove(final_mp4_path)
                    except OSError:
                        pass
                break

            if merged_ok and os.path.exists(final_mp4_path):
                # Clean up raw parts right away
                for p, _, _, _ in downloaded_parts:
                    if os.path.exists(p):
                        try:
                            os.remove(p)
                        except OSError:
                            pass
                fsize = os.path.getsize(final_mp4_path)
                if single_output:
                    job["files_count"] = 1
                    completed_bytes = fsize
                    job["bytes_written"] = completed_bytes
                    job["file_path"] = final_mp4_path
                    job["media_type"] = "video/mp4"
                    job["filename"] = grp["single_name"]
                else:
                    assert zf is not None
                    await asyncio.to_thread(zf.write, final_mp4_path, grp["arcname"])
                    try:
                        os.remove(final_mp4_path)
                    except OSError:
                        pass
                    job["files_count"] += 1
                    completed_bytes += fsize
                    job["bytes_written"] = completed_bytes
            else:
                # Fallback if ffmpeg concat couldn't merge parts (e.g. codec/resolution changed mid-day):
                # package parts inside ZIP so footage is never lost
                if zf is None:
                    zf = zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_STORED, allowZip64=True)
                    single_output = False
                for p, pd, ps, pdur in downloaded_parts:
                    if os.path.exists(p):
                        fsize = os.path.getsize(p)
                        pend = min(86399, ps + pdur)
                        p_arc = f"{item['folder']}/{pd.isoformat()}/{_fmt_sec_hms(ps)}_{_fmt_sec_hms(pend)}.mp4"
                        await asyncio.to_thread(zf.write, p, p_arc)
                        try:
                            os.remove(p)
                        except OSError:
                            pass
                        job["files_count"] += 1
                        completed_bytes += fsize
                        job["bytes_written"] = completed_bytes

        if zf is not None:
            zf.close()
            zf = None

        if cancel_ev.is_set():
            job["status"] = "cancelled"
            return

        if job["files_count"] == 0:
            job["status"] = "empty"
            job["error"] = "Не удалось скачать ни одного видеофрагмента за выбранный период"
            return

        if not single_output:
            d1 = start_dt.strftime("%Y-%m-%d")
            d2 = end_dt.strftime("%Y-%m-%d")
            date_part = d1 if d1 == d2 else f"{d1}_to_{d2}"
            cam_part = cameras_data[0]["folder"] if len(cameras_data) == 1 else f"{len(cameras_data)}_cameras"
            job["file_path"] = zip_path
            job["media_type"] = "application/zip"
            job["filename"] = f"archive_{cam_part}_{date_part}.zip"

        job["status"] = "ready"
        job["phase"] = "done"
    except asyncio.CancelledError:
        job["status"] = "cancelled"
    except Exception as exc:
        safe_err = mask_rtsp_url(str(exc))
        logger.warning("Archive export job %s failed: %s", job["id"], safe_err)
        job["status"] = "failed"
        job["error"] = safe_err
    finally:
        if zf is not None:
            try:
                zf.close()
            except Exception:
                pass
        # Scrub plaintext recorder credentials from RAM as soon as the job ends
        job["cameras_data"] = []
        job["finished_at"] = time.time()
        if job["status"] != "ready":
            shutil.rmtree(job_dir, ignore_errors=True)


def start_export_job(
    user_id: int,
    cameras_data: List[Dict[str, Any]],
    start_dt: datetime,
    end_dt: datetime,
    quality: str = "main",
    chunk_minutes: int = 0,
    merge_mode: str = "per_day",
) -> Dict[str, Any]:
    cleanup_expired_export_jobs(force_all=False)
    active_for_user = sum(
        1 for j in _EXPORT_JOBS.values() if j["user_id"] == user_id and j["status"] == "running"
    )
    if active_for_user >= 2:
        raise HTTPException(
            status_code=429,
            detail="У вас уже запущено 2 выгрузки архива. Дождитесь завершения или отмените текущую.",
        )

    eff_mode = merge_mode if merge_mode in ("per_day", "per_camera", "chunks") else "per_day"
    if eff_mode == "chunks" and chunk_minutes <= 0:
        chunk_minutes = 15

    job_id = uuid.uuid4().hex[:16]
    job_dir = os.path.join(_EXPORT_ROOT, job_id)
    job: Dict[str, Any] = {
        "id": job_id,
        "user_id": user_id,
        "status": "running",
        "phase": "scanning",
        "current_camera": "",
        "current_date": "",
        "current_time": "",
        "done_chunks": 0,
        "total_chunks": 0,
        "files_count": 0,
        "skipped_chunks": 0,
        "bytes_written": 0,
        "truncated": False,
        "filename": "",
        "file_path": "",
        "media_type": "application/zip",
        "error": "",
        "created_at": time.time(),
        "finished_at": None,
        "cancel_ev": asyncio.Event(),
        "job_dir": job_dir,
        "camera_ids": [int(item["cam"]["id"]) for item in cameras_data if isinstance(item.get("cam"), dict) and item["cam"].get("id") is not None],
        "cameras_data": cameras_data,
        "start_dt": start_dt,
        "end_dt": end_dt,
        "quality": quality,
        "chunk_minutes": chunk_minutes,
        "merge_mode": eff_mode,
        "task": None,
    }
    _EXPORT_JOBS[job_id] = job
    job["task"] = asyncio.create_task(_run_export_job(job))
    return _serialize_export_job(job)


def _get_authorized_export_job(job_id: str, user: Dict[str, Any]) -> Dict[str, Any]:
    cleanup_expired_export_jobs(force_all=False)
    job = _EXPORT_JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Задача экспорта не найдена или истекла")
    if user.get("role") != "admin" and job["user_id"] != user["id"]:
        raise HTTPException(status_code=403, detail="Нет доступа к этой выгрузке")
    return job


def get_export_job_status(job_id: str, user: Dict[str, Any]) -> Dict[str, Any]:
    return _serialize_export_job(_get_authorized_export_job(job_id, user))


def get_export_job_file(job_id: str, user: Dict[str, Any]) -> Tuple[str, str, str, List[int]]:
    job = _get_authorized_export_job(job_id, user)
    if job["status"] != "ready" or not job["file_path"] or not os.path.exists(job["file_path"]):
        raise HTTPException(status_code=400, detail="Файл экспорта ещё не готов")
    # Refresh TTL on download so an active transfer never expires mid-stream
    job["finished_at"] = time.time()
    return job["file_path"], job["filename"], job["media_type"], list(job.get("camera_ids") or [])


def build_day_events_from_segments(segments: List[Dict[str, Any]], max_events: int = 200) -> List[Dict[str, Any]]:
    """
    Build clean Frigate-style event intervals strictly from what the recorder itself reported (newest first).
    Prefers explicit recorder event types ('motion', 'alarm', 'smart'); on recorders that only expose
    short clip intervals (e.g. Tantos motion clips <= 10 min), uses those native clips.
    """
    if not segments:
        return []
    native_events = [s for s in segments if s.get("type") in ("motion", "alarm", "smart")]
    if native_events:
        source = native_events
    else:
        short_clips = [s for s in segments if (int(s["end"]) - int(s["start"])) <= 600]
        if short_clips:
            source = [{"start": s["start"], "end": s["end"], "type": "motion"} for s in short_clips]
        else:
            source = [{"start": s["start"], "end": s["end"], "type": "recording"} for s in segments]

    type_prio = {"smart": 3, "alarm": 2, "motion": 1, "recording": 0}
    ordered = sorted(source, key=lambda x: (int(x["start"]), int(x["end"])))
    merged: List[Dict[str, Any]] = []
    for s in ordered:
        st = max(0, min(86399, int(s["start"])))
        en = max(st + 1, min(86400, int(s["end"])))
        tp = s.get("type") or "motion"
        if merged and st <= merged[-1]["end"] + 10 and (en - merged[-1]["start"]) <= 300:
            merged[-1]["end"] = max(merged[-1]["end"], en)
            if type_prio.get(tp, 0) > type_prio.get(merged[-1]["type"], 0):
                merged[-1]["type"] = tp
        else:
            merged.append({"start": st, "end": en, "type": tp})

    merged.reverse()
    return merged[:max_events]


_EVENT_EXTRACT_SEM: Optional[asyncio.Semaphore] = None


def _get_event_extract_sem() -> asyncio.Semaphore:
    global _EVENT_EXTRACT_SEM
    if _EVENT_EXTRACT_SEM is None:
        _EVENT_EXTRACT_SEM = asyncio.Semaphore(2)
    return _EVENT_EXTRACT_SEM


async def extract_archive_event_thumb(
    rec: Dict[str, Any],
    plain_pass: str,
    channel: int,
    date_str: str,
    start_sec: int,
    end_sec: int,
) -> Optional[bytes]:
    """Extract 1 representative JPEG thumbnail (480px wide) directly from the recorder for an archive event."""
    driver = rec.get("archive_driver") or ""
    if rec.get("archive_support") not in ("full", "partial") or not driver:
        return None
    try:
        d = date.fromisoformat(date_str)
    except ValueError:
        return None

    st_sec = max(0, min(86398, int(start_sec)))
    en_sec = max(st_sec + 1, min(86400, int(end_sec)))
    dur = en_sec - st_sec
    base_dt = datetime(d.year, d.month, d.day)
    # Grab thumbnail slightly inside the event (2s in for >=6s events) so the triggering subject is visible
    snap_offset = min(2, max(0, dur // 3)) if dur >= 4 else 0
    snap_sec = min(86399, st_sec + snap_offset)

    sem = _get_event_extract_sem()
    async with sem:
        # Fast native JPEG snapshot on DevLine (:9786/cameras/{ch0}/image?time=...)
        if driver == "devline":
            ch0 = max(0, int(channel) - 1)
            host = rec["host"]
            user = rec.get("username", "")
            client = _get_http_client()
            ts = (base_dt + timedelta(seconds=snap_sec)).strftime("%Y-%m-%dT%H:%M:%S")
            url = f"http://{host}:9786/cameras/{ch0}/image?time={ts}&width=480"
            try:
                r = await client.get(url, auth=(user, plain_pass), timeout=5.0)
                if r.status_code == 200 and r.content and r.content[:2] == b"\xff\xd8":
                    return r.content
            except Exception:
                return None
            return None

        # Grab single keyframe from recorder playback stream via lightweight ffmpeg
        clip_dur = min(6, max(4, dur - snap_offset))
        start_dt = base_dt + timedelta(seconds=snap_sec)
        local_cancel = asyncio.Event()
        gen = _build_driver_generator(
            rec,
            plain_pass,
            int(channel),
            start_dt,
            clip_dur,
            quality="main",
            download=False,
            request=None,
            cancel_ev=local_cancel,
        )
        proc: Optional[asyncio.subprocess.Process] = None
        feeder_task: Optional[asyncio.Task] = None
        thumb: Optional[bytes] = None
        try:
            proc = await asyncio.create_subprocess_exec(
                "ffmpeg", "-hide_banner", "-loglevel", "error",
                "-threads", "1",
                "-i", "pipe:0",
                "-vf", "scale=480:-2",
                "-vframes", "1",
                "-q:v", "5",
                "-f", "image2pipe", "-vcodec", "mjpeg", "pipe:1",
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.DEVNULL,
            )

            async def _feed() -> None:
                assert proc is not None and proc.stdin is not None
                try:
                    async for ch in gen:
                        if local_cancel.is_set() or proc.returncode is not None:
                            break
                        if ch:
                            proc.stdin.write(ch)
                            await proc.stdin.drain()
                except (BrokenPipeError, ConnectionResetError, asyncio.CancelledError):
                    pass
                except Exception:
                    pass
                finally:
                    try:
                        proc.stdin.close()
                    except Exception:
                        pass
                    try:
                        await gen.aclose()
                    except Exception:
                        pass

            feeder_task = asyncio.create_task(_feed())
            assert proc.stdout is not None
            buf = bytearray()
            deadline = time.monotonic() + 7.0
            while thumb is None:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    break
                try:
                    chunk = await asyncio.wait_for(proc.stdout.read(32768), timeout=min(rem, 4.0))
                except asyncio.TimeoutError:
                    break
                if not chunk:
                    break
                buf.extend(chunk)
                soi = buf.find(b"\xff\xd8")
                if soi != -1:
                    eoi = buf.find(b"\xff\xd9", soi + 2)
                    if eoi != -1:
                        thumb = bytes(buf[soi : eoi + 2])
                        break
        except Exception as exc:
            logger.debug("Event thumbnail extraction failed cam_ch=%s %s: %s", channel, date_str, exc)
        finally:
            local_cancel.set()
            if proc is not None and proc.returncode is None:
                try:
                    proc.kill()
                except Exception:
                    pass
            if feeder_task is not None:
                if not feeder_task.done():
                    feeder_task.cancel()
                try:
                    await asyncio.wait_for(feeder_task, timeout=1.5)
                except Exception:
                    pass
            if proc is not None and proc.returncode is None:
                try:
                    await asyncio.wait_for(proc.wait(), timeout=1.5)
                except Exception:
                    pass
        return thumb


def cancel_export_job(job_id: str, user: Dict[str, Any]) -> Dict[str, Any]:
    job = _get_authorized_export_job(job_id, user)
    job["cancel_ev"].set()
    task = job.get("task")
    if task and not task.done():
        task.cancel()
        if job["status"] == "running":
            job["status"] = "cancelled"
            job["finished_at"] = time.time()
    else:
        if job["status"] == "running":
            job["status"] = "cancelled"
            job["finished_at"] = time.time()
        shutil.rmtree(job["job_dir"], ignore_errors=True)
    return _serialize_export_job(job)
