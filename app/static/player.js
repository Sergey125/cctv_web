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
    this.activeQuality = this.quality;
    this.onStatus = onStatus || (() => {});
    this.ws = null;
    this.ms = null;
    this.sb = null;
    this.queue = [];
    this.queueBytes = 0;
    this.destroyed = false;
    this.suspendReasons = new Set();
    this.pausedByUser = false;
    this.backgroundPage = false;
    this.audioEnabled = false;
    this.activeAudio = false;
    this.ecoMode = false;
    this.ecoIntervalMs = 1500;
    this.ecoTimer = null;
    this.ecoAbort = null;
    this.ecoObjectUrl = null;
    this.ecoImgEl = null;
    this.ecoFailCount = 0;
    this.reconnectTimer = null;
    this.startDelayTimer = null;
    this.connectingBadgeTimer = null;
    this.watchdogTimer = null;
    this.reconnectDelay = 2000;
    this.objectUrl = null;
    this.lastDataAt = 0;
    this.lastBinaryAt = 0;
    this.lastVideoTime = -1;
    this.lastVideoFrames = -1;
    this.lastProgressAt = 0;
    this.lastTrimAt = 0;
    this.stallKicked = false;
    this.lastRecoverAt = 0;
    this._onFirstPlay = null;
    this._onVideoError = null;
    this._staging = null;
    this.onVideoSwap = null;
    this.onSwitching = null;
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
      let nextDelay = this.backgroundPage ? Math.max(this.ecoIntervalMs * 2, 3000) : this.ecoIntervalMs;
      try {
        const res = await fetch(
          `/api/snapshot/${this.cameraId}?quality=${encodeURIComponent(this.quality)}&t=${Date.now()}`,
          { credentials: "same-origin", cache: "no-store", signal: ctrl.signal }
        );
        if (this.destroyed || this.suspended || this.pausedByUser || !this.ecoMode) return;
        if (res.status === 401) {
          this.onStatus("error", window.CctvI18n.t("Сессия завершена — войдите снова", "Session ended — please sign in again"));
          try { window.dispatchEvent(new CustomEvent("cctv:session-expired")); } catch {}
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
        this.ecoFailCount = 0;
        this.clearPoster();
        this.onStatus("online", "");
      } catch (err) {
        if (err && err.name === "AbortError") return;
        this.ecoFailCount += 1;
        nextDelay = 4500;
        if (!this.ecoObjectUrl || this.ecoFailCount >= 3) {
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
      this._cancelStaging();
      this.captureFrozenFrame();
      this.cleanupConnection(true);
      if (!this.destroyed && !this.suspended && !this.pausedByUser && !document.hidden) {
        this._startEcoLoop(delayMs);
      }
    } else {
      // Keep the crisp Eco <img> visible on screen while live MSE connects underneath (zero black flash!)
      clearTimeout(this.ecoTimer);
      this.ecoTimer = null;
      if (this.ecoAbort) {
        try { this.ecoAbort.abort(); } catch {}
        this.ecoAbort = null;
      }
      if (!this.destroyed && !this.suspended && !this.pausedByUser && !document.hidden) {
        this.start(delayMs);
      }
    }
  }

  _buildCandidateCodecs(MS) {
    const candidateCodecs = [
      "avc1.640029",
      "avc1.64002A",
      "avc1.640033",
      "hvc1.1.6.L153.B0",
    ];
    if (this.audioEnabled) {
      candidateCodecs.push("mp4a.40.2", "mp4a.40.5", "flac", "opus");
    }
    return candidateCodecs
      .filter((c) => {
        try {
          return MS.isTypeSupported(`video/mp4; codecs="${c}"`);
        } catch {
          return false;
        }
      })
      .join(",");
  }

  _canSeamlessSwap() {
    return Boolean(
      !this.destroyed &&
      !this.suspended &&
      !this.pausedByUser &&
      !this.ecoMode &&
      !document.hidden &&
      this.ws &&
      this.sb &&
      this.video &&
      this.video.parentElement &&
      this.video.videoWidth > 0 &&
      this.video.readyState >= 2
    );
  }

  _notifySwitching(active, reverted = false) {
    if (typeof this.onSwitching === "function") {
      try { this.onSwitching(active, reverted); } catch {}
    }
  }

  _cancelStaging(reverted = false) {
    const st = this._staging;
    if (!st) return;
    this._staging = null;
    clearTimeout(st.timeoutTimer);
    if (st.ws) {
      try {
        st.ws.onopen = null;
        st.ws.onmessage = null;
        st.ws.onerror = null;
        st.ws.onclose = null;
        st.ws.close();
      } catch {}
    }
    if (st.video) {
      try {
        if (st.onReady) {
          st.video.removeEventListener("playing", st.onReady);
          st.video.removeEventListener("loadeddata", st.onReady);
          st.video.removeEventListener("canplay", st.onReady);
          st.video.removeEventListener("timeupdate", st.onReady);
        }
        st.video.pause();
        st.video.removeAttribute("src");
        st.video.load();
        st.video.remove();
      } catch {}
    }
    if (st.objectUrl) {
      try { URL.revokeObjectURL(st.objectUrl); } catch {}
    }
    this._notifySwitching(false, reverted);
  }

  _commitStaging(st) {
    if (this._staging !== st || this.destroyed) return;
    this._staging = null;
    clearTimeout(st.timeoutTimer);

    const oldVideo = this.video;
    const oldWs = this.ws;
    const oldObjectUrl = this.objectUrl;
    const newVideo = st.video;

    if (st.onReady) {
      newVideo.removeEventListener("playing", st.onReady);
      newVideo.removeEventListener("loadeddata", st.onReady);
      newVideo.removeEventListener("canplay", st.onReady);
      newVideo.removeEventListener("timeupdate", st.onReady);
      st.onReady = null;
    }

    // Transfer exact DOM identity, classes, and current digital zoom/pan transform onto the live new <video>
    if (oldVideo) {
      if (this._onFirstPlay) {
        oldVideo.removeEventListener("playing", this._onFirstPlay);
        this._onFirstPlay = null;
      }
      if (this._onVideoError) {
        oldVideo.removeEventListener("error", this._onVideoError);
        this._onVideoError = null;
      }
      const oldId = oldVideo.id;
      const oldCls = (oldVideo.className || "").replace(/\bstaging-video\b/g, "").trim();
      const oldTransform = oldVideo.style.transform || "";
      oldVideo.id = "";
      oldVideo.muted = true;
      if (oldId) newVideo.id = oldId;
      newVideo.className = oldCls;
      newVideo.style.transform = oldTransform;
    } else {
      newVideo.classList.remove("staging-video");
    }

    newVideo.muted = this.backgroundPage || !this.audioEnabled;
    newVideo.playbackRate = 1.0;

    // Promote staging transport & MSE state to primary BEFORE closing old stream (0ms cut, zero black frame!)
    this.video = newVideo;
    this.activeQuality = this.quality;
    this.activeAudio = this.audioEnabled;
    this.ws = st.ws;
    this.ms = st.ms;
    this.sb = st.sb;
    this.objectUrl = st.objectUrl;
    this.queue = st.queue;
    this.queueBytes = st.queueBytes;
    this.reconnectDelay = 2000;
    const now = Date.now();
    this.lastDataAt = now;
    this.lastBinaryAt = now;
    this.lastProgressAt = now;
    this.lastVideoTime = -1;
    this.lastVideoFrames = -1;
    this.lastTrimAt = 0;
    this.stallKicked = false;
    if (newVideo.paused) this._tryAutoPlay();

    const committedMs = st.ms;
    this._onVideoError = () => {
      if (this.destroyed || this.ms !== committedMs || this.suspended || this.pausedByUser) return;
      this._recoverStream("video_error");
    };
    newVideo.addEventListener("error", this._onVideoError);

    // Tear down old stream & old <video> cleanly after new frame is already visible
    if (oldWs) {
      try {
        oldWs.onopen = null;
        oldWs.onmessage = null;
        oldWs.onerror = null;
        oldWs.onclose = null;
        oldWs.close();
      } catch {}
    }
    if (oldVideo) {
      try {
        oldVideo.pause();
        oldVideo.removeAttribute("src");
        oldVideo.load();
        oldVideo.remove();
      } catch {}
    }
    if (oldObjectUrl) {
      try { URL.revokeObjectURL(oldObjectUrl); } catch {}
    }

    this._stopEcoLoop(true);
    this._startWatchdog();
    this.onStatus("online", "");
    this._notifySwitching(false, false);

    if (typeof this.onVideoSwap === "function") {
      try { this.onVideoSwap(newVideo, oldVideo); } catch {}
    }
    if (!this.backgroundPage && window.CctvOsd && newVideo.parentElement) {
      const clk = newVideo.parentElement.querySelector(".cam-osd-clock");
      if (clk && !clk.classList.contains("hidden")) {
        window.CctvOsd.sampleAndAdapt(clk, true);
      }
    }
    this.flushQueue();
  }

  _connectSeamless(prevQuality, prevAudio, fallbackDirectOnFail = false) {
    this._cancelStaging(false);
    const MS = window.MediaSource || window.ManagedMediaSource;
    const parent = this.video && this.video.parentElement;
    if (!MS || !parent) {
      this.captureFrozenFrame();
      this._connect();
      return;
    }

    const stVideo = document.createElement("video");
    stVideo.autoplay = true;
    stVideo.muted = true; // Always muted while staging behind primary video (zero double-audio echo)
    stVideo.playsInline = true;
    stVideo.className = ((this.video.className || "").replace(/\bstaging-video\b/g, "").trim() + " staging-video").trim();
    stVideo.style.transform = this.video.style.transform || "";
    if (MS === window.ManagedMediaSource) {
      stVideo.disableRemotePlayback = true;
    }
    // Insert behind opaque primary <video> with opacity: 1 so Chrome/Yandex NEVER pause hidden-video decoding!
    this.video.insertAdjacentElement("beforebegin", stVideo);

    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    const wsUrl = `${proto}//${location.host}/api/ws/${this.cameraId}?quality=${encodeURIComponent(this.quality)}`;
    const stWs = new WebSocket(wsUrl);
    stWs.binaryType = "arraybuffer";

    const st = {
      ws: stWs,
      video: stVideo,
      ms: null,
      sb: null,
      objectUrl: null,
      queue: [],
      queueBytes: 0,
      prevQuality,
      prevAudio,
      fallbackDirectOnFail: Boolean(fallbackDirectOnFail),
      onReady: null,
      timeoutTimer: null,
    };
    this._staging = st;
    this._notifySwitching(true, false);

    const abortStaging = () => {
      if (this._staging !== st) return;
      if (st.fallbackDirectOnFail) {
        // Explicit user SD<->HD / audio switch: if NVR refused concurrent sub+main on same channel,
        // fall back cleanly to direct break-before-make switch so user click ALWAYS succeeds!
        this._cancelStaging(false);
        this.captureFrozenFrame();
        this._connect();
        return;
      }
      // Automatic background upgrade failed: keep already-playing stream uninterrupted and stop blinking!
      if (this.ws && this.sb && this.video && this.video.readyState >= 2) {
        this.quality = st.prevQuality;
        this.audioEnabled = st.prevAudio;
        if (this.video) this.video.muted = !this.audioEnabled;
        this._cancelStaging(true);
      } else {
        this._cancelStaging(false);
        this.captureFrozenFrame();
        this._connect();
      }
    };

    st.timeoutTimer = setTimeout(abortStaging, 10000);

    const stFlush = () => {
      if (this._staging !== st) return;
      if (!st.sb || st.sb.updating || st.queue.length === 0) return;
      if (!st.ms || st.ms.readyState !== "open") return;
      let payload;
      if (st.queue.length === 1) {
        payload = st.queue.pop();
        st.queueBytes = 0;
      } else {
        let totalLen = 0;
        for (const ch of st.queue) totalLen += ch.byteLength;
        payload = new Uint8Array(totalLen);
        let offset = 0;
        for (const ch of st.queue) {
          payload.set(ch, offset);
          offset += ch.byteLength;
        }
        st.queue = [];
        st.queueBytes = 0;
      }
      try {
        st.sb.appendBuffer(payload);
      } catch {
        abortStaging();
      }
    };

    st.onReady = () => {
      if (this._staging !== st) return;
      if (stVideo.videoWidth > 0 && stVideo.readyState >= 2) {
        this._commitStaging(st);
        return;
      }
      if (stVideo.paused) {
        stVideo.play().then(() => {
          if (this._staging === st && stVideo.videoWidth > 0 && stVideo.readyState >= 2) {
            this._commitStaging(st);
          }
        }).catch(() => {});
      }
    };
    stVideo.addEventListener("playing", st.onReady);
    stVideo.addEventListener("loadeddata", st.onReady);
    stVideo.addEventListener("canplay", st.onReady);
    stVideo.addEventListener("timeupdate", st.onReady);

    stWs.onopen = () => {
      if (this._staging !== st) return;
      stWs.send(JSON.stringify({ type: "mse", value: this._buildCandidateCodecs(MS) }));
    };

    stWs.onmessage = (ev) => {
      if (this.destroyed) return;
      // After commit, seamlessly drive the primary CCTVPlayer instance!
      if (this.ws === stWs && this._staging !== st) {
        this._handlePrimaryWsMessage(MS, stWs, ev);
        return;
      }
      if (this._staging !== st) return;

      if (typeof ev.data === "string") {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === "mse" && msg.value) {
          const stMs = new MS();
          st.ms = stMs;
          st.objectUrl = URL.createObjectURL(stMs);
          stVideo.src = st.objectUrl;
          stMs.addEventListener("sourceclose", () => {
            if (this._staging === st) {
              abortStaging();
            } else if (!this.destroyed && this.ms === stMs && !this.suspended && !this.pausedByUser) {
              this._recoverStream("sourceclose");
            }
          });
          stMs.addEventListener(
            "sourceopen",
            () => {
              if (this._staging !== st) return;
              try {
                const stSb = stMs.addSourceBuffer(msg.value);
                stSb.mode = "segments";
                stSb.addEventListener("updateend", () => {
                  if (this._staging === st) {
                    if (stVideo.buffered && stVideo.buffered.length > 0) {
                      const bStart = stVideo.buffered.start(0);
                      const bEnd = stVideo.buffered.end(stVideo.buffered.length - 1);
                      // Strictly align currentTime into buffered range (fixes cold streams starting at tfdt=0.04s!)
                      if (stVideo.currentTime < bStart) {
                        stVideo.currentTime = Math.max(bStart, bEnd - 0.6);
                      }
                      if (stVideo.paused) {
                        stVideo.play().then(() => {
                          if (this._staging === st && stVideo.videoWidth > 0 && stVideo.readyState >= 2) {
                            this._commitStaging(st);
                          }
                        }).catch(() => {});
                      }
                      if (stVideo.videoWidth > 0 && stVideo.readyState >= 2) {
                        this._commitStaging(st);
                        return;
                      }
                    }
                    stFlush();
                  } else if (!this.destroyed && this.sb === stSb) {
                    this.trimBuffer();
                    this.flushQueue();
                  }
                });
                stSb.addEventListener("error", () => {
                  if (this._staging === st) {
                    abortStaging();
                  } else if (!this.destroyed && this.sb === stSb) {
                    this._recoverStream("sb_error");
                  }
                });
                st.sb = stSb;
                stFlush();
              } catch {
                abortStaging();
              }
            },
            { once: true }
          );
        } else if (msg.type === "error") {
          abortStaging();
        }
        return;
      }

      const chunk = new Uint8Array(ev.data);
      st.queue.push(chunk);
      st.queueBytes += chunk.byteLength;
      if (st.queue.length > 180 || st.queueBytes > 16 * 1024 * 1024) {
        abortStaging();
        return;
      }
      stFlush();
    };

    stWs.onerror = () => {
      if (this._staging === st) abortStaging();
    };

    stWs.onclose = (ev) => {
      if (this._staging === st) {
        abortStaging();
        return;
      }
      if (this.ws === stWs) {
        this._handlePrimaryWsClose(stWs, ev);
      }
    };
  }

  setBackgroundPage(isBg) {
    const next = Boolean(isBg);
    const changed = this.backgroundPage !== next;
    this.backgroundPage = next;
    if (this.video) {
      this.video.muted = this.backgroundPage || !this.audioEnabled;
    }
    if (changed && !this.backgroundPage && !this.destroyed && !this.suspended && !this.pausedByUser && !document.hidden) {
      if (this.ecoMode) {
        // Refresh Eco snapshot right away when a preloaded page becomes visible
        if (!this.ecoAbort) this._startEcoLoop(0);
      } else if (this.video) {
        if (this.video.paused) this._tryAutoPlay();
        if (this.sb) this._jumpBufferGap(true);
      }
    }
  }

  setAudioEnabled(enabled) {
    const want = Boolean(enabled);
    if (this.audioEnabled === want) {
      if (this.video) this.video.muted = this.backgroundPage || !want;
      return;
    }
    this.audioEnabled = want;
    if (this.video) this.video.muted = this.backgroundPage || !want;
    if (this._staging && this.audioEnabled === this.activeAudio && this.quality === this.activeQuality) {
      this._cancelStaging(false);
      return;
    }
    // Re-negotiate MSE codecs seamlessly while current video keeps playing live!
    if (!this.destroyed && !this.suspended && !this.pausedByUser && !this.ecoMode && this.ws) {
      if (this._canSeamlessSwap()) {
        this._connectSeamless(this.activeQuality, this.activeAudio, true);
      } else {
        this.captureFrozenFrame();
        this._connect();
      }
    }
  }

  _handlePrimaryWsMessage(MS, ws, ev) {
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
  }

  _handlePrimaryWsClose(ws, ev) {
    if (this.destroyed || this.suspended || this.pausedByUser || this.ws !== ws) return;
    this._stopWatchdog();
    const code = ev ? ev.code : 0;
    if (code === 4401) {
      this.onStatus("error", window.CctvI18n.t("Сессия завершена — войдите снова", "Session ended — please sign in again"));
      try { window.dispatchEvent(new CustomEvent("cctv:session-expired")); } catch {}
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
  }

  _connect() {
    if (this.destroyed || this.suspended || this.pausedByUser || this.ecoMode) return;
    if (document.hidden) return;
    this._cancelStaging(false);
    this.cleanupConnection(true);
    this.activeQuality = this.quality;
    this.activeAudio = this.audioEnabled;
    const hasVisualCover = Boolean((this.video && this.video.poster) || (this.ecoImgEl && !this.ecoImgEl.classList.contains("hidden")));
    if (hasVisualCover) {
      // Delay "Connecting..." badge when a frozen frame/Eco image is already visible so warm GOP switches (<50ms) never flash
      this.connectingBadgeTimer = setTimeout(() => {
        this.connectingBadgeTimer = null;
        if (!this.destroyed && !this.suspended && !this.pausedByUser && !this.sb) {
          this.onStatus("connecting", window.CctvI18n.t("Подключение...", "Connecting..."));
        }
      }, 320);
    } else {
      this.onStatus("connecting", window.CctvI18n.t("Подключение...", "Connecting..."));
    }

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
      ws.send(JSON.stringify({ type: "mse", value: this._buildCandidateCodecs(MS) }));
    };

    ws.onmessage = (ev) => this._handlePrimaryWsMessage(MS, ws, ev);

    ws.onerror = () => {
      // onclose will trigger reconnect
    };

    ws.onclose = (ev) => this._handlePrimaryWsClose(ws, ev);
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
        this.video.currentTime = Math.max(b.start(0), lastEnd - 0.6);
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
      if (snapToLive && lastEnd - ct > 1.2) {
        // Keep 0.60s buffer cushion so low-FPS / bursty streams (e.g. 8fps DevLine) stay silky smooth
        this.video.currentTime = Math.max(b.start(0), lastEnd - 0.6);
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
    this.video.muted = this.backgroundPage || !this.audioEnabled;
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
      this._stopEcoLoop(true);
      if (!this.backgroundPage && window.CctvOsd && this.video && this.video.parentElement) {
        const clk = this.video.parentElement.querySelector(".cam-osd-clock");
        if (clk && !clk.classList.contains("hidden")) {
          window.CctvOsd.sampleAndAdapt(clk, true);
        }
      }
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
          clearTimeout(this.connectingBadgeTimer);
          this.connectingBadgeTimer = null;
          this.lastProgressAt = Date.now();
          this.lastTrimAt = 0;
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

    // Warm GOP Hub & cold-start fast-align: ensure currentTime is strictly inside buffered range
    // (fixes cold streams whose first tfdt is 0.03-0.04s stalling at currentTime=0)
    if (!document.hidden && !this.pausedByUser && (this.video.currentTime < start - 0.05 || (this.video.readyState < 2 && this.video.currentTime < start))) {
      this.video.currentTime = Math.max(start, end - 0.6);
      this._tryAutoPlay();
      return;
    }

    // Throttle regular buffer housekeeping to 2 Hz (instead of 25 Hz per camera) to avoid main-thread churn
    const now = Date.now();
    if (now - this.lastTrimAt < 500) return;
    this.lastTrimAt = now;

    // While tab is briefly hidden (grace window before background suspend) or paused, keep SourceBuffer lean
    if (document.hidden || this.video.paused) {
      if (end - start > 14) {
        try {
          this.sb.remove(start, end - 5);
        } catch {}
      }
      return;
    }

    // Jump across dropped-frame MSE gaps before checking live edge
    this._jumpBufferGap(false);

    const lag = end - this.video.currentTime;

    // Rock-solid 1.0x playback for normal live jitter; only apply ultra-gentle catch-up on real drift
    // so bursty / low-FPS streams (DevLine, AltCam, Tantos) never oscillate or starve.
    if (lag > 4.0) {
      this.video.playbackRate = 1.0;
      this.video.currentTime = Math.max(start, end - 0.6);
    } else if (lag > 2.4) {
      if (this.video.playbackRate !== 1.08) this.video.playbackRate = 1.08;
    } else if (lag > 1.5) {
      if (this.video.playbackRate !== 1.03) this.video.playbackRate = 1.03;
    } else if (lag < 0.85) {
      if (this.video.playbackRate !== 1.0) this.video.playbackRate = 1.0;
    }

    // Keep >=12s behind playhead so SourceBuffer.remove() NEVER cuts into an active 3-10s H.264 GOP
    if (this.video.currentTime - start > 24) {
      try {
        this.sb.remove(start, this.video.currentTime - 12);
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

  setQuality(quality, manual = false) {
    if (this.quality === quality && !this._staging) return;
    this.quality = quality;
    if (this.destroyed || this.suspended || this.pausedByUser) return;
    if (this.ecoMode) {
      this.activeQuality = quality;
      this._startEcoLoop(0);
      return;
    }
    // If requested quality is already actively playing while a different staging swap is in progress, just cancel staging (0ms!)
    if (this._staging && quality === this.activeQuality && this.audioEnabled === this.activeAudio) {
      this._cancelStaging(false);
      return;
    }
    if (quality === this.activeQuality && this.ws && this.sb) {
      return;
    }
    // Make-Before-Break: keep the current live stream playing continuously while the new quality
    // connects & decodes its first frame behind the active video, then atomically cut over!
    if (this._canSeamlessSwap()) {
      this._connectSeamless(this.activeQuality, this.activeAudio, manual);
      return;
    }
    this.captureFrozenFrame();
    this._connect();
  }

  cleanupConnection(keepPoster = false) {
    this._cancelStaging(false);
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    clearTimeout(this.startDelayTimer);
    this.startDelayTimer = null;
    clearTimeout(this.connectingBadgeTimer);
    this.connectingBadgeTimer = null;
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

/**
 * Hardware-NVR-style adaptive OSD clock renderer:
 * - Zero background box (transparent floating digits that never obscure the image)
 * - Samples the actual video / Eco-snapshot pixels directly behind each timestamp segment
 *   (accounting for object-fit: contain/cover letterboxing & digital zoom) using a single
 *   reusable 40x6 offscreen canvas (~0.03 ms per tile)
 * - Switches each segment independently between crisp white (on dark scenes) and crisp black
 *   (on bright walls/snow/sky) with hysteresis to prevent flickering
 */
window.CctvOsd = (() => {
  const W = 40;
  const H = 6;
  const SEG_SLICES = [
    [0, 5],   // DD.MM
    [5, 10],  // .YYYY
    [10, 13], //  HH
    [13, 16], // :MM
    [16, 19], // :SS
  ];
  const COL_RANGES = [
    [0, 11],
    [11, 21],
    [21, 27],
    [27, 34],
    [34, 40],
  ];
  let canvas = null;
  let ctx = null;
  const SAMPLE_INTERVAL_MS = 4500; // Re-sample brightness at most once per 4.5s per camera
  const STEP_DELAY_MS = 280;       // Stagger GPU readbacks to at most 1 camera per 280ms (zero stutter!)
  const pendingQueue = [];
  const pendingSet = new Set();
  let drainTimer = null;

  function ensureCanvas() {
    if (!canvas) {
      canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      ctx = canvas.getContext("2d", { willReadFrequently: true });
    }
    return ctx;
  }

  function ensureSegments(clockEl) {
    let segs = clockEl._osdSegs;
    if (segs && segs.length === SEG_SLICES.length && segs[0].parentNode === clockEl) {
      return segs;
    }
    clockEl.textContent = "";
    segs = [];
    for (let i = 0; i < SEG_SLICES.length; i++) {
      const sp = document.createElement("span");
      sp.className = "osd-seg";
      clockEl.appendChild(sp);
      segs.push(sp);
    }
    clockEl._osdSegs = segs;
    return segs;
  }

  function findActiveMedia(clockEl) {
    const parent = clockEl && clockEl.parentElement;
    if (!parent) return null;
    const eco = parent.querySelector(".eco-snap-img:not(.hidden)");
    if (eco && eco.naturalWidth > 0 && eco.naturalHeight > 0) {
      return { el: eco, vw: eco.naturalWidth, vh: eco.naturalHeight, isCover: false };
    }
    const vid = parent.querySelector("video:not(.hidden):not(.staging-video)");
    if (vid && vid.videoWidth > 0 && vid.videoHeight > 0 && vid.readyState >= 2) {
      const isCover = parent.classList.contains("mob-card-media");
      return { el: vid, vw: vid.videoWidth, vh: vid.videoHeight, isCover };
    }
    return null;
  }

  function sampleNow(clockEl) {
    if (!clockEl || !clockEl.isConnected || clockEl.classList.contains("hidden") || document.hidden) return;
    const media = findActiveMedia(clockEl);
    if (!media) return;
    const clockRect = clockEl.getBoundingClientRect();
    if (clockRect.width < 8 || clockRect.height < 4) return;
    const srcRect = media.el.getBoundingClientRect();
    if (srcRect.width < 8 || srcRect.height < 8) return;

    const c2d = ensureCanvas();
    if (!c2d) return;

    const scale = media.isCover
      ? Math.max(srcRect.width / media.vw, srcRect.height / media.vh)
      : Math.min(srcRect.width / media.vw, srcRect.height / media.vh);
    if (!(scale > 0)) return;

    const drawW = media.vw * scale;
    const drawH = media.vh * scale;
    const mediaLeft = srcRect.left + (srcRect.width - drawW) / 2;
    const mediaTop = srcRect.top + (srcRect.height - drawH) / 2;
    const mediaRight = mediaLeft + drawW;
    const mediaBottom = mediaTop + drawH;

    const ix1 = Math.max(clockRect.left, mediaLeft);
    const iy1 = Math.max(clockRect.top, mediaTop);
    const ix2 = Math.min(clockRect.right, mediaRight);
    const iy2 = Math.min(clockRect.bottom, mediaBottom);

    try {
      // Letterbox / outside-video pixels default to black (luma=0 -> white text)
      c2d.fillStyle = "#000000";
      c2d.fillRect(0, 0, W, H);
      if (ix2 > ix1 + 0.5 && iy2 > iy1 + 0.5) {
        const sx = (ix1 - mediaLeft) / scale;
        const sy = (iy1 - mediaTop) / scale;
        const sw = (ix2 - ix1) / scale;
        const sh = (iy2 - iy1) / scale;
        const dx = ((ix1 - clockRect.left) / clockRect.width) * W;
        const dy = ((iy1 - clockRect.top) / clockRect.height) * H;
        const dw = ((ix2 - ix1) / clockRect.width) * W;
        const dh = ((iy2 - iy1) / clockRect.height) * H;
        c2d.drawImage(media.el, sx, sy, sw, sh, dx, dy, dw, dh);
      }
      const data = c2d.getImageData(0, 0, W, H).data;
      const segs = ensureSegments(clockEl);
      for (let s = 0; s < segs.length; s++) {
        const [c0, c1] = COL_RANGES[s];
        let sum = 0;
        let cnt = 0;
        for (let y = 0; y < H; y++) {
          const rowOff = y * W;
          for (let x = c0; x < c1; x++) {
            const p = (rowOff + x) * 4;
            sum += 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
            cnt++;
          }
        }
        const avgL = cnt > 0 ? sum / cnt : 0;
        const sp = segs[s];
        const prev = sp.dataset.osdTone;
        let dark;
        if (prev === "dark") {
          dark = avgL >= 118;
        } else if (prev === "light") {
          dark = avgL > 142;
        } else {
          dark = avgL > 130;
        }
        sp.dataset.osdTone = dark ? "dark" : "light";
        sp.classList.toggle("osd-dark", dark);
      }
      clockEl._osdLastSampleAt = Date.now();
    } catch {
      // Ignore tainted canvas / transient decode errors
    }
  }

  function drainQueue() {
    drainTimer = null;
    if (document.hidden || pendingQueue.length === 0) {
      pendingQueue.length = 0;
      pendingSet.clear();
      return;
    }
    const el = pendingQueue.shift();
    pendingSet.delete(el);
    sampleNow(el);
    if (pendingQueue.length > 0) {
      drainTimer = setTimeout(drainQueue, STEP_DELAY_MS);
    }
  }

  function sampleAndAdapt(clockEl, immediate = false) {
    if (!clockEl || clockEl.classList.contains("hidden") || document.hidden) return;
    if (immediate) {
      // Defer 1 tick out of hot playback callback, then sample once
      setTimeout(() => sampleNow(clockEl), 60);
      return;
    }
    const last = clockEl._osdLastSampleAt || 0;
    if (Date.now() - last < SAMPLE_INTERVAL_MS) return;
    if (pendingSet.has(clockEl)) return;
    pendingSet.add(clockEl);
    pendingQueue.push(clockEl);
    if (!drainTimer) {
      drainTimer = setTimeout(drainQueue, 80);
    }
  }

  function update(clockEl, stampText, allowSample = true) {
    if (!clockEl) return;
    const str = String(stampText || "");
    const segs = ensureSegments(clockEl);
    for (let i = 0; i < SEG_SLICES.length; i++) {
      const [a, b] = SEG_SLICES[i];
      const part = i === SEG_SLICES.length - 1 ? str.slice(a) : str.slice(a, b);
      if (segs[i].textContent !== part) segs[i].textContent = part;
    }
    if (allowSample && !clockEl.classList.contains("hidden")) {
      sampleAndAdapt(clockEl, false);
    }
  }

  return { update, sampleAndAdapt };
})();
