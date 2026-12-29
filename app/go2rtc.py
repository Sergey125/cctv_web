import asyncio
import ipaddress
import logging
import os
import re
import socket
from typing import Dict, Optional
from urllib.parse import urlparse

import httpx

from db import decrypt_secret, get_db

logger = logging.getLogger("cctv.go2rtc")
logging.getLogger("httpx").setLevel(logging.WARNING)

GO2RTC_URL = os.environ.get("GO2RTC_URL", "http://go2rtc:1984").rstrip("/")
_SYNC_LOCK: Optional[asyncio.Lock] = None


def _get_sync_lock() -> asyncio.Lock:
    global _SYNC_LOCK
    if _SYNC_LOCK is None:
        _SYNC_LOCK = asyncio.Lock()
    return _SYNC_LOCK

_FORBIDDEN_GO2RTC_RE = re.compile(r"[\r\n\x00`|;$]|(^|[,\s])(exec|echo|expr|file|bubble):", re.I)
_NUMERIC_OR_OCTAL_IP_RE = re.compile(r"^(?:0x[0-9a-f]+|\d+|0[0-7]+\..*)$", re.I)
_BLOCKED_INTERNAL_HOSTS = frozenset({
    "localhost",
    "go2rtc",
    "cctv-go2rtc",
    "cctv-web",
    "metadata",
    "metadata.google.internal",
    "metadata.goog",
})


def _is_blocked_ip_obj(ip: object) -> bool:
    if getattr(ip, "ipv4_mapped", None) is not None:
        ip = ip.ipv4_mapped  # type: ignore[assignment]
    return bool(
        getattr(ip, "is_loopback", False)
        or getattr(ip, "is_link_local", False)
        or getattr(ip, "is_unspecified", False)
        or getattr(ip, "is_multicast", False)
    )


def _resolve_go2rtc_ips() -> set:
    ips = set()
    try:
        g_host = urlparse(GO2RTC_URL).hostname
        if g_host:
            for info in socket.getaddrinfo(g_host, None, type=socket.SOCK_STREAM):
                ips.add(info[4][0])
    except OSError:
        pass
    return ips


def _is_blocked_ssrf_hostname(hostname: str, go2rtc_ips: Optional[set] = None) -> bool:
    h = (hostname or "").strip().strip("[]").rstrip(".").lower()
    if not h:
        return True
    if h in _BLOCKED_INTERNAL_HOSTS or h.endswith(".localhost"):
        return True
    if _NUMERIC_OR_OCTAL_IP_RE.match(h):
        return True
    try:
        ip = ipaddress.ip_address(h)
        return _is_blocked_ip_obj(ip)
    except ValueError:
        pass
    # Defense-in-depth: also reject hostnames whose DNS resolves to loopback/link-local or go2rtc IP
    try:
        resolved_go2rtc = _resolve_go2rtc_ips() if go2rtc_ips is None else go2rtc_ips
        for info in socket.getaddrinfo(h, None, type=socket.SOCK_STREAM):
            raw_ip = info[4][0]
            if raw_ip in resolved_go2rtc:
                return True
            try:
                if _is_blocked_ip_obj(ipaddress.ip_address(raw_ip)):
                    return True
            except ValueError:
                pass
    except OSError:
        pass
    return False


def is_safe_go2rtc_source(url: str, go2rtc_ips: Optional[set] = None) -> bool:
    """Defense-in-depth validator ensuring no command injection or internal SSRF source reaches go2rtc."""
    cleaned = (url or "").strip()
    if not cleaned or len(cleaned) > 2048 or _FORBIDDEN_GO2RTC_RE.search(cleaned):
        return False
    is_ffmpeg = cleaned.lower().startswith("ffmpeg:")
    check = cleaned[len("ffmpeg:"):] if is_ffmpeg else cleaned
    if not check.lower().startswith(("rtsp://", "rtsps://", "rtmp://", "http://", "https://")):
        return False
    if is_ffmpeg and "#" in cleaned:
        frag = cleaned.split("#", 1)[1]
        if any(bad in frag for bad in ("input=", "raw=", "`", "$(", ";", "|", "\n", "\r")):
            return False
    base_url = check.split("#", 1)[0] if is_ffmpeg else check
    try:
        parsed = urlparse(base_url)
    except Exception:
        return False
    if not parsed.hostname or _is_blocked_ssrf_hostname(parsed.hostname, go2rtc_ips=go2rtc_ips):
        return False
    return True


def go2rtc_ws_url(stream_name: str) -> str:
    ws_base = GO2RTC_URL.replace("https://", "wss://").replace("http://", "ws://")
    return f"{ws_base}/api/ws?src={stream_name}"


def stream_name_for(camera_id: int, quality: str = "main") -> str:
    if quality == "sub":
        return f"cam_{camera_id}_sub"
    return f"cam_{camera_id}"


def _existing_producer_urls(stream_info: object) -> list:
    if not isinstance(stream_info, dict):
        return []
    producers = stream_info.get("producers")
    if not isinstance(producers, list):
        return []
    return [p.get("url") for p in producers if isinstance(p, dict) and p.get("url") is not None]


async def sync_all_streams(retries: int = 1, force: bool = False) -> None:
    """Synchronize all enabled cameras from SQLite into go2rtc.

    Serialized via _SYNC_LOCK so concurrent admin updates never race DELETE/PUT in go2rtc.
    By default (force=False), only added, removed, or changed streams are modified
    so active live viewers on untouched cameras are not disconnected.
    """
    async with _get_sync_lock():
        await _sync_all_streams_locked(retries=retries, force=force)


def _collect_desired_streams() -> Dict[str, str]:
    with get_db() as conn:
        rows = conn.execute(
            "SELECT id, rtsp_url, rtsp_sub_url FROM cameras WHERE enabled = 1"
        ).fetchall()

    go2rtc_ips = _resolve_go2rtc_ips()
    desired: Dict[str, str] = {}
    for row in rows:
        cid = row["id"]
        main_url = decrypt_secret(row["rtsp_url"])
        sub_url = decrypt_secret(row["rtsp_sub_url"])
        if main_url:
            if is_safe_go2rtc_source(main_url, go2rtc_ips=go2rtc_ips):
                desired[stream_name_for(cid, "main")] = main_url
            else:
                logger.warning("Skipping unsafe main stream URL for camera id=%s", cid)
        if sub_url:
            if is_safe_go2rtc_source(sub_url, go2rtc_ips=go2rtc_ips):
                desired[stream_name_for(cid, "sub")] = sub_url
            else:
                logger.warning("Skipping unsafe sub stream URL for camera id=%s", cid)
    return desired


async def _sync_all_streams_locked(retries: int = 1, force: bool = False) -> None:
    desired = await asyncio.to_thread(_collect_desired_streams)

    for attempt in range(retries):
        try:
            removed = 0
            updated = 0
            unchanged = 0
            async with httpx.AsyncClient(timeout=8.0, follow_redirects=False) as client:
                # Fetch existing streams in go2rtc
                resp = await client.get(f"{GO2RTC_URL}/api/streams")
                resp.raise_for_status()
                existing = resp.json() if resp.content else {}

                # Remove streams that are no longer desired (only our cam_* prefix)
                for name in list(existing.keys()):
                    if name.startswith("cam_") and name not in desired:
                        await client.delete(f"{GO2RTC_URL}/api/streams", params={"src": name})
                        removed += 1

                # Add / update desired streams only when missing, changed, or forced
                for name, rtsp_url in desired.items():
                    if name in existing:
                        if not force and _existing_producer_urls(existing[name]) == [rtsp_url]:
                            unchanged += 1
                            continue
                        await client.delete(f"{GO2RTC_URL}/api/streams", params={"src": name})
                    await client.put(
                        f"{GO2RTC_URL}/api/streams",
                        params={"name": name, "src": rtsp_url},
                    )
                    updated += 1

            logger.info(
                "Synced go2rtc streams: total=%d (updated=%d, unchanged=%d, removed=%d)",
                len(desired),
                updated,
                unchanged,
                removed,
            )
            return
        except Exception as exc:
            logger.warning("go2rtc sync attempt %d/%d failed: %s", attempt + 1, retries, exc)
            if attempt + 1 < retries:
                await asyncio.sleep(2.0)
