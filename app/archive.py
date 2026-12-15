import asyncio
import base64
import calendar
import hashlib
import json
import logging
import re
import struct
import time
import uuid
from datetime import date, datetime, timedelta, timezone
from typing import Any, AsyncGenerator, Dict, List, Optional, Tuple
from urllib.parse import quote

import httpx
import websockets
from fastapi import HTTPException, Request
from fastapi.responses import StreamingResponse

logger = logging.getLogger("cctv.archive")

# Track active playback cancel events per (host, user_id) so rapid timeline scrubbing
# immediately tears down the previous NVR WebSocket & ffmpeg process before opening a new one.
_ACTIVE_STREAM_CANCELS: Dict[Tuple[str, int], asyncio.Event] = {}

# Suppress httpx INFO logging so URLs with credentials never leak into logs
logging.getLogger("httpx").setLevel(logging.WARNING)
logging.getLogger("httpcore").setLevel(logging.WARNING)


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

    async with httpx.AsyncClient(timeout=5.0) as client:
        r1 = await client.post(
            f"http://{host}/api/session/login-capabilities",
            json={"action": "get", "data": {"username": username}},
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
    async with httpx.AsyncClient(timeout=6.0) as client:
        r = await client.post(f"http://{host}{path}", headers={"Cookie": cookie}, json=payload)
        j = r.json()
        # Retry once with fresh session if expired
        if j.get("code") != 0:
            cookie, _ = await _altcam_login(host, username, password, force_new=True)
            r = await client.post(f"http://{host}{path}", headers={"Cookie": cookie}, json=payload)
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

    last_day = calendar.monthrange(year, month)[1]
    next_y, next_m = (year + 1, 1) if month == 12 else (year, month + 1)

    if driver == "devline":
        ch0 = max(0, int(channel) - 1)
        async with httpx.AsyncClient(timeout=6.0) as c:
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
                )
                if r.status_code == 200:
                    tl = (r.json().get("result") or {}).get("timeline")
                    if isinstance(tl, list):
                        days = [i + 1 for i, v in enumerate(tl[:last_day]) if v]
                        if days or stream_name == "video":
                            return days
        return []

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
        return sorted(found_days)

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
        return sorted(found_days)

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
        return sorted(found_days)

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

    segments: List[Dict[str, Any]] = []

    if driver == "devline":
        ch0 = max(0, int(channel) - 1)
        async with httpx.AsyncClient(timeout=8.0) as c:
            r = await c.post(
                f"http://{host}:9786/rpc",
                json={
                    "method": "archive.get_frames_timeline",
                    "version": 12,
                    "params": {
                        "channel": ch0,
                        "stream": "video",
                        "start_time": [d.year, d.month, d.day],
                        "end_time": [next_d.year, next_d.month, next_d.day],
                        "unit_len": 60,
                    },
                },
                auth=(user, plain_pass),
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

    elif driver == "altcam_longse":
        ch0 = max(0, int(channel) - 1)
        day_start = int(datetime(d.year, d.month, d.day, 0, 0, 0, tzinfo=timezone.utc).timestamp())
        day_end = day_start + 86399
        for ft, seg_type in ((5, "continuous"), (2, "motion")):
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
                    segments.append({"start": st, "end": en, "type": seg_type})
            except Exception:
                continue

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
                pat = re.compile(
                    r"<startTime>(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})[^<]*</startTime>\s*"
                    r"<endTime>(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2}):(\d{2})[^<]*</endTime>",
                    re.S,
                )
                for m in pat.finditer(r.text):
                    s_sec = int(m.group(2)) * 3600 + int(m.group(3)) * 60 + int(m.group(4))
                    e_sec = int(m.group(6)) * 3600 + int(m.group(7)) * 60 + int(m.group(8))
                    if m.group(1) != d.isoformat():
                        s_sec = 0
                    if m.group(5) != d.isoformat():
                        e_sec = 86400
                    segments.append({"start": s_sec, "end": e_sec, "type": "continuous"})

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
                    for line in rn.text.splitlines():
                        ms = re.match(r"items\[(\d+)\]\.StartTime=(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d{2}):(\d{2})", line)
                        if ms:
                            starts[ms.group(1)] = (ms.group(2), int(ms.group(3)) * 3600 + int(ms.group(4)) * 60 + int(ms.group(5)))
                        me = re.match(r"items\[(\d+)\]\.EndTime=(\d{4}-\d{2}-\d{2})\s+(\d{2}):(\d{2}):(\d{2})", line)
                        if me:
                            ends[me.group(1)] = (me.group(2), int(me.group(3)) * 3600 + int(me.group(4)) * 60 + int(me.group(5)))
                    for idx, (sd, ss) in starts.items():
                        if idx in ends:
                            ed, es = ends[idx]
                            if sd != d.isoformat():
                                ss = 0
                            if ed != d.isoformat():
                                es = 86400
                            segments.append({"start": ss, "end": es, "type": "continuous"})
                finally:
                    try:
                        await c.get(f"http://{host}/cgi-bin/mediaFileFind.cgi?action=close&object={obj}", auth=auth)
                        await c.get(f"http://{host}/cgi-bin/mediaFileFind.cgi?action=destroy&object={obj}", auth=auth)
                    except Exception:
                        pass

    return {
        "date": d.isoformat(),
        "driver": driver,
        "segments": _merge_segments(segments),
    }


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
) -> AsyncGenerator[bytes, None]:
    ch0 = max(0, int(channel) - 1)
    stream_name = "main" if quality == "main" else "sub"
    time_param = start_dt.strftime("%Y-%m-%dT%H:%M:%S")
    dur_param = _fmt_hms(duration_sec)

    async with httpx.AsyncClient(timeout=httpx.Timeout(connect=5.0, read=25.0, write=5.0, pool=5.0)) as client:
        for st in ([stream_name, "main"] if stream_name != "main" else ["main"]):
            url = f"http://{host}:9786/cameras/{ch0}/streaming/{st}.mp4?time={time_param}&duration={dur_param}&audio=1"
            try:
                async with client.stream("GET", url, auth=(user, plain_pass)) as resp:
                    if resp.status_code != 200:
                        continue
                    got_any = False
                    async for chunk in resp.aiter_bytes(chunk_size=32768):
                        if (cancel_ev and cancel_ev.is_set()) or (request and await request.is_disconnected()):
                            return
                        if chunk:
                            got_any = True
                            yield chunk
                    if got_any:
                        return
            except Exception as exc:
                logger.debug("DevLine archive stream error (%s): %s", st, exc)
                continue


async def _stream_altcam_mp4(
    host: str,
    user: str,
    plain_pass: str,
    channel: int,
    start_dt: datetime,
    duration_sec: int,
    file_type: int = 5,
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

    async def should_stop() -> bool:
        if cancel_ev and cancel_ev.is_set():
            return True
        if request and await request.is_disconnected():
            return True
        return False

    try:
        # Try cached session first; if AltCam rejects playback with non-zero code, relogin once
        first_payload: Optional[bytes] = None
        fps = 25
        is_hevc = False

        for attempt in range(2):
            if await should_stop():
                return
            if attempt == 1:
                if ws_conn is not None:
                    try:
                        await ws_conn.close()
                    except Exception:
                        pass
                    ws_conn = None
                _, sid = await _altcam_login(host, user, plain_pass, force_new=True)

            ws_conn = await websockets.connect(f"ws://{host}:80/playback", max_size=16 * 1024 * 1024, open_timeout=6.0)
            await ws_conn.send(
                json.dumps(
                    {
                        "action": "play",
                        "data": {
                            "channel": ch0,
                            "streamNo": 0,
                            "fileType": int(file_type),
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

        if not first_payload or await should_stop():
            return

        movflags = (
            "frag_keyframe+empty_moov+default_base_moof"
            if download
            else "frag_every_frame+empty_moov+default_base_moof"
        )
        if is_hevc:
            cmd = [
                "ffmpeg", "-hide_banner", "-loglevel", "error",
                "-fflags", "+genpts",
                "-f", "hevc", "-r", str(fps), "-i", "pipe:0",
                "-c:v", "libx264", "-preset", "ultrafast", "-crf", "25", "-pix_fmt", "yuv420p",
                "-flush_packets", "1",
                "-movflags", movflags,
                "-f", "mp4", "pipe:1",
            ]
        else:
            cmd = [
                "ffmpeg", "-hide_banner", "-loglevel", "error",
                "-fflags", "+genpts",
                "-f", "h264", "-r", str(fps), "-i", "pipe:0",
                "-c:v", "copy",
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
                await proc.stdin.drain()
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
                            await proc.stdin.drain()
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


async def _stream_rtsp_ffmpeg_mp4(
    rtsp_url: str,
    duration_sec: int,
    download: bool = False,
    request: Optional[Request] = None,
    cancel_ev: Optional[asyncio.Event] = None,
) -> AsyncGenerator[bytes, None]:
    movflags = (
        "frag_keyframe+empty_moov+default_base_moof"
        if download
        else "frag_every_frame+empty_moov+default_base_moof"
    )
    proc = await asyncio.create_subprocess_exec(
        "ffmpeg", "-hide_banner", "-loglevel", "error",
        "-rtsp_transport", "tcp",
        "-i", rtsp_url,
        "-t", str(max(5, min(1800, int(duration_sec)))),
        "-c:v", "copy", "-an",
        "-flush_packets", "1",
        "-movflags", movflags,
        "-f", "mp4", "pipe:1",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        assert proc.stdout is not None
        while True:
            if (cancel_ev and cancel_ev.is_set()) or (request and await request.is_disconnected()):
                break
            try:
                chunk = await asyncio.wait_for(proc.stdout.read(32768), timeout=0.6)
            except asyncio.TimeoutError:
                if proc.returncode is not None:
                    break
                continue
            if not chunk:
                break
            yield chunk
    finally:
        if proc.returncode is None:
            try:
                proc.kill()
            except Exception:
                pass
            try:
                await asyncio.wait_for(proc.wait(), timeout=2.0)
            except Exception:
                pass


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
    user = rec.get("username", "")
    rtsp_port = int(rec.get("rtsp_port", 554))

    # For interactive playback (not download), cancel any previous playback stream for this user on this NVR
    cancel_ev: Optional[asyncio.Event] = None
    if not download:
        key = (host, int(user_id))
        prev = _ACTIVE_STREAM_CANCELS.get(key)
        if prev is not None:
            prev.set()
        cancel_ev = asyncio.Event()
        _ACTIVE_STREAM_CANCELS[key] = cancel_ev

    if driver == "devline":
        gen = _stream_devline_mp4(host, user, plain_pass, channel, start_dt, dur, quality, request=request, cancel_ev=cancel_ev)
    elif driver == "altcam_longse":
        gen = _stream_altcam_mp4(host, user, plain_pass, channel, start_dt, dur, file_type=5, download=download, request=request, cancel_ev=cancel_ev)
    elif driver == "hikvision":
        end_dt = start_dt + timedelta(seconds=dur)
        u_enc = quote(user, safe="")
        p_enc = quote(plain_pass, safe="")
        st_s = start_dt.strftime("%Y%m%dT%H%M%SZ")
        en_s = end_dt.strftime("%Y%m%dT%H%M%SZ")
        rtsp_u = f"rtsp://{u_enc}:{p_enc}@{host}:{rtsp_port}/Streaming/tracks/{int(channel)}01?starttime={st_s}&endtime={en_s}"
        gen = _stream_rtsp_ffmpeg_mp4(rtsp_u, dur, download=download, request=request, cancel_ev=cancel_ev)
    elif driver == "dahua":
        end_dt = start_dt + timedelta(seconds=dur)
        u_enc = quote(user, safe="")
        p_enc = quote(plain_pass, safe="")
        st_s = start_dt.strftime("%Y_%m_%d_%H_%M_%S")
        en_s = end_dt.strftime("%Y_%m_%d_%H_%M_%S")
        rtsp_u = f"rtsp://{u_enc}:{p_enc}@{host}:{rtsp_port}/cam/playback?channel={int(channel)}&starttime={st_s}&endtime={en_s}"
        gen = _stream_rtsp_ffmpeg_mp4(rtsp_u, dur, download=download, request=request, cancel_ev=cancel_ev)
    else:
        raise HTTPException(
            status_code=501,
            detail=f"Воспроизведение для драйвера «{driver}» пока поддерживается только частично",
        )

    headers: Dict[str, str] = {"Cache-Control": "no-store"}
    if download:
        safe_cam = re.sub(r"[^a-zA-Z0-9а-яА-ЯёЁ_-]+", "_", camera_name or f"cam{channel}").strip("_") or "camera"
        stamp = start_dt.strftime("%Y-%m-%d_%H-%M-%S")
        fname = f"{safe_cam}_{stamp}.mp4"
        # Use ASCII fallback + UTF-8 filename* per RFC 5987
        ascii_fname = re.sub(r"[^a-zA-Z0-9._-]+", "_", fname)
        headers["Content-Disposition"] = f"attachment; filename=\"{ascii_fname}\"; filename*=UTF-8''{quote(fname)}"

    return StreamingResponse(gen, media_type="video/mp4", headers=headers)
