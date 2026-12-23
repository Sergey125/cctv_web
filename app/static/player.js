/**
 * Lightweight go2rtc MSE-over-WebSocket player with game-engine-style lifecycle:
 * - On-demand streaming: connects only while actively viewed (occlusion/frustum/tab culling)
 * - True zero-bandwidth pause & background suspend with frozen lightweight frame preview
 * - Zero-copy single-chunk MSE appends, tight buffer memory trimming & dead-stream watchdog
 * - Staggered startup & jittered backoff to avoid CPU / NVR spikes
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
    this.suspendReasons = new Set();
    this.pausedByUser = false;
    this.reconnectTimer = null;
    this.startDelayTimer = null;
    this.watchdogTimer = null;
    this.reconnectDelay = 2000;
    this.objectUrl = null;
    this.lastDataAt = 0;
    this._onFirstPlay = null;
  }

  get suspended() {
    return this.suspendReasons.size > 0;
  }

  captureFrozenFrame(maxW = 480, quality = 0.68) {
    try {
      const v = this.video;
      if (!v || !v.videoWidth || !v.videoHeight) return false;
      const scale = maxW > 0 ? Math.min(1, maxW / v.videoWidth) : 1;
      const w = Math.max(16, Math.round(v.videoWidth * scale));
      const h = Math.max(16, Math.round(v.videoHeight * scale));
      const c = document.createElement("canvas");
      c.width = w;
      c.height = h;
      c.getContext("2d").drawImage(v, 0, 0, w, h);
      const dataUrl = c.toDataURL("image/jpeg", quality);
      if (dataUrl && dataUrl.length > 64) {
        v.poster = dataUrl;
        return true;
      }
    } catch {}
    return false;
  }

  clearPoster() {
    if (this.video && this.video.poster) {
      this.video.removeAttribute("poster");
    }
  }

  start(delayMs = 0) {
    if (this.destroyed || this.suspended || this.pausedByUser) return;
    clearTimeout(this.startDelayTimer);
    this.startDelayTimer = null;
    if (delayMs > 0) {
      this.onStatus("connecting", window.CctvI18n.t("Подключение...", "Connecting..."));
      this.startDelayTimer = setTimeout(() => {
        this.startDelayTimer = null;
        this._connect();
      }, delayMs);
    } else {
      this._connect();
    }
  }

  _connect() {
    if (this.destroyed || this.suspended || this.pausedByUser) return;
    if (document.hidden) return;
    this.cleanupConnection(true);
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
    this.lastDataAt = Date.now();

    ws.onopen = () => {
      if (this.destroyed || this.ws !== ws) return;
      this.lastDataAt = Date.now();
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
      this._startWatchdog();
    };

    ws.onmessage = (ev) => {
      if (this.destroyed || this.ws !== ws) return;
      this.lastDataAt = Date.now();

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
      if (this.destroyed || this.suspended || this.pausedByUser || this.ws !== ws) return;
      this._stopWatchdog();
      this.onStatus("error", window.CctvI18n.t("Нет сигнала — переподключение...", "No signal — reconnecting..."));
      this.scheduleReconnect();
    };
  }

  _startWatchdog() {
    this._stopWatchdog();
    this.watchdogTimer = setInterval(() => {
      if (this.destroyed || this.suspended || this.pausedByUser || document.hidden) return;
      if (Date.now() - this.lastDataAt > 18000) {
        // Stream went silent without closing WS -> reconnect cleanly
        this._connect();
      }
    }, 6000);
  }

  _stopWatchdog() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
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

    if (this._onFirstPlay) {
      this.video.removeEventListener("playing", this._onFirstPlay);
      this._onFirstPlay = null;
    }
    this._onFirstPlay = () => {
      this.clearPoster();
      if (this._onFirstPlay) {
        this.video.removeEventListener("playing", this._onFirstPlay);
        this._onFirstPlay = null;
      }
    };
    this.video.addEventListener("playing", this._onFirstPlay);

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

    // Fast path: single chunk -> zero copy allocation
    let payload;
    if (this.queue.length === 1) {
      payload = this.queue.pop();
    } else {
      let totalLen = 0;
      for (const chunk of this.queue) totalLen += chunk.byteLength;
      payload = new Uint8Array(totalLen);
      let offset = 0;
      for (const chunk of this.queue) {
        payload.set(chunk, offset);
        offset += chunk.byteLength;
      }
      this.queue = [];
    }

    try {
      this.sb.appendBuffer(payload);
    } catch (err) {
      // QuotaExceededError or decode error -> restart stream cleanly
      this._connect();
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

    // Tight memory footprint: keep only ~1.5s behind playhead once > 4s accumulated
    if (this.video.currentTime - start > 4) {
      try {
        this.sb.remove(start, this.video.currentTime - 1.5);
      } catch {
        // ignore if busy
      }
    }
  }

  /**
   * True zero-bandwidth user pause: freezes current frame into lightweight poster
   * and closes WS + MSE so go2rtc/NVR/GPU load drops to 0%.
   */
  pauseLive() {
    if (this.destroyed || this.pausedByUser) return;
    this.pausedByUser = true;
    // Keep full-res frozen frame on manual pause so user can still take a crisp snapshot
    this.captureFrozenFrame(0, 0.9);
    this.cleanupConnection(true);
    this.onStatus("paused", window.CctvI18n.t("Пауза", "Paused"));
  }

  resumeLive() {
    if (this.destroyed) return;
    this.pausedByUser = false;
    if (this.suspended) return;
    this.start(0);
  }

  /**
   * Game-engine culling (background tab / occluded behind fullscreen / scrolled off-screen):
   * tracks independent reasons in a Set so fullscreen + tab-hide + scroll never conflict.
   */
  suspend(reason = "bg") {
    if (this.destroyed) return;
    const wasSuspended = this.suspendReasons.size > 0;
    this.suspendReasons.add(reason);
    if (wasSuspended) return;
    if (!this.pausedByUser) {
      this.captureFrozenFrame();
      this.cleanupConnection(true);
      const label =
        reason === "occluded"
          ? window.CctvI18n.t("Скрыто", "Hidden")
          : reason === "offscreen"
          ? window.CctvI18n.t("Вне экрана", "Off-screen")
          : window.CctvI18n.t("Фоновый режим", "Background mode");
      this.onStatus("suspended", label);
    }
  }

  resume(reason = null, delayMs = 0) {
    if (this.destroyed) return;
    if (reason) {
      this.suspendReasons.delete(reason);
    } else {
      this.suspendReasons.clear();
    }
    if (this.suspendReasons.size > 0) return;
    if (this.pausedByUser) {
      this.onStatus("paused", window.CctvI18n.t("Пауза", "Paused"));
      return;
    }
    if (!this.ws && !this.startDelayTimer) {
      this.start(delayMs);
    }
  }

  scheduleReconnect() {
    if (this.destroyed || this.suspended || this.pausedByUser || document.hidden) return;
    clearTimeout(this.reconnectTimer);
    // Add +/-20% jitter so multiple cameras never reconnect on the exact same tick
    const jitter = 0.8 + Math.random() * 0.4;
    const wait = Math.round(this.reconnectDelay * jitter);
    this.reconnectTimer = setTimeout(() => {
      this._connect();
    }, wait);
    this.reconnectDelay = Math.min(this.reconnectDelay * 1.5, 30000);
  }

  setQuality(quality) {
    if (this.quality === quality) return;
    this.quality = quality;
    if (this.destroyed || this.suspended || this.pausedByUser) return;
    this.captureFrozenFrame();
    this._connect();
  }

  cleanupConnection(keepPoster = false) {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    clearTimeout(this.startDelayTimer);
    this.startDelayTimer = null;
    this._stopWatchdog();
    if (this._onFirstPlay) {
      this.video.removeEventListener("playing", this._onFirstPlay);
      this._onFirstPlay = null;
    }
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
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    if (!keepPoster) this.clearPoster();
    this.video.removeAttribute("src");
    try {
      this.video.load();
    } catch {}
  }

  destroy() {
    this.destroyed = true;
    this.suspendReasons.clear();
    this.pausedByUser = false;
    this.cleanupConnection(false);
  }
}

window.CCTVPlayer = CCTVPlayer;
