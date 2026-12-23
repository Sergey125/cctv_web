import asyncio
import logging
import os
from typing import Dict

import httpx

from db import decrypt_secret, get_db

logger = logging.getLogger("cctv.go2rtc")
logging.getLogger("httpx").setLevel(logging.WARNING)

GO2RTC_URL = os.environ.get("GO2RTC_URL", "http://go2rtc:1984").rstrip("/")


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

    By default (force=False), only added, removed, or changed streams are modified
    so active live viewers on untouched cameras are not disconnected.
    """
    with get_db() as conn:
        rows = conn.execute(
            "SELECT id, rtsp_url, rtsp_sub_url FROM cameras WHERE enabled = 1"
        ).fetchall()

    desired: Dict[str, str] = {}
    for row in rows:
        cid = row["id"]
        main_url = decrypt_secret(row["rtsp_url"])
        sub_url = decrypt_secret(row["rtsp_sub_url"])
        if main_url:
            desired[stream_name_for(cid, "main")] = main_url
        if sub_url:
            desired[stream_name_for(cid, "sub")] = sub_url

    for attempt in range(retries):
        try:
            removed = 0
            updated = 0
            unchanged = 0
            async with httpx.AsyncClient(timeout=8.0) as client:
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
