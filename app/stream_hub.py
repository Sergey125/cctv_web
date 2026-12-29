"""
Shared Warm GOP Stream Hub for go2rtc MSE-over-WebSocket streams.

Benefits:
1. 1-to-N fan-out inside cctv-web: 50 users viewing the same camera share ONE upstream
   WebSocket to go2rtc instead of 50 separate connections.
2. Instant resume (~0.2-0.4s) after browser minimize/restore (even on 5-8s GOP NVRs like
   DevLine): keeps the fMP4 init segment (ftyp+moov) + latest video keyframe GOP in RAM,
   and holds the upstream warm for WARM_STREAM_TTL_SEC after the last viewer disconnects
   while sending 0 bytes/s to minimized clients.
3. Per-subscriber bounded queue prevents a single slow Wi-Fi/4G client from stalling others.
"""

import asyncio
import json
import logging
import os
import re
import struct
import time
from typing import Dict, List, Optional, Set, Tuple

import websockets

from go2rtc import go2rtc_ws_url

logger = logging.getLogger("cctv.stream_hub")

WARM_SUB_TTL_SEC = max(10.0, float(os.environ.get("WARM_STREAM_TTL_SEC", "180")))
WARM_MAIN_TTL_SEC = max(5.0, float(os.environ.get("WARM_HD_TTL_SEC", "45")))
WARM_HUB_MAX_IDLE = max(4, int(os.environ.get("WARM_HUB_MAX_IDLE", "40")))
WARM_HUB_MAX_GOP_BYTES = 4 * 1024 * 1024  # 4 MiB safety cap per active stream GOP
WARM_HUB_MAX_GOP_CHUNKS = 400
_BURST_PACKET_BYTES = 512 * 1024  # Coalesce buffered GOP chunks into <=512 KB frames

_ALLOWED_MSE_CODEC_RE = re.compile(
    r"^(?:avc[13]\.[0-9a-fA-F]{4,8}|(?:hvc1|hev1)\.[A-Za-z0-9.]{1,24}|mp4a\.[0-9a-fA-F.]{1,12}|vp09\.[0-9a-fA-F.]{1,24}|av01\.[0-9A-Za-z.]{1,24}|opus|flac|vp8|vp9)$"
)


def canonicalize_mse_codecs(raw_codecs: str) -> str:
    """Validate, deduplicate, and sort MSE codec tokens to prevent hub key fragmentation DoS."""
    tokens: List[str] = []
    seen: Set[str] = set()
    for part in str(raw_codecs or "").split(","):
        tok = part.strip()
        if not tok or len(tok) > 32 or not _ALLOWED_MSE_CODEC_RE.match(tok):
            continue
        if tok not in seen:
            seen.add(tok)
            tokens.append(tok)
        if len(tokens) >= 12:
            break
    tokens.sort()
    return ",".join(tokens)


def _split_init_and_media(buf: bytes) -> Tuple[bytes, bytes]:
    """Split a combined ftyp+moov+moof buffer into (init_bytes, media_bytes) at the first moof/styp."""
    pos = 0
    end = len(buf)
    while pos + 8 <= end:
        size = struct.unpack_from(">I", buf, pos)[0]
        btype = buf[pos + 4 : pos + 8]
        hdr = 8
        if size == 1 and pos + 16 <= end:
            size = struct.unpack_from(">Q", buf, pos + 8)[0]
            hdr = 16
        elif size == 0:
            size = end - pos
        if size < hdr or pos + size > end:
            break
        if btype in (b"moof", b"styp"):
            return buf[:pos], buf[pos:]
        pos += size
    return buf, b""


def _iter_mp4_boxes(buf: bytes, start: int = 0, end: Optional[int] = None):
    if end is None:
        end = len(buf)
    pos = start
    while pos + 8 <= end:
        size = struct.unpack_from(">I", buf, pos)[0]
        btype = buf[pos + 4 : pos + 8]
        hdr = 8
        if size == 1 and pos + 16 <= end:
            size = struct.unpack_from(">Q", buf, pos + 8)[0]
            hdr = 16
        elif size == 0:
            size = end - pos
        if size < hdr or pos + size > end:
            break
        yield btype, pos + hdr, pos + size
        pos += size


def is_fmp4_init_chunk(data: bytes) -> bool:
    if len(data) < 16:
        return False
    has_ftyp = False
    has_moov = False
    for btype, _, _ in _iter_mp4_boxes(data):
        if btype == b"ftyp":
            has_ftyp = True
        elif btype == b"moov":
            has_moov = True
    return has_ftyp and has_moov


def parse_fmp4_video_track_id(init_data: bytes) -> Optional[int]:
    """Extract the video track_id from an fMP4 moov box (so audio sync frames never reset video GOP)."""
    for btype, s, e in _iter_mp4_boxes(init_data):
        if btype != b"moov":
            continue
        for t2, s2, e2 in _iter_mp4_boxes(init_data, s, e):
            if t2 != b"trak":
                continue
            track_id: Optional[int] = None
            is_video = False
            for t3, s3, e3 in _iter_mp4_boxes(init_data, s2, e2):
                if t3 == b"tkhd" and e3 - s3 >= 20:
                    ver = init_data[s3]
                    if ver == 0 and e3 - s3 >= 16:
                        track_id = struct.unpack_from(">I", init_data, s3 + 12)[0]
                    elif ver == 1 and e3 - s3 >= 24:
                        track_id = struct.unpack_from(">I", init_data, s3 + 20)[0]
                elif t3 == b"mdia":
                    for t4, s4, e4 in _iter_mp4_boxes(init_data, s3, e3):
                        if t4 == b"hdlr" and e4 - s4 >= 12:
                            if init_data[s4 + 8 : s4 + 12] == b"vide":
                                is_video = True
            if is_video and track_id is not None:
                return track_id
    return None


def is_fmp4_video_keyframe(data: bytes, video_track_id: Optional[int]) -> bool:
    """Return True iff the fMP4 moof chunk starts a sync (IDR) sample on the video track."""
    if len(data) < 24:
        return False
    for btype, s, e in _iter_mp4_boxes(data):
        if btype != b"moof":
            continue
        for t2, s2, e2 in _iter_mp4_boxes(data, s, e):
            if t2 != b"traf":
                continue
            tid: Optional[int] = None
            def_flags: Optional[int] = None
            trun_flag: Optional[int] = None
            for t3, s3, e3 in _iter_mp4_boxes(data, s2, e2):
                if t3 == b"tfhd" and e3 - s3 >= 8:
                    tf_flags = struct.unpack_from(">I", data, s3)[0] & 0xFFFFFF
                    tid = struct.unpack_from(">I", data, s3 + 4)[0]
                    p = s3 + 8
                    if tf_flags & 0x000001:
                        p += 8
                    if tf_flags & 0x000002:
                        p += 4
                    if tf_flags & 0x000008:
                        p += 4
                    if tf_flags & 0x000010:
                        p += 4
                    if (tf_flags & 0x000020) and p + 4 <= e3:
                        def_flags = struct.unpack_from(">I", data, p)[0]
                elif t3 == b"trun" and e3 - s3 >= 8:
                    tr_flags = struct.unpack_from(">I", data, s3)[0] & 0xFFFFFF
                    scount = struct.unpack_from(">I", data, s3 + 4)[0]
                    p = s3 + 8
                    if tr_flags & 0x000001:
                        p += 4
                    if (tr_flags & 0x000004) and p + 4 <= e3:
                        trun_flag = struct.unpack_from(">I", data, p)[0]
                    elif (tr_flags & 0x000400) and scount > 0:
                        sp = p
                        if tr_flags & 0x000100:
                            sp += 4
                        if tr_flags & 0x000200:
                            sp += 4
                        if sp + 4 <= e3:
                            trun_flag = struct.unpack_from(">I", data, sp)[0]
            if video_track_id is not None and tid is not None and tid != video_track_id:
                continue
            eff = trun_flag if trun_flag is not None else def_flags
            # ISO 14496-12 sample_is_non_sync_sample = bit 16 (0x00010000): 0 => IDR sync sample
            if eff is not None and (eff & 0x00010000) == 0:
                return True
    return False


class _StreamHub:
    def __init__(self, key: Tuple[str, str], sname: str, codecs: str, warm_ttl: float, manager: "WarmStreamManager"):
        self.key = key
        self.sname = sname
        self.codecs = codecs
        self.warm_ttl = warm_ttl
        self.manager = manager

        self.mime_msg: Optional[str] = None
        self.init_chunk: Optional[bytes] = None
        self.video_track_id: Optional[int] = None
        self.gop_chunks: List[bytes] = []
        self.gop_bytes: int = 0
        self.has_keyframe: bool = False

        self.subscribers: Set[asyncio.Queue] = set()
        self.idle_since: Optional[float] = None
        self.last_data_at: float = time.monotonic()
        self.closed: bool = False
        self._task: Optional[asyncio.Task] = None

    def start(self) -> None:
        if self._task is None:
            self._task = asyncio.create_task(self._run())

    def subscribe(self) -> asyncio.Queue:
        self.idle_since = None
        q: asyncio.Queue = asyncio.Queue(maxsize=64)
        # Synchronously seed current codec header + init + coalesced GOP burst before registering
        if self.mime_msg is not None:
            q.put_nowait(self.mime_msg)
        if self.init_chunk is not None:
            q.put_nowait(self.init_chunk)
        if self.has_keyframe and self.gop_chunks:
            # Coalesce buffered GOP chunks into <=512 KiB packets for fast single-append startup
            buf = bytearray()
            for ch in self.gop_chunks:
                if buf and len(buf) + len(ch) > _BURST_PACKET_BYTES:
                    try:
                        q.put_nowait(bytes(buf))
                    except asyncio.QueueFull:
                        break
                    buf = bytearray()
                buf.extend(ch)
            if buf:
                try:
                    q.put_nowait(bytes(buf))
                except asyncio.QueueFull:
                    pass
        self.subscribers.add(q)
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        self.subscribers.discard(q)
        if not self.subscribers and not self.closed:
            self.idle_since = time.monotonic()
            self.manager._enforce_idle_limit()

    def _broadcast(self, item: object) -> None:
        dead: List[asyncio.Queue] = []
        for q in list(self.subscribers):
            try:
                q.put_nowait(item)
            except asyncio.QueueFull:
                # Slow client: drop ONLY this subscriber so other viewers never stall
                dead.append(q)
        for q in dead:
            self.subscribers.discard(q)
            while not q.empty():
                try:
                    q.get_nowait()
                except asyncio.QueueEmpty:
                    break
            try:
                q.put_nowait(None)
            except asyncio.QueueFull:
                pass
        if not self.subscribers and self.idle_since is None and not self.closed:
            self.idle_since = time.monotonic()
            self.manager._enforce_idle_limit()

    def stop_now(self) -> None:
        self.closed = True
        if self._task is not None and not self._task.done():
            self._task.cancel()

    async def _run(self) -> None:
        upstream_url = go2rtc_ws_url(self.sname)
        try:
            async with websockets.connect(
                upstream_url,
                max_size=16 * 1024 * 1024,
                max_queue=32,
                compression=None,
                open_timeout=8.0,
                ping_interval=20.0,
                ping_timeout=10.0,
            ) as upstream:
                await asyncio.wait_for(
                    upstream.send(json.dumps({"type": "mse", "value": self.codecs})),
                    timeout=8.0,
                )
                while not self.closed:
                    if not self.subscribers:
                        if self.idle_since is None:
                            self.idle_since = time.monotonic()
                        remaining = self.warm_ttl - (time.monotonic() - self.idle_since)
                        if remaining <= 0:
                            break
                        recv_timeout = min(20.0, max(0.5, remaining))
                    else:
                        recv_timeout = 20.0

                    try:
                        msg = await asyncio.wait_for(upstream.recv(), timeout=recv_timeout)
                    except asyncio.TimeoutError:
                        now_m = time.monotonic()
                        if (now_m - self.last_data_at) >= 22.0:
                            # Upstream stopped delivering frames (even if idle) -> drop stale hub
                            break
                        if not self.subscribers and self.idle_since is not None:
                            if (now_m - self.idle_since) >= self.warm_ttl:
                                break
                            continue
                        # Active viewers received nothing for 20s -> tear down stalled upstream
                        break

                    self.last_data_at = time.monotonic()

                    if isinstance(msg, str):
                        try:
                            parsed = json.loads(msg)
                        except Exception:
                            parsed = {}
                        mtype = parsed.get("type")
                        if mtype == "mse" and parsed.get("value"):
                            self.mime_msg = msg
                            self._broadcast(msg)
                        elif mtype == "error":
                            self._broadcast(msg)
                            break
                        else:
                            self._broadcast(msg)
                        continue

                    # Binary fMP4 frame
                    media_msg = msg
                    if self.init_chunk is None and is_fmp4_init_chunk(msg):
                        init_part, media_part = _split_init_and_media(msg)
                        self.init_chunk = init_part if init_part else msg
                        self.video_track_id = parse_fmp4_video_track_id(self.init_chunk)
                        if not media_part:
                            self._broadcast(msg)
                            continue
                        media_msg = media_part

                    if is_fmp4_video_keyframe(media_msg, self.video_track_id):
                        self.gop_chunks = [media_msg]
                        self.gop_bytes = len(media_msg)
                        self.has_keyframe = True
                    elif self.has_keyframe:
                        if (
                            self.gop_bytes + len(media_msg) <= WARM_HUB_MAX_GOP_BYTES
                            and len(self.gop_chunks) < WARM_HUB_MAX_GOP_CHUNKS
                        ):
                            self.gop_chunks.append(media_msg)
                            self.gop_bytes += len(media_msg)
                        else:
                            # Oversized GOP without IDR -> clear until next keyframe
                            self.gop_chunks = []
                            self.gop_bytes = 0
                            self.has_keyframe = False

                    self._broadcast(msg)
        except asyncio.CancelledError:
            pass
        except Exception as exc:
            logger.debug("Warm hub closed for %s: %s", self.sname, exc)
        finally:
            self.closed = True
            self.manager._remove_hub(self.key, self)
            for q in list(self.subscribers):
                try:
                    q.put_nowait(None)
                except asyncio.QueueFull:
                    while not q.empty():
                        try:
                            q.get_nowait()
                        except asyncio.QueueEmpty:
                            break
                    try:
                        q.put_nowait(None)
                    except asyncio.QueueFull:
                        pass
            self.subscribers.clear()
            self.gop_chunks.clear()
            self.gop_bytes = 0


class WarmStreamManager:
    def __init__(self) -> None:
        self._hubs: Dict[Tuple[str, str], _StreamHub] = {}

    def get_or_create(self, sname: str, codecs: str, is_main: bool = False) -> _StreamHub:
        clean_codecs = canonicalize_mse_codecs(codecs) or "avc1.640029"
        key = (sname, clean_codecs)
        hub = self._hubs.get(key)
        if hub is not None and not hub.closed:
            return hub
        ttl = WARM_MAIN_TTL_SEC if is_main else WARM_SUB_TTL_SEC
        hub = _StreamHub(key=key, sname=sname, codecs=clean_codecs, warm_ttl=ttl, manager=self)
        self._hubs[key] = hub
        hub.start()
        return hub

    def _remove_hub(self, key: Tuple[str, str], hub: _StreamHub) -> None:
        if self._hubs.get(key) is hub:
            self._hubs.pop(key, None)

    def _enforce_idle_limit(self) -> None:
        idle = [h for h in self._hubs.values() if not h.closed and not h.subscribers and h.idle_since is not None]
        if len(idle) <= WARM_HUB_MAX_IDLE:
            return
        idle.sort(key=lambda h: h.idle_since or 0.0)
        for h in idle[: len(idle) - WARM_HUB_MAX_IDLE]:
            h.stop_now()

    def close_camera_hubs(self, camera_id: int) -> None:
        prefix = f"cam_{int(camera_id)}"
        for h in list(self._hubs.values()):
            if h.sname == prefix or h.sname.startswith(prefix + "_"):
                h.stop_now()

    def close_all_hubs(self) -> None:
        for h in list(self._hubs.values()):
            h.stop_now()
        self._hubs.clear()

    async def shutdown(self) -> None:
        tasks = [h._task for h in list(self._hubs.values()) if h._task is not None]
        self.close_all_hubs()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)

    def stats(self) -> Dict[str, int]:
        total = len(self._hubs)
        warm_idle = sum(1 for h in self._hubs.values() if not h.closed and not h.subscribers)
        active = total - warm_idle
        return {"total_hubs": total, "active_hubs": active, "warm_idle_hubs": warm_idle}


stream_hub_manager = WarmStreamManager()
