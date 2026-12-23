/**
 * Lightweight go2rtc MSE-over-WebSocket player.
 * Connects to our authenticated FastAPI WebSocket proxy (/api/ws/{cam_id}?quality=...)
 * and plays fMP4 streams via MediaSource Extensions with automatic reconnect.
 */
class CCTVPlayer {
  constructor(videoEl, cameraId, quality, onStatus) {
    this.video = videoEl;
    this.cameraId = cameraId;
    this.quality = quality || "sub";
    this.onStatus = onStatus || (() => {});
    this.ws = null;
    this.ms = null;
    this.sb = null;
    this.queue = [];
    this.destroyed = false;
    this.reconnectTimer = null;
    this.reconnectDelay = 2000;
    this.objectUrl = null;
    this.pausedDrop = false;
  }

  start() {
    if (this.destroyed) return;
    this.cleanupConnection();
    this.onStatus("connecting", window.CctvI18n.t("Подключение...", "Connecting..."));

    const MS = window.MediaSource || window.ManagedMediaSource;
    if (!MS) {
      this.onStatus("error", window.CctvI18n.t("Браузер не поддерживает MSE", "Browser does not support MSE"));
      return;
    }

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${location.host}/api/ws/${this.cameraId}?quality=${encodeURIComponent(this.quality)}`;

    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    this.ws = ws;

    ws.onopen = () => {
      if (this.destroyed || this.ws !== ws) return;
      const codecs = [
        "avc1.640029",
        "avc1.64002A",
        "avc1.640033",
        "hvc1.1.6.L153.B0",
        "mp4a.40.2",
        "mp4a.40.5",
        "flac",
        "opus",
      ]
        .filter((c) => {
          try {
            return MS.isTypeSupported(`video/mp4; codecs="${c}"`);
          } catch {
            return false;
          }
        })
        .join(",");

      ws.send(JSON.stringify({ type: "mse", value: codecs }));
    };

    ws.onmessage = (ev) => {
      if (this.destroyed || this.ws !== ws) return;

      if (typeof ev.data === "string") {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch {
          return;
        }
        if (msg.type === "mse" && msg.value) {
          this.initMediaSource(MS, msg.value);
        } else if (msg.type === "error") {
          this.onStatus("error", msg.value || window.CctvI18n.t("Ошибка потока", "Stream error"));
          ws.close();
        }
        return;
      }

      // Binary fMP4 chunk
      this.queue.push(new Uint8Array(ev.data));
      this.flushQueue();
    };

    ws.onerror = () => {
      // onclose will trigger reconnect
    };

    ws.onclose = () => {
      if (this.destroyed || this.ws !== ws) return;
      this.onStatus("error", window.CctvI18n.t("Нет сигнала — переподключение...", "No signal — reconnecting..."));
      this.scheduleReconnect();
    };
  }

  initMediaSource(MS, mimeType) {
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.queue = [];
    this.sb = null;

    const ms = new MS();
    this.ms = ms;
    this.objectUrl = URL.createObjectURL(ms);
    this.video.src = this.objectUrl;
    this.video.muted = true;
    this.video.playsInline = true;

    ms.addEventListener(
      "sourceopen",
      () => {
        if (this.destroyed || this.ms !== ms) return;
        try {
          const sb = ms.addSourceBuffer(mimeType);
          sb.mode = "segments";
          sb.addEventListener("updateend", () => {
            this.trimBuffer();
            this.flushQueue();
          });
          this.sb = sb;
          this.reconnectDelay = 2000;
          this.onStatus("online", "");
          this.video.play().catch(() => {});
          this.flushQueue();
        } catch (err) {
          this.onStatus("error", window.CctvI18n.t("Кодек не поддерживается браузером", "Browser does not support this codec"));
        }
      },
      { once: true }
    );
  }

  flushQueue() {
    if (!this.sb || this.sb.updating || this.queue.length === 0) return;
    if (!this.ms || this.ms.readyState !== "open") return;

    // When the user paused live playback, cap buffered ahead so memory stays bounded
    // and the paused frame is preserved without triggering QuotaExceeded restarts.
    if (this.video.paused && this.video.buffered && this.video.buffered.length > 0) {
      const end = this.video.buffered.end(this.video.buffered.length - 1);
      if (end - this.video.currentTime > 10) {
        this.queue = [];
        this.pausedDrop = true;
        return;
      }
    }

    // Concatenate queued chunks to reduce append overhead
    let totalLen = 0;
    for (const chunk of this.queue) totalLen += chunk.byteLength;
    const merged = new Uint8Array(totalLen);
    let offset = 0;
    for (const chunk of this.queue) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    this.queue = [];

    try {
      this.sb.appendBuffer(merged);
    } catch (err) {
      // QuotaExceededError or decode error -> restart stream cleanly
      this.start();
    }
  }

  trimBuffer() {
    if (this.video.paused) return;
    if (!this.sb || this.sb.updating || !this.video.buffered || this.video.buffered.length === 0) return;
    const end = this.video.buffered.end(this.video.buffered.length - 1);
    const start = this.video.buffered.start(0);

    // Keep latency low (jump near live edge if drifted > 1.2s)
    if (end - this.video.currentTime > 1.2) {
      this.video.currentTime = Math.max(0, end - 0.15);
    }

    // Free old buffered data (> 8s behind)
    if (this.video.currentTime - start > 8) {
      try {
        this.sb.remove(start, this.video.currentTime - 3);
      } catch {
        // ignore if busy
      }
    }
  }

  resumeLive() {
    if (this.destroyed) return;
    if (this.pausedDrop) {
      this.pausedDrop = false;
      this.start();
      return;
    }
    if (this.video.buffered && this.video.buffered.length > 0) {
      const end = this.video.buffered.end(this.video.buffered.length - 1);
      this.video.currentTime = Math.max(0, end - 0.15);
    }
    this.video.play().catch(() => {});
  }

  scheduleReconnect() {
    if (this.destroyed) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => {
      this.start();
    }, this.reconnectDelay);
    this.reconnectDelay = Math.min(this.reconnectDelay * 1.5, 15000);
  }

  setQuality(quality) {
    if (this.quality === quality) return;
    this.quality = quality;
    this.start();
  }

  cleanupConnection() {
    clearTimeout(this.reconnectTimer);
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.onmessage = null;
        this.ws.close();
      } catch {}
      this.ws = null;
    }
    this.queue = [];
    this.sb = null;
    this.ms = null;
    this.pausedDrop = false;
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.video.removeAttribute("src");
    try {
      this.video.load();
    } catch {}
  }

  destroy() {
    this.destroyed = true;
    this.cleanupConnection();
  }
}

window.CCTVPlayer = CCTVPlayer;
