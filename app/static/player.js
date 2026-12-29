/**
 * Lightweight go2rtc MSE-over-WebSocket player with game-engine-style lifecycle:
 * - On-demand streaming: connects only while actively viewed (frustum/tab culling)
 * - True zero-bandwidth pause & background suspend with frozen lightweight frame preview
 * - Zero-copy single-chunk MSE appends, tight buffer memory trimming & buffer-gap jumping
 * - Multi-layer anti-freeze watchdog (handshake timeout, silent WS, silent browser pause,
 *   frozen video frame / decoder stall recovery, SourceBuffer/MediaSource/video error recovery)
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
    this.queueBytes = 0;
    this.destroyed = false;
    this.suspendReasons = new Set();
    this.pausedByUser = false;
    this.audioEnabled = false;
    this.ecoMode = false;
    this.ecoIntervalMs = 1500;
    this.ecoTimer = null;
    this.ecoAbort = null;
    this.ecoObjectUrl = null;
    this.ecoImgEl = null;
    this.reconnectTimer = null;
    this.startDelayTimer = null;
    this.watchdogTimer = null;
    this.reconnectDelay = 2000;
    this.objectUrl = null;
    this.lastDataAt = 0;
    this.lastBinaryAt = 0;
    this.lastVideoTime = -1;
    this.lastVideoFrames = -1;
    this.lastProgressAt = 0;
    this.stallKicked = false;
    this.lastRecoverAt = 0;
    this._onFirstPlay = null;
    this._onVideoError = null;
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

  _tryAutoPlay() {
    if (!this.video || this.destroyed || this.pausedByUser || this.suspended) return;
    this.video.play().catch(() => {
      if (this.destroyed || this.pausedByUser || this.suspended) return;
      this.video.muted = true;
      this.video.play().catch(() => {});
    });
  }

  start(delayMs = 0) {
    if (this.destroyed || this.suspended || this.pausedByUser) return;
    clearTimeout(this.startDelayTimer);
    this.startDelayTimer = null;
    if (this.ecoMode) {
      this._startEcoLoop(delayMs);
      return;
    }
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

  _ensureEcoImg() {
    if (this.ecoImgEl && this.ecoImgEl.parentNode) return this.ecoImgEl;
    const parent = this.video && this.video.parentElement;
    if (!parent) return null;
    const img = document.createElement("img");
    img.className = "eco-snap-img hidden";
    img.alt = "";
    img.draggable = false;
    this.video.insertAdjacentElement("afterend", img);
    this.ecoImgEl = img;
    return img;
  }

  _stopEcoLoop(removeImg = false) {
    clearTimeout(this.ecoTimer);
    this.ecoTimer = null;
    if (this.ecoAbort) {
      try { this.ecoAbort.abort(); } catch {}
      this.ecoAbort = null;
    }
    if (removeImg) {
      if (this.ecoImgEl && this.ecoImgEl.parentNode) {
        this.ecoImgEl.remove();
      }
      this.ecoImgEl = null;
      if (this.ecoObjectUrl) {
        URL.revokeObjectURL(this.ecoObjectUrl);
        this.ecoObjectUrl = null;
      }
    }
  }

  _startEcoLoop(delayMs = 0) {
    if (this.destroyed || this.suspended || this.pausedByUser || !this.ecoMode || document.hidden) return;
    this._stopEcoLoop(false);
    this.cleanupConnection(true);
    const img = this._ensureEcoImg();
    if (img && !img.getAttribute("src") && this.video && this.video.poster) {
      img.src = this.video.poster;
      img.classList.remove("hidden");
    }
    if (!img || !img.getAttribute("src")) {
      if (img) img.classList.add("hidden");
      this.onStatus("connecting", window.CctvI18n.t("Эконом 1к/с...", "Eco 1fps..."));
    }
    const tick = async () => {
      this.ecoTimer = null;
      if (this.destroyed || this.suspended || this.pausedByUser || !this.ecoMode || document.hidden) return;
      const ctrl = new AbortController();
      this.ecoAbort = ctrl;
      let nextDelay = this.ecoIntervalMs;
      try {
        const res = await fetch(
          `/api/snapshot/${this.cameraId}?quality=${encodeURIComponent(this.quality)}&t=${Date.now()}`,
          { credentials: "same-origin", cache: "no-store", signal: ctrl.signal }
        );
        if (this.destroyed || this.suspended || this.pausedByUser || !this.ecoMode) return;
        if (res.status === 401) {
          this.onStatus("error", window.CctvI18n.t("Сессия завершена — войдите снова", "Session ended — please sign in again"));
          return;
        }
        if (res.status === 403) {
          this.onStatus("error", window.CctvI18n.t("Нет доступа к камере", "No access to this camera"));
          return;
        }
        if (res.status === 404) {
          if (this.ecoImgEl) this.ecoImgEl.classList.add("hidden");
          this.onStatus("error", window.CctvI18n.t("Камера отключена или удалена", "Camera disabled or removed"));
          try {
            window.dispatchEvent(new CustomEvent("cctv:camera-removed", { detail: { cameraId: this.cameraId } }));
          } catch {}
          return;
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const blob = await res.blob();
        if (this.destroyed || this.suspended || this.pausedByUser || !this.ecoMode) return;
        if (!blob || blob.size < 128) {
          throw new Error("Empty snapshot");
        }
        const url = URL.createObjectURL(blob);
        // Decode offscreen before swapping DOM <img> so broken-image icon NEVER appears
        const decodedOk = await new Promise((resolve) => {
          const probe = new Image();
          probe.onload = () => resolve(probe.naturalWidth > 0 && probe.naturalHeight > 0);
          probe.onerror = () => resolve(false);
          probe.src = url;
        });
        if (!decodedOk || this.destroyed || this.suspended || this.pausedByUser || !this.ecoMode) {
          URL.revokeObjectURL(url);
          if (!decodedOk) throw new Error("Corrupt JPEG");
          return;
        }
        const targetImg = this._ensureEcoImg();
        if (targetImg) {
          const prevUrl = this.ecoObjectUrl;
          this.ecoObjectUrl = url;
          targetImg.src = url;
          targetImg.classList.remove("hidden");
          if (prevUrl) setTimeout(() => URL.revokeObjectURL(prevUrl), 250);
        } else {
          URL.revokeObjectURL(url);
        }
        this.clearPoster();
        this.onStatus("online", "");
      } catch (err) {
        if (err && err.name === "AbortError") return;
        nextDelay = 4500;
        if (!this.ecoObjectUrl) {
          if (this.ecoImgEl && !this.ecoImgEl.getAttribute("src")) {
            this.ecoImgEl.classList.add("hidden");
          }
          this.onStatus("error", window.CctvI18n.t("Нет сигнала — повтор...", "No signal — retrying..."));
        }
      } finally {
        if (this.ecoAbort === ctrl) this.ecoAbort = null;
      }
      if (!this.destroyed && !this.suspended && !this.pausedByUser && this.ecoMode && !document.hidden) {
        this.ecoTimer = setTimeout(tick, nextDelay);
      }
    };
    if (delayMs > 0) {
      this.ecoTimer = setTimeout(tick, delayMs);
    } else {
      tick();
    }
  }

  setEcoMode(enabled, delayMs = 0) {
    const want = Boolean(enabled);
    if (this.ecoMode === want) return;
    this.ecoMode = want;
    if (want) {
      this.captureFrozenFrame();
      this.cleanupConnection(true);
      if (!this.destroyed && !this.suspended && !this.pausedByUser && !document.hidden) {
        this._startEcoLoop(delayMs);
      }
    } else {
      this._stopEcoLoop(true);
      if (!this.destroyed && !this.suspended && !this.pausedByUser && !document.hidden) {
        this.start(delayMs);
      }
    }
  }

  setAudioEnabled(enabled) {
    const want = Boolean(enabled);
    if (this.video) this.video.muted = !want;
    if (this.audioEnabled === want) return;
    this.audioEnabled = want;
    // Re-negotiate MSE codecs so muted tiles consume zero audio bandwidth & zero go2rtc audio transcoding
    if (!this.destroyed && !this.suspended && !this.pausedByUser && !this.ecoMode && this.ws) {
      this.captureFrozenFrame();
      this._connect();
    }
  }

  _connect() {
    if (this.destroyed || this.suspended || this.pausedByUser || this.ecoMode) return;
    if (document.hidden) return;
    this._stopEcoLoop(true);
    this.cleanupConnection(true);
    this.onStatus("connecting", window.CctvI18n.t("Подключение...", "Connecting..."));

    const MS = window.MediaSource || window.ManagedMediaSource;
    if (!MS) {
      this.onStatus("error", window.CctvI18n.t("Браузер не поддерживает MSE", "Browser does not support MSE"));
      return;
    }

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${location.host}/api/ws/${this.cameraId}?quality=${encodeURIComponent(this.quality)}`;

    const now = Date.now();
    this.lastDataAt = now;
    this.lastBinaryAt = 0;
    this.lastVideoTime = -1;
    this.lastVideoFrames = -1;
    this.lastProgressAt = now;
    this.stallKicked = false;

    const ws = new WebSocket(wsUrl);
    ws.binaryType = "arraybuffer";
    this.ws = ws;
    // Start watchdog immediately so hanging TCP/WS handshakes are caught too
    this._startWatchdog();

    ws.onopen = () => {
      if (this.destroyed || this.ws !== ws) return;
      this.lastDataAt = Date.now();
      const candidateCodecs = [
        "avc1.640029",
        "avc1.64002A",
        "avc1.640033",
        "hvc1.1.6.L153.B0",
      ];
      if (this.audioEnabled) {
        candidateCodecs.push("mp4a.40.2", "mp4a.40.5", "flac", "opus");
      }
      const codecs = candidateCodecs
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
      const nowMs = Date.now();
      this.lastDataAt = nowMs;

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
      this.lastBinaryAt = nowMs;
      const chunk = new Uint8Array(ev.data);
      this.queue.push(chunk);
      this.queueBytes += chunk.byteLength;

      // Guard against runaway queue if browser MSE decoder stops draining
      if (this.queue.length > 48 || this.queueBytes > 6 * 1024 * 1024) {
        this._recoverStream("queue_overflow");
        return;
      }
      this.flushQueue();
    };

    ws.onerror = () => {
      // onclose will trigger reconnect
    };

    ws.onclose = (ev) => {
      if (this.destroyed || this.suspended || this.pausedByUser || this.ws !== ws) return;
      this._stopWatchdog();
      const code = ev ? ev.code : 0;
      if (code === 4401) {
        this.onStatus("error", window.CctvI18n.t("Сессия завершена — войдите снова", "Session ended — please sign in again"));
        return;
      }
      if (code === 4403) {
        this.onStatus("error", window.CctvI18n.t("Нет доступа к камере", "No access to this camera"));
        return;
      }
      if (code === 4404) {
        this.onStatus("error", window.CctvI18n.t("Камера отключена или удалена", "Camera disabled or removed"));
        try {
          window.dispatchEvent(new CustomEvent("cctv:camera-removed", { detail: { cameraId: this.cameraId } }));
        } catch {}
        return;
      }
      if (code === 4429) {
        this.reconnectDelay = Math.max(this.reconnectDelay, 6000);
        this.captureFrozenFrame();
        this.onStatus("error", window.CctvI18n.t("Слишком много открытых потоков — ожидание...", "Too many open streams — waiting..."));
        this.scheduleReconnect();
        return;
      }
      this.captureFrozenFrame();
      this.onStatus("error", window.CctvI18n.t("Нет сигнала — переподключение...", "No signal — reconnecting..."));
      this.scheduleReconnect();
    };
  }

  _recoverStream(_reason = "stall") {
    if (this.destroyed || this.suspended || this.pausedByUser || document.hidden) return;
    const now = Date.now();
    this.captureFrozenFrame();
    this.onStatus("connecting", window.CctvI18n.t("Восстановление потока...", "Recovering stream..."));
    if (now - this.lastRecoverAt < 3500) {
      // Avoid tight reconnect loops if NVR is continuously emitting broken frames
      this.cleanupConnection(true);
      this.scheduleReconnect();
      return;
    }
    this.lastRecoverAt = now;
    this._connect();
  }

  _startWatchdog() {
    this._stopWatchdog();
    this.watchdogTimer = setInterval(() => {
      if (this.destroyed || this.suspended || this.pausedByUser || document.hidden) return;
      const now = Date.now();

      // 1. Handshake / codec negotiation / first keyframe wait (DevLine/long-GOP NVRs can take 5-8s for first IDR)
      if (!this.sb) {
        if (now - this.lastDataAt > 15000) {
          this._recoverStream("connect_timeout");
        }
        return;
      }

      // 2. WebSocket stayed open, but stopped delivering media chunks
      const lastMedia = this.lastBinaryAt || this.lastDataAt;
      if (now - lastMedia > 12000) {
        this._recoverStream("no_data");
        return;
      }

      // 3. Browser silently paused playback (e.g. mobile power-saving / tab wake)
      if (this.video.paused && !this.pausedByUser) {
        this._tryAutoPlay();
      }

      // 4. Frozen video frame / stalled decoder detector (even if WS data keeps arriving)
      if (!this.video.paused) {
        const ct = Number.isFinite(this.video.currentTime) ? this.video.currentTime : 0;
        const qual = this.video.getVideoPlaybackQuality ? this.video.getVideoPlaybackQuality() : null;
        const frames = qual ? qual.totalVideoFrames : -1;
        const progressed =
          ct > this.lastVideoTime + 0.02 ||
          (frames >= 0 && this.lastVideoFrames >= 0 && frames > this.lastVideoFrames);

        if (progressed) {
          this.lastVideoTime = ct;
          this.lastVideoFrames = frames;
          this.lastProgressAt = now;
          this.stallKicked = false;
        } else {
          if (this.lastVideoTime < 0) {
            this.lastVideoTime = ct;
            this.lastVideoFrames = frames;
            this.lastProgressAt = now;
          }
          const stalledMs = now - this.lastProgressAt;
          if (stalledMs > 4500 && !this.stallKicked) {
            // Soft recovery: jump over any MSE buffer gap and snap to safe live cushion (0.35s)
            this.stallKicked = true;
            this._jumpBufferGap(true);
            // Anchor lastVideoTime at the post-seek position without resetting lastProgressAt
            // so the seek itself never fools the frozen-frame detector
            this.lastVideoTime = Number.isFinite(this.video.currentTime) ? this.video.currentTime : this.lastVideoTime;
            this._tryAutoPlay();
          } else if (stalledMs > 8500) {
            // Hard recovery: clean MSE + WS reconnect
            this._recoverStream("video_frozen");
          }
        }
      }
    }, 2500);
  }

  _stopWatchdog() {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  _jumpBufferGap(snapToLive = false) {
    try {
      const b = this.video && this.video.buffered;
      if (!b || b.length === 0) return false;
      const ct = this.video.currentTime;
      const lastEnd = b.end(b.length - 1);

      if (ct < b.start(0) - 0.05) {
        this.video.currentTime = Math.max(b.start(0), lastEnd - 0.35);
        return true;
      }
      for (let i = 0; i < b.length - 1; i++) {
        const gapStart = b.end(i);
        const gapEnd = b.start(i + 1);
        if (ct >= gapStart - 0.25 && ct < gapEnd) {
          this.video.currentTime = gapEnd + 0.03;
          return true;
        }
      }
      if (snapToLive && lastEnd - ct > 0.6) {
        // Keep 0.35s buffer cushion so low-FPS streams (e.g. 8fps DevLine) never starve immediately
        this.video.currentTime = Math.max(b.start(0), lastEnd - 0.35);
        return true;
      }
    } catch {}
    return false;
  }

  initMediaSource(MS, mimeType) {
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl);
      this.objectUrl = null;
    }
    this.queue = [];
    this.queueBytes = 0;
    this.sb = null;

    const ms = new MS();
    this.ms = ms;
    if (MS === window.ManagedMediaSource) {
      // Required by iOS Safari ManagedMediaSource before setting src
      this.video.disableRemotePlayback = true;
    }
    this.objectUrl = URL.createObjectURL(ms);
    this.video.src = this.objectUrl;
    this.video.muted = !this.audioEnabled;
    this.video.playsInline = true;
    this.video.playbackRate = 1.0;

    if (this._onFirstPlay) {
      this.video.removeEventListener("playing", this._onFirstPlay);
      this._onFirstPlay = null;
    }
    if (this._onVideoError) {
      this.video.removeEventListener("error", this._onVideoError);
      this._onVideoError = null;
    }

    this._onFirstPlay = () => {
      this.reconnectDelay = 2000;
      this.lastProgressAt = Date.now();
      this.stallKicked = false;
      this.clearPoster();
      if (this._onFirstPlay) {
        this.video.removeEventListener("playing", this._onFirstPlay);
        this._onFirstPlay = null;
      }
    };
    this.video.addEventListener("playing", this._onFirstPlay);

    this._onVideoError = () => {
      if (this.destroyed || this.ms !== ms || this.suspended || this.pausedByUser) return;
      this._recoverStream("video_error");
    };
    this.video.addEventListener("error", this._onVideoError);

    ms.addEventListener("sourceclose", () => {
      if (this.destroyed || this.ms !== ms || this.suspended || this.pausedByUser) return;
      this._recoverStream("sourceclose");
    });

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
          sb.addEventListener("error", () => {
            if (this.destroyed || this.sb !== sb) return;
            this._recoverStream("sb_error");
          });
          this.sb = sb;
          this.lastProgressAt = Date.now();
          this.onStatus("online", "");
          this._tryAutoPlay();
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
      this.queueBytes = 0;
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
      this.queueBytes = 0;
    }

    try {
      this.sb.appendBuffer(payload);
    } catch (err) {
      // QuotaExceededError or decode error -> restart stream cleanly
      this._recoverStream("append_error");
    }
  }

  trimBuffer() {
    if (!this.sb || this.sb.updating || !this.video.buffered || this.video.buffered.length === 0) return;

    const end = this.video.buffered.end(this.video.buffered.length - 1);
    const start = this.video.buffered.start(0);

    // Warm GOP Hub fast-start: buffered media may begin at non-zero tfdt (e.g. 120.0s).
    // Jump immediately onto the buffered GOP before readyState stalls at currentTime=0!
    if (!document.hidden && !this.pausedByUser && this.video.currentTime < start - 0.05) {
      this.video.currentTime = Math.max(start, end - 0.35);
      this._tryAutoPlay();
    }

    // While tab is briefly hidden (grace window before background suspend) or paused, keep SourceBuffer lean
    if (document.hidden || this.video.paused) {
      if (end - start > 10) {
        try {
          this.sb.remove(start, end - 3);
        } catch {}
      }
      return;
    }

    // Jump across dropped-frame MSE gaps before checking live edge
    this._jumpBufferGap(false);

    const lag = end - this.video.currentTime;

    // Smooth playbackRate catch-up instead of frequent hard seeks!
    // Hard-seeking long-GOP / low-FPS streams (e.g. DevLine 8fps, 5-8s GOP) forces H.264 decoder
    // flush + full GOP re-decode, causing visible stutters; gentle 1.06x-1.15x speedup keeps
    // latency low smoothly with a safe 0.35s jitter cushion, only jumping on large >3s drift.
    if (lag > 3.0) {
      this.video.playbackRate = 1.0;
      this.video.currentTime = Math.max(start, end - 0.35);
    } else if (lag > 1.6) {
      if (this.video.playbackRate !== 1.15) this.video.playbackRate = 1.15;
    } else if (lag > 0.9) {
      if (this.video.playbackRate !== 1.06) this.video.playbackRate = 1.06;
    } else if (lag < 0.45) {
      if (this.video.playbackRate !== 1.0) this.video.playbackRate = 1.0;
    }

    // Tight memory footprint: keep enough behind playhead (>=2.5s) to stay smooth on long GOPs
    if (this.video.currentTime - start > 8) {
      try {
        this.sb.remove(start, this.video.currentTime - 2.5);
      } catch {
        // ignore if busy
      }
    }
  }

  /**
   * Called when tab becomes visible quickly (before suspend fired) or network comes back online.
   * Ensures playback resumes without unnecessary reconnect if WS is healthy.
   */
  nudgeOnVisible(forceReconnectIfClosed = false) {
    if (this.destroyed || this.suspended || this.pausedByUser || document.hidden) return;
    if (this.ecoMode) {
      if (!this.ecoTimer && !this.ecoAbort) {
        this._startEcoLoop(0);
      }
      return;
    }
    if (!this.ws || this.ws.readyState >= 2) {
      if (forceReconnectIfClosed || this.reconnectTimer) {
        this.reconnectDelay = 2000;
        this._connect();
      }
      return;
    }
    if (this.sb) {
      this._jumpBufferGap(true);
      this._tryAutoPlay();
      this.lastProgressAt = Date.now();
      this.stallKicked = false;
    }
  }

  /**
   * True zero-bandwidth user pause: freezes current frame into lightweight poster
   * and closes WS + MSE so go2rtc/NVR/GPU load drops to 0%.
   */
  pauseLive() {
    if (this.destroyed || this.pausedByUser) return;
    this.pausedByUser = true;
    if (this.ecoMode) {
      this._stopEcoLoop(false);
    } else {
      // Keep full-res frozen frame on manual pause so user can still take a crisp snapshot
      this.captureFrozenFrame(0, 0.9);
      this.cleanupConnection(true);
    }
    this.onStatus("paused", window.CctvI18n.t("Пауза", "Paused"));
  }

  resumeLive() {
    if (this.destroyed) return;
    this.pausedByUser = false;
    if (this.suspended) return;
    this.start(0);
  }

  /**
   * Game-engine culling (background tab / scrolled off-screen):
   * tracks independent reasons in a Set so tab-hide + scroll never conflict.
   */
  suspend(reason = "bg") {
    if (this.destroyed) return;
    const wasSuspended = this.suspendReasons.size > 0;
    this.suspendReasons.add(reason);
    if (wasSuspended) return;
    if (!this.pausedByUser) {
      if (this.ecoMode) {
        this._stopEcoLoop(false);
      } else {
        this.captureFrozenFrame();
        this.cleanupConnection(true);
      }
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
    if (this.ecoMode) {
      if (!this.ecoTimer && !this.ecoAbort) this._startEcoLoop(delayMs);
      return;
    }
    if (!this.ws && !this.startDelayTimer) {
      this.start(delayMs);
    }
  }

  scheduleReconnect() {
    if (this.destroyed || this.suspended || this.pausedByUser || this.ecoMode || document.hidden) return;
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
    if (this.ecoMode) {
      this._startEcoLoop(0);
      return;
    }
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
    if (this._onVideoError) {
      this.video.removeEventListener("error", this._onVideoError);
      this._onVideoError = null;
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
    this.queueBytes = 0;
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
    this._stopEcoLoop(true);
    this.cleanupConnection(false);
  }
}

window.CCTVPlayer = CCTVPlayer;
