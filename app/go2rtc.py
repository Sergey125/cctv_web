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


async def sync_all_streams(retries: int = 1) -> None:
    """Synchronize all enabled cameras from SQLite into go2rtc."""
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
            async with httpx.AsyncClient(timeout=8.0) as client:
                # Fetch existing streams in go2rtc
                resp = await client.get(f"{GO2RTC_URL}/api/streams")
                resp.raise_for_status()
                existing = resp.json() if resp.content else {}

                # Remove streams that are no longer desired (only our cam_* prefix)
                for name in list(existing.keys()):
                    if name.startswith("cam_") and name not in desired:
                        await client.delete(f"{GO2RTC_URL}/api/streams", params={"src": name})

                # Add / update desired streams
                for name, rtsp_url in desired.items():
                    # Delete first to replace source cleanly if URL changed
                    if name in existing:
                        await client.delete(f"{GO2RTC_URL}/api/streams", params={"src": name})
                    await client.put(
                        f"{GO2RTC_URL}/api/streams",
                        params={"name": name, "src": rtsp_url},
                    )

            logger.info("Synced %d stream(s) to go2rtc", len(desired))
            return
        except Exception as exc:
            logger.warning("go2rtc sync attempt %d/%d failed: %s", attempt + 1, retries, exc)
            if attempt + 1 < retries:
                await asyncio.sleep(2.0)
