(() => {
  const state = {
    user: null,
    cameras: [],
    cameraMap: new Map(),
    // slots: array of { cameraId: number, playing: boolean, quality: 'sub'|'main' } | null
    slots: [],
    gridSize: Number(localStorage.getItem("cctv_grid_size")) || 2, // 1..6 (NxN)
    page: 0,
    selectedSlot: 0,
    recorderFilter: "all",
    players: new Map(), // slotIndex -> CCTVPlayer
    recorders: new Map(), // slotIndex -> { mr, timer, stop }
    cellMap: new Map(), // slotIndex -> { cell, camId, camName, hasSub, video, dot, overlay, psBtn, qBtn, pauseBtn, updateStatus, abort }
    pageContainers: new Map(), // pageIdx -> HTMLDivElement (.monitor-grid-page)
    mountedPages: new Set(), // currently mounted page indices (active + background preloaded)
    camStatuses: new Map(), // cameraId -> 'online'|'connecting'|'error'|'stopped'
    collapsedRecorders: new Set(),
    activeView: "live",
    bgPauseTimer: null,
    bgPausedTour: false,
    bgSuspended: false,
    bwMode: ["auto", "live", "eco"].includes(localStorage.getItem("cctv_bw_mode"))
      ? localStorage.getItem("cctv_bw_mode")
      : "auto",
    fsSlotIdx: null,
    fsAutoHdSlot: null,
    cellObserver: null,
    offscreenTimers: new Map(), // slotIndex -> timerId
    tourTimer: null,
    tourRunning: false,
    savedViews: {},
    layoutSaveTimer: null,
    presets: {},
    adminRecorders: [],
    adminCameras: [],
    adminRoles: [],
    adminUsers: [],
  };

  // Live date & time clock in topbar + presence heartbeat (skips DOM ticks while hidden)
  function startClock() {
    const el = document.querySelector("#live-clock");
    if (!el) return;
    const tick = () => {
      if (document.hidden) return;
      const now = new Date();
      const pad = (n) => String(n).padStart(2, "0");
      const sep = window.CctvI18n.t(".", "/");
      el.textContent = `${pad(now.getDate())}${sep}${pad(now.getMonth() + 1)}${sep}${now.getFullYear()} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    };
    tick();
    setInterval(tick, 1000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) tick();
    });
  }
  startClock();

  function sendPresencePing() {
    if (!state.user) return;
    fetch("/api/auth/ping", { method: "POST", credentials: "same-origin" })
      .then((res) => {
        if (res.status === 401 && state.user) {
          showLogin();
        }
      })
      .catch(() => {});
  }
  window.addEventListener("cctv:session-expired", () => {
    if (state.user) showLogin();
  });
  setInterval(() => {
    if (state.user && !document.hidden) sendPresencePing();
  }, 55000);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && state.user) sendPresencePing();
  });

  // Live refresh of Users tab online status every 30s while open
  setInterval(async () => {
    if (!state.user || state.user.role !== "admin" || state.activeView !== "settings" || document.hidden) return;
    const usersTab = document.querySelector("#admin-tab-users");
    if (!usersTab || usersTab.classList.contains("hidden")) return;
    try {
      state.adminUsers = await api("/api/admin/users");
      renderAdminUsers();
    } catch {}
  }, 30000);

  function parseUtcSqlDate(sqlStr) {
    if (!sqlStr) return null;
    const s = String(sqlStr).trim();
    if (!s) return null;
    const iso = s.includes("T") ? (s.endsWith("Z") ? s : `${s}Z`) : `${s.replace(" ", "T")}Z`;
    const dt = new Date(iso);
    return Number.isNaN(dt.getTime()) ? null : dt;
  }

  function fmtLocalDateTime(sqlStr, withSec = false) {
    const dt = parseUtcSqlDate(sqlStr);
    if (!dt) return "";
    const pad = (n) => String(n).padStart(2, "0");
    const sep = window.CctvI18n.t(".", "/");
    const base = `${pad(dt.getDate())}${sep}${pad(dt.getMonth() + 1)}${sep}${dt.getFullYear()} ${pad(dt.getHours())}:${pad(dt.getMinutes())}`;
    return withSec ? `${base}:${pad(dt.getSeconds())}` : base;
  }

  function fmtRelativeSeen(sqlStr) {
    const dt = parseUtcSqlDate(sqlStr);
    if (!dt) return "";
    const diffSec = Math.max(0, Math.floor((Date.now() - dt.getTime()) / 1000));
    if (diffSec < 60) return window.CctvI18n.t("только что", "just now");
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} ${window.CctvI18n.t("мин назад", "min ago")}`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} ${window.CctvI18n.t("ч назад", "h ago")}`;
    return fmtLocalDateTime(sqlStr, false);
  }

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = $("#toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), 2800);
  }

  async function api(url, opts = {}) {
    const res = await fetch(url, {
      credentials: "same-origin",
      headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
      ...opts,
    });
    if (res.status === 401 && !url.startsWith("/api/auth/login")) {
      showLogin();
      throw new Error(window.CctvI18n.t("Требуется авторизация", "Authentication required"));
    }
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok) {
      throw new Error((data && data.detail) || `${window.CctvI18n.t("Ошибка HTTP", "HTTP error")} ${res.status}`);
    }
    return data;
  }

  let modalOnClose = null;
  let modalLocked = false;

  function setModalLocked(locked) {
    modalLocked = Boolean(locked);
    const closeBtn = $("#modal-close");
    if (closeBtn) closeBtn.disabled = modalLocked;
  }

  function openModal(title, html, onReady, opts = {}) {
    modalLocked = false;
    const closeBtn = $("#modal-close");
    if (closeBtn) closeBtn.disabled = false;
    if (modalOnClose) {
      const prev = modalOnClose;
      modalOnClose = null;
      try { prev(); } catch {}
    }
    $("#modal-title").textContent = title;
    $("#modal-body").innerHTML = html;
    $(".modal-box").classList.toggle("modal-wide", Boolean(opts && opts.wide));
    $("#modal-backdrop").classList.remove("hidden");
    modalOnClose = (opts && typeof opts.onClose === "function") ? opts.onClose : null;
    if (onReady) onReady($("#modal-body"));
  }

  function closeModal(force = false) {
    if (modalLocked && !force) return;
    modalLocked = false;
    const closeBtn = $("#modal-close");
    if (closeBtn) closeBtn.disabled = false;
    if (modalOnClose) {
      const fn = modalOnClose;
      modalOnClose = null;
      try { fn(); } catch {}
    }
    $("#modal-backdrop").classList.add("hidden");
    $("#modal-body").innerHTML = "";
    $(".modal-box").classList.remove("modal-wide");
  }

  $("#modal-close").addEventListener("click", () => closeModal(false));
  $("#modal-backdrop").addEventListener("click", (e) => {
    if (e.target === $("#modal-backdrop")) closeModal(false);
  });

  // ---------- Persistence for user's slot arrangement & views (Server SQLite + localStorage mirror) ----------
  function layoutStorageKey() {
    return `cctv_slots_${state.user ? state.user.username : "anon"}`;
  }

  function pushLayoutToServerNow() {
    if (!state.user || !canSaveSharedGrid()) return;
    const compact = state.slots.map((s) => (s ? { cameraId: s.cameraId, quality: s.quality } : null));
    fetch("/api/me/layout", {
      method: "PUT",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        grid_size: state.gridSize,
        slots: compact,
        views: state.savedViews || {},
      }),
    }).catch(() => {});
  }

  function scheduleServerLayoutSave() {
    if (!canSaveSharedGrid()) return;
    clearTimeout(state.layoutSaveTimer);
    state.layoutSaveTimer = setTimeout(pushLayoutToServerNow, 300);
  }

  function saveLayout() {
    try {
      const compact = state.slots.map((s) => (s ? { cameraId: s.cameraId, quality: s.quality } : null));
      localStorage.setItem(layoutStorageKey(), JSON.stringify(compact));
      localStorage.setItem("cctv_grid_size", String(state.gridSize));
    } catch {}
    scheduleServerLayoutSave();
  }

  function loadLayout(serverLayout, preservePlayingIds = null) {
    let saved = null;
    let shouldMigrateToServer = false;

    if (!canSaveSharedGrid()) {
      // User can customize grid locally in their own browser without altering the shared server grid
      try {
        const localSaved = JSON.parse(localStorage.getItem(layoutStorageKey()) || "null");
        const localSize = Number(localStorage.getItem("cctv_grid_size") || "0");
        if (Array.isArray(localSaved) && localSaved.length > 0) {
          saved = localSaved;
          state.gridSize = localSize || (serverLayout && Number(serverLayout.grid_size)) || 2;
        } else if (serverLayout && serverLayout.exists) {
          state.gridSize = Number(serverLayout.grid_size) || 2;
          saved = Array.isArray(serverLayout.slots) ? serverLayout.slots : null;
        }
        const localViews = JSON.parse(localStorage.getItem(viewsStorageKey()) || "null");
        state.savedViews =
          (localViews && typeof localViews === "object" && Object.keys(localViews).length > 0)
            ? localViews
            : (serverLayout && serverLayout.views && typeof serverLayout.views === "object" ? serverLayout.views : {});
      } catch {
        state.savedViews = {};
      }
    } else if (serverLayout && serverLayout.exists) {
      state.gridSize = Number(serverLayout.grid_size) || 2;
      saved = Array.isArray(serverLayout.slots) ? serverLayout.slots : null;
      state.savedViews = serverLayout.views && typeof serverLayout.views === "object" ? serverLayout.views : {};
    } else {
      // First load after upgrade: migrate existing localStorage grid & views to server automatically
      try {
        saved = JSON.parse(localStorage.getItem(layoutStorageKey()) || "null");
        const localViews = JSON.parse(localStorage.getItem(viewsStorageKey()) || "{}");
        state.savedViews = localViews && typeof localViews === "object" ? localViews : {};
        shouldMigrateToServer = true;
      } catch {
        state.savedViews = {};
      }
    }

    const validIds = new Set(state.cameras.map((c) => c.id));
    const shouldPlay = (camId) => Boolean(preservePlayingIds && preservePlayingIds.has(camId));
    if (Array.isArray(saved) && saved.some((s) => s && validIds.has(s.cameraId))) {
      state.slots = saved.map((s) =>
        s && validIds.has(s.cameraId)
          ? { cameraId: s.cameraId, playing: shouldPlay(s.cameraId), quality: s.quality || "sub" }
          : null
      );
    } else {
      state.slots = state.cameras.map((c) => ({
        cameraId: c.id,
        playing: shouldPlay(c.id),
        quality: c.has_sub ? "sub" : "main",
      }));
    }
    ensureSlotCapacity();
    if (shouldMigrateToServer) {
      pushLayoutToServerNow();
    }
  }

  const PRELOAD_STREAM_BUDGET = 52; // Safely below server MAX_WS_PER_USER=64 (leaves headroom for HD staging & other tabs)

  function lastOccupiedSlotIndex() {
    for (let i = state.slots.length - 1; i >= 0; i--) {
      const s = state.slots[i];
      if (s && state.cameraMap.has(s.cameraId)) return i;
    }
    return -1;
  }

  function cellsPerPage() {
    return state.gridSize * state.gridSize;
  }

  function totalPages() {
    const perPage = cellsPerPage();
    const lastOccupied = lastOccupiedSlotIndex();
    const minLen = Math.max(lastOccupied + 1, perPage);
    return Math.max(1, Math.ceil(minLen / perPage));
  }

  function hasAnyPlayingSlots() {
    for (const s of state.slots) {
      if (s && s.playing && state.cameraMap.has(s.cameraId)) return true;
    }
    return false;
  }

  function pageHasCameras(pageIdx) {
    const perPage = cellsPerPage();
    const start = pageIdx * perPage;
    const end = Math.min(state.slots.length, start + perPage);
    for (let i = start; i < end; i++) {
      const s = state.slots[i];
      if (s && state.cameraMap.has(s.cameraId)) return true;
    }
    return false;
  }

  function pagePlayingCount(pageIdx) {
    const perPage = cellsPerPage();
    const start = pageIdx * perPage;
    const end = Math.min(state.slots.length, start + perPage);
    let cnt = 0;
    for (let i = start; i < end; i++) {
      const s = state.slots[i];
      if (s && s.playing && state.cameraMap.has(s.cameraId)) cnt++;
    }
    return cnt;
  }

  function getPlacedPages() {
    const rawTotal = totalPages();
    const list = [];
    for (let p = 0; p < rawTotal; p++) {
      if (pageHasCameras(p)) list.push(p);
    }
    return list.length > 0 ? list : [0];
  }

  // Pages shown in pagination and Tour:
  // ALWAYS show ONLY pages that have active streams (and strictly 1 page [0] when nothing is playing),
  // so stopping the last stream never makes extra dead "Stream stopped" pages pop into existence!
  function getNavigablePages() {
    const rawTotal = totalPages();
    const list = [];
    for (let p = 0; p < rawTotal; p++) {
      if (pagePlayingCount(p) > 0) list.push(p);
    }
    return list.length > 0 ? list : [0];
  }

  function normalizeCurrentPage() {
    const navPages = getNavigablePages();
    if (navPages.includes(state.page)) return state.page;
    let best = navPages[0];
    let bestDist = Math.abs(best - state.page);
    for (const p of navPages) {
      const d = Math.abs(p - state.page);
      if (d < bestDist || (d === bestDist && p < best)) {
        best = p;
        bestDist = d;
      }
    }
    state.page = best;
    return state.page;
  }

  function getTourPages() {
    return getNavigablePages();
  }

  function getTourNextPage(fromPage, step = 1) {
    const list = getNavigablePages();
    if (list.length === 0) return 0;
    const idx = list.indexOf(fromPage);
    if (idx === -1) return list[0];
    return list[(idx + step + list.length * 10) % list.length];
  }

  function getMountedPages() {
    const navPages = getNavigablePages();
    const cur = normalizeCurrentPage();
    const result = [cur];
    if (navPages.length <= 1) return result;

    const pos = navPages.indexOf(cur);
    const base = pos === -1 ? 0 : pos;
    let usedStreams = pagePlayingCount(cur);
    const seen = new Set([cur]);
    const candidates = [];

    if (state.tourRunning) {
      // Tour priority: next navigable page is #1, then prev (instant manual back), then +2 / -2
      candidates.push(navPages[(base + 1) % navPages.length]);
      candidates.push(navPages[(base - 1 + navPages.length) % navPages.length]);
      if (navPages.length > 2) candidates.push(navPages[(base + 2) % navPages.length]);
      if (navPages.length > 3) candidates.push(navPages[(base - 2 + navPages.length) % navPages.length]);
    } else {
      // Standard page navigation neighbors: next (+1), prev (-1), then +2 / -2 (wrap to 0 from last page)
      if (base + 1 < navPages.length) candidates.push(navPages[base + 1]);
      if (base - 1 >= 0) candidates.push(navPages[base - 1]);
      if (base + 2 < navPages.length) candidates.push(navPages[base + 2]);
      if (base - 2 >= 0) candidates.push(navPages[base - 2]);
      if (base === navPages.length - 1 && navPages.length > 1) candidates.push(navPages[0]);
    }

    const maxBgPages =
      state.gridSize === 1 ? 4 :
      state.gridSize === 2 ? 3 :
      state.gridSize === 3 ? 3 :
      2;

    for (const p of candidates) {
      if (result.length - 1 >= maxBgPages) break;
      if (p < 0 || seen.has(p)) continue;
      const pStreams = pagePlayingCount(p);
      if (pStreams === 0) continue; // Stopped/empty pages render in <1ms without preloading
      // For 3x3 keep a 3rd background page when total stays <= 36 streams (e.g. <=36 cams across 4 pages -> all instant)
      const budget = (state.gridSize === 3 && result.length >= 3) ? 36 : PRELOAD_STREAM_BUDGET;
      if (usedStreams + pStreams > budget) continue;
      seen.add(p);
      result.push(p);
      usedStreams += pStreams;
    }

    return result;
  }

  function ensureSlotCapacity() {
    const needed = totalPages() * cellsPerPage();
    while (state.slots.length < needed) state.slots.push(null);
    while (state.slots.length > needed && state.slots[state.slots.length - 1] === null) {
      state.slots.pop();
    }
    normalizeCurrentPage();
  }

  // ---------- Auth & Init ----------
  function showSetup() {
    clearBgPauseState();
    stopServerMetrics();
    destroyAllPlayers();
    if (window.CCTVArchive) window.CCTVArchive.stop();
    state.user = null;
    $("#app-view").classList.add("hidden");
    const mobNav = $("#mobile-bottom-nav");
    if (mobNav) mobNav.classList.add("hidden");
    $("#login-view").classList.add("hidden");
    $("#setup-view").classList.remove("hidden");
    $("#setup-username").focus();
  }

  function showLogin() {
    clearBgPauseState();
    stopTour();
    closeModal(true);
    stopServerMetrics();
    destroyAllPlayers();
    if (window.CCTVArchive) window.CCTVArchive.stop();
    state.user = null;
    $("#app-view").classList.add("hidden");
    const mobNav = $("#mobile-bottom-nav");
    if (mobNav) mobNav.classList.add("hidden");
    $("#setup-view").classList.add("hidden");
    $("#login-view").classList.remove("hidden");
    $("#login-password").value = "";
    $("#login-username").focus();
  }

  function canUseHd() {
    return Boolean(state.user && (state.user.role === "admin" || state.user.allow_hd));
  }

  function canUseArchive() {
    return Boolean(state.user && (state.user.role === "admin" || state.user.allow_archive));
  }

  function canViewAudit() {
    return Boolean(state.user && (state.user.role === "admin" || state.user.allow_audit_log));
  }

  function canViewServerStats() {
    return Boolean(state.user && (state.user.role === "admin" || state.user.allow_server_stats));
  }

  // ---------- Topbar Live Server Load Circular Gauges ----------
  const SRV_RING_C = 2 * Math.PI * 14.5; // ~91.11
  const SRV_RING_LG_C = 2 * Math.PI * 32; // ~201.06
  let srvMetricsTimer = null;
  let srvMetricsModalUpdater = null;
  let srvLastMetrics = null;

  function metricLevelClass(pct) {
    const v = Number(pct) || 0;
    if (v >= 88) return "lvl-crit";
    if (v >= 72) return "lvl-warn";
    if (v >= 45) return "lvl-mid";
    return "lvl-ok";
  }

  function fmtNetCompact(bytesPerSec) {
    const bits = Math.max(0, Number(bytesPerSec) || 0) * 8;
    if (bits >= 1_000_000_000) return `${(bits / 1_000_000_000).toFixed(1)}${window.CctvI18n.t("Г", "G")}`;
    if (bits >= 1_000_000) return `${(bits / 1_000_000).toFixed(1)}${window.CctvI18n.t("М", "M")}`;
    if (bits >= 1_000) return `${Math.round(bits / 1_000)}${window.CctvI18n.t("К", "K")}`;
    return `0${window.CctvI18n.t("К", "K")}`;
  }

  function fmtNetFull(bytesPerSec) {
    const bps = Math.max(0, Number(bytesPerSec) || 0);
    const bits = bps * 8;
    if (bits >= 1_000_000) {
      return `${(bits / 1_000_000).toFixed(2)} ${window.CctvI18n.t("Мбит/с", "Mbps")}`;
    }
    if (bits >= 1_000) {
      return `${Math.round(bits / 1_000)} ${window.CctvI18n.t("Кбит/с", "Kbps")}`;
    }
    return `0 ${window.CctvI18n.t("Кбит/с", "Kbps")}`;
  }

  function fmtRamGb(mb) {
    const n = Number(mb) || 0;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} ${window.CctvI18n.t("ГБ", "GB")}`;
    return `${Math.round(n)} ${window.CctvI18n.t("МБ", "MB")}`;
  }

  function fmtRamCompact(mb) {
    const n = Number(mb) || 0;
    if (n >= 1024) return `${(n / 1024).toFixed(1)}${window.CctvI18n.t("Г", "G")}`;
    return `${Math.round(n)}${window.CctvI18n.t("М", "M")}`;
  }

  function fmtUptimeShort(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const d = Math.floor(s / 86400);
    const h = Math.floor((s % 86400) / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (d > 0) return `${d}${window.CctvI18n.t("д", "d")} ${h}${window.CctvI18n.t("ч", "h")} ${m}${window.CctvI18n.t("м", "m")}`;
    if (h > 0) return `${h}${window.CctvI18n.t("ч", "h")} ${m}${window.CctvI18n.t("м", "m")}`;
    return `${m}${window.CctvI18n.t("м", "m")}`;
  }

  function applyRingArc(circleEl, pct, circumference) {
    if (!circleEl) return;
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    circleEl.style.strokeDasharray = circumference.toFixed(2);
    circleEl.style.strokeDashoffset = (circumference * (1 - clamped / 100)).toFixed(2);
  }

  function renderTopbarServerMetrics(m) {
    if (!m) return;
    srvLastMetrics = m;
    const bar = $("#server-metrics-bar");
    if (!bar) return;

    const cpuRaw = Number(m.cpu_percent) || 0;
    const cpuPct = Math.round(cpuRaw);
    const ramRaw = Number(m.ram_percent) || 0;
    const ramMb = Number(m.ram_used_mb) || 0;
    const totalBps = (Number(m.net_rx_bps) || 0) + (Number(m.net_tx_bps) || 0);
    const totalMbps = (totalBps * 8) / 1_000_000;
    const cpuArc = cpuRaw > 0 ? Math.max(4, Math.min(100, cpuRaw)) : 0;
    const ramArc = ramMb > 0 ? Math.max(4, Math.min(100, ramRaw)) : 0;
    // Visual fill for network circle: smooth 0..100% mapped against 100 Mbps link scale
    const netPct = totalBps > 0 ? Math.max(6, Math.min(100, Math.round(totalMbps))) : 0;

    const cpuItem = $("#srv-g-cpu");
    const ramItem = $("#srv-g-ram");
    const netItem = $("#srv-g-net");
    if (cpuItem) cpuItem.className = `srv-gauge-item ${metricLevelClass(cpuRaw)}`;
    if (ramItem) ramItem.className = `srv-gauge-item ${metricLevelClass(ramRaw)}`;
    if (netItem) netItem.className = `srv-gauge-item srv-gauge-net ${metricLevelClass(netPct)}`;

    applyRingArc($("#srv-ring-cpu"), cpuArc, SRV_RING_C);
    applyRingArc($("#srv-ring-ram"), ramArc, SRV_RING_C);
    applyRingArc($("#srv-ring-net"), netPct, SRV_RING_C);

    const cpuVal = $("#srv-val-cpu");
    const ramVal = $("#srv-val-ram");
    const rxVal = $("#srv-val-net-rx");
    const txVal = $("#srv-val-net-tx");
    if (cpuVal) cpuVal.textContent = `${cpuPct}%`;
    if (ramVal) ramVal.textContent = fmtRamCompact(ramMb);
    if (rxVal) rxVal.textContent = `↓ ${fmtNetCompact(m.net_rx_bps)}`;
    if (txVal) txVal.textContent = `↑ ${fmtNetCompact(m.net_tx_bps)}`;

    bar.title = [
      `CCTV Web — ${window.CctvI18n.t("ЦП:", "CPU:")} ${m.cpu_percent}% (${m.cpu_one_core_percent ?? m.cpu_percent}% ${window.CctvI18n.t("от 1 ядра", "of 1 core")})`,
      `CCTV Web — ${window.CctvI18n.t("ОЗУ:", "RAM:")} ${fmtRamGb(m.ram_used_mb)} / ${fmtRamGb(m.ram_total_mb)} (${m.ram_percent}%)`,
      `CCTV Web — ${window.CctvI18n.t("Сеть:", "Network:")} ↓ ${fmtNetFull(m.net_rx_bps)} · ↑ ${fmtNetFull(m.net_tx_bps)}`,
      `${window.CctvI18n.t("Активных потоков:", "Active streams:")} ${m.active_streams || 0}`,
      window.CctvI18n.t("Нажмите для подробностей", "Click for details"),
    ].join("\n");

    if (typeof srvMetricsModalUpdater === "function") {
      try { srvMetricsModalUpdater(m); } catch {}
    }
  }

  async function refreshServerMetrics() {
    if (!canViewServerStats() || document.hidden) return;
    try {
      const m = await api("/api/system/metrics");
      renderTopbarServerMetrics(m);
    } catch {}
  }

  function startServerMetrics() {
    stopServerMetrics();
    const bar = $("#server-metrics-bar");
    if (!canViewServerStats()) {
      if (bar) bar.classList.add("hidden");
      return;
    }
    if (bar) bar.classList.remove("hidden");
    refreshServerMetrics();
    srvMetricsTimer = setInterval(() => {
      if (!document.hidden && canViewServerStats()) {
        refreshServerMetrics();
      }
    }, 3000);
  }

  function stopServerMetrics() {
    if (srvMetricsTimer) {
      clearInterval(srvMetricsTimer);
      srvMetricsTimer = null;
    }
    srvMetricsModalUpdater = null;
    const bar = $("#server-metrics-bar");
    if (bar) bar.classList.add("hidden");
  }

  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && canViewServerStats()) {
      refreshServerMetrics();
    }
  });

  function openServerMetricsModal() {
    if (!canViewServerStats()) return;
    openModal(
      window.CctvI18n.t("Нагрузка CCTV Web", "CCTV Web Load"),
      `
      <div class="srv-modal-grid">
        <div class="srv-modal-card" id="srvm-card-cpu">
          <div class="srv-ring-lg-wrap">
            <svg class="srv-ring-lg" viewBox="0 0 74 74" aria-hidden="true">
              <circle class="srv-ring-bg" cx="37" cy="37" r="32"></circle>
              <circle class="srv-ring-fg" id="srvm-ring-cpu" cx="37" cy="37" r="32"></circle>
            </svg>
            <span class="srv-ring-lg-val" id="srvm-val-cpu">--%</span>
          </div>
          <div class="srv-modal-title">${window.CctvI18n.t("Процессор (CCTV)", "Processor (CCTV)")}</div>
          <div class="srv-modal-sub" id="srvm-sub-cpu">—</div>
        </div>

        <div class="srv-modal-card" id="srvm-card-ram">
          <div class="srv-ring-lg-wrap">
            <svg class="srv-ring-lg" viewBox="0 0 74 74" aria-hidden="true">
              <circle class="srv-ring-bg" cx="37" cy="37" r="32"></circle>
              <circle class="srv-ring-fg" id="srvm-ring-ram" cx="37" cy="37" r="32"></circle>
            </svg>
            <span class="srv-ring-lg-val" id="srvm-val-ram" style="font-size:13px">--</span>
          </div>
          <div class="srv-modal-title">${window.CctvI18n.t("Память (CCTV)", "Memory (CCTV)")}</div>
          <div class="srv-modal-sub" id="srvm-sub-ram">—</div>
        </div>

        <div class="srv-modal-card" id="srvm-card-net">
          <div class="srv-ring-lg-wrap">
            <svg class="srv-ring-lg" viewBox="0 0 74 74" aria-hidden="true">
              <circle class="srv-ring-bg" cx="37" cy="37" r="32"></circle>
              <circle class="srv-ring-fg" id="srvm-ring-net" cx="37" cy="37" r="32"></circle>
            </svg>
            <span class="srv-ring-lg-val" id="srvm-val-net" style="font-size:12px">--</span>
          </div>
          <div class="srv-modal-title">${window.CctvI18n.t("Сеть (CCTV)", "Network (CCTV)")}</div>
          <div class="srv-modal-sub" id="srvm-sub-net">—</div>
        </div>
      </div>

      <div class="srv-modal-footer">
        <span id="srvm-streams">${window.CctvI18n.t("Активных видеопотоков:", "Active video streams:")} —</span>
        <span id="srvm-uptime">${window.CctvI18n.t("Работает:", "Uptime:")} —</span>
      </div>
      <div class="srv-modal-footer" style="margin-top:6px;opacity:0.78;font-size:11.5px" id="srvm-host-ref"></div>
      <div class="modal-actions">
        <button type="button" class="btn primary" id="srvm-close-btn">${window.CctvI18n.t("Закрыть", "Close")}</button>
      </div>
      `,
      (body) => {
        body.querySelector("#srvm-close-btn").onclick = () => closeModal(false);
        const colorFor = (pct) => {
          const v = Number(pct) || 0;
          if (v >= 88) return "#ef4444";
          if (v >= 72) return "#f59e0b";
          if (v >= 45) return "#38bdf8";
          return "#10b981";
        };
        const paint = (m) => {
          if (!m) return;
          const cpuPct = Number(m.cpu_percent) || 0;
          const ramPct = Number(m.ram_percent) || 0;
          const ramMb = Number(m.ram_used_mb) || 0;
          const totalBps = (Number(m.net_rx_bps) || 0) + (Number(m.net_tx_bps) || 0);
          const totalMbps = (totalBps * 8) / 1_000_000;
          const cpuArc = cpuPct > 0 ? Math.max(4, Math.min(100, cpuPct)) : 0;
          const ramArc = ramMb > 0 ? Math.max(4, Math.min(100, ramPct)) : 0;
          const netPct = totalBps > 0 ? Math.max(6, Math.min(100, Math.round(totalMbps))) : 0;

          const rCpu = body.querySelector("#srvm-ring-cpu");
          const rRam = body.querySelector("#srvm-ring-ram");
          const rNet = body.querySelector("#srvm-ring-net");
          if (rCpu) rCpu.style.stroke = colorFor(cpuPct);
          if (rRam) rRam.style.stroke = colorFor(ramPct);
          if (rNet) rNet.style.stroke = colorFor(netPct);
          applyRingArc(rCpu, cpuArc, SRV_RING_LG_C);
          applyRingArc(rRam, ramArc, SRV_RING_LG_C);
          applyRingArc(rNet, netPct, SRV_RING_LG_C);

          body.querySelector("#srvm-val-cpu").textContent = cpuPct < 10 ? `${cpuPct.toFixed(1)}%` : `${Math.round(cpuPct)}%`;
          body.querySelector("#srvm-sub-cpu").textContent = `${m.cpu_one_core_percent ?? cpuPct}% ${window.CctvI18n.t("от 1 ядра", "of 1 core")} · ${m.cpu_cores} ${window.CctvI18n.t("ядер", "cores")}`;

          body.querySelector("#srvm-val-ram").textContent = fmtRamCompact(ramMb);
          body.querySelector("#srvm-sub-ram").textContent = `${fmtRamGb(ramMb)} / ${fmtRamGb(m.ram_total_mb)} (${ramPct}%)`;

          body.querySelector("#srvm-val-net").textContent = fmtNetCompact(totalBps);
          body.querySelector("#srvm-sub-net").textContent = `↓ ${fmtNetFull(m.net_rx_bps)}\n↑ ${fmtNetFull(m.net_tx_bps)}`;
          body.querySelector("#srvm-sub-net").style.whiteSpace = "pre-line";

          body.querySelector("#srvm-streams").textContent = `${window.CctvI18n.t("Активных видеопотоков:", "Active video streams:")} ${m.active_streams || 0}`;
          body.querySelector("#srvm-uptime").textContent = `${window.CctvI18n.t("Работает:", "Uptime:")} ${fmtUptimeShort(m.uptime_sec)}`;

          const hostRef = body.querySelector("#srvm-host-ref");
          if (hostRef && m.host_ram_total_mb) {
            hostRef.textContent = `${window.CctvI18n.t("Справочно (весь сервер):", "Host total (reference):")} ${window.CctvI18n.t("ЦП", "CPU")} ${m.host_cpu_percent}% · ${window.CctvI18n.t("ОЗУ", "RAM")} ${fmtRamGb(m.host_ram_used_mb)} / ${fmtRamGb(m.host_ram_total_mb)} (${m.host_ram_percent}%)`;
          }
        };
        srvMetricsModalUpdater = paint;
        if (srvLastMetrics) paint(srvLastMetrics);
        refreshServerMetrics();
      },
      {
        onClose: () => {
          srvMetricsModalUpdater = null;
        },
      }
    );
  }

  const srvMetricsBarBtn = $("#server-metrics-bar");
  if (srvMetricsBarBtn) {
    srvMetricsBarBtn.addEventListener("click", openServerMetricsModal);
  }

  function canSaveSharedGrid() {
    return Boolean(state.user && (state.user.role === "admin" || state.user.allow_reorder !== 0));
  }

  function canReorder() {
    // Every user can rearrange cameras locally on their own screen;
    // allow_reorder controls whether changes persist to the shared server grid.
    return Boolean(state.user);
  }

  function canFullscreen() {
    return Boolean(state.user && (state.user.role === "admin" || state.user.allow_fullscreen !== 0));
  }

  function getRenameMode() {
    if (!state.user) return "none";
    if (state.user.role === "admin") return "global";
    return state.user.rename_mode || "none";
  }

  async function showApp(user) {
    state.user = user;
    $("#login-view").classList.add("hidden");
    $("#setup-view").classList.add("hidden");
    $("#app-view").classList.remove("hidden");
    if (window.CCTVArchive) {
      window.CCTVArchive.init({ api, showToast, openModal, closeModal });
    }
    const roleLabel =
      user.role === "admin" ? window.CctvI18n.t("Админ", "Admin") : user.custom_role_name ? user.custom_role_name : window.CctvI18n.t("Пользователь", "User");
    const fullName = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
    $("#current-user-label").textContent = `${fullName || user.username} (${roleLabel})`;
    $("#admin-settings").classList.toggle("hidden", user.role !== "admin");
    const audSec = $("#auditor-settings");
    if (audSec) audSec.classList.toggle("hidden", user.role === "admin" || !canViewAudit());
    $("#nav-archive-btn").classList.toggle("hidden", !canUseArchive());
    const mobNav = $("#mobile-bottom-nav");
    if (mobNav) mobNav.classList.remove("hidden");
    const mobArchNav = $("#mob-nav-archive-btn");
    if (mobArchNav) mobArchNav.classList.toggle("hidden", !canUseArchive());
    $("#btn-start-all-main").classList.toggle("hidden", !canUseHd());
    $("#btn-toggle-all-quality").classList.toggle("hidden", !canUseHd());
    $("#btn-clear-grid").classList.toggle("hidden", !canReorder());
    startServerMetrics();
    let initialView = "live";
    try {
      const savedView = sessionStorage.getItem("cctv_return_view");
      sessionStorage.removeItem("cctv_return_view");
      if (savedView === "settings" || (savedView === "archive" && canUseArchive())) {
        initialView = savedView;
      }
    } catch {}
    switchMainView(initialView);
  }

  async function bootstrap() {
    try {
      const v = await fetch("/api/version").then((r) => r.json());
      const badge = $("#app-version-badge");
      if (badge && v && v.version) badge.textContent = `v${v.version}`;
    } catch {}
    try {
      const st = await fetch("/api/auth/setup-status").then((r) => r.json());
      if (st && st.needs_setup) {
        showSetup();
        return;
      }
    } catch {}
    try {
      const user = await api("/api/auth/me");
      await showApp(user);
    } catch {
      showLogin();
    }
  }

  $("#setup-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("#setup-error");
    errEl.classList.add("hidden");
    const pwd = $("#setup-password").value;
    const pwd2 = $("#setup-password2").value;
    if (pwd !== pwd2) {
      errEl.textContent = window.CctvI18n.t("Пароли не совпадают", "Passwords do not match");
      errEl.classList.remove("hidden");
      return;
    }
    try {
      const user = await api("/api/auth/setup", {
        method: "POST",
        body: JSON.stringify({
          username: $("#setup-username").value.trim(),
          first_name: $("#setup-first-name").value.trim(),
          last_name: $("#setup-last-name").value.trim(),
          password: pwd,
        }),
      });
      await showApp(user);
      showToast(window.CctvI18n.t("Администратор создан", "Administrator created"));
    } catch (err) {
      errEl.textContent = window.CctvI18n.error(err.message);
      errEl.classList.remove("hidden");
    }
  });

  $("#btn-setup-import").addEventListener("click", () => {
    $("#setup-import-file").value = "";
    $("#setup-import-file").click();
  });

  $("#setup-import-file").addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    $("#setup-error").classList.add("hidden");
    openBackupImportModal(file, "setup");
  });

  $("#login-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const errEl = $("#login-error");
    errEl.classList.add("hidden");
    try {
      const user = await api("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({
          username: $("#login-username").value.trim(),
          password: $("#login-password").value,
        }),
      });
      await showApp(user);
    } catch (err) {
      errEl.textContent = window.CctvI18n.error(err.message);
      errEl.classList.remove("hidden");
    }
  });

  $("#btn-logout").addEventListener("click", async () => {
    try { await api("/api/auth/logout", { method: "POST" }); } catch {}
    showLogin();
  });

  const EYE_OPEN_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>`;
  const EYE_CLOSED_SVG = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.94 17.94A10.94 10.94 0 0 1 12 19c-7 0-11-7-11-7a21.77 21.77 0 0 1 5.06-5.94"/><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 7 11 7a21.8 21.8 0 0 1-3.17 4.35"/><path d="M14.12 14.12a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`;

  function renderPasswordWrap(name, attrs = "") {
    const showTitle = window.CctvI18n.t("Показать пароль", "Show password");
    return `
      <div class="password-wrap">
        <input type="password" name="${name}" ${attrs} />
        <button type="button" class="pass-eye-btn" title="${showTitle}" aria-label="${showTitle}" aria-pressed="false">${EYE_OPEN_SVG}</button>
      </div>
    `;
  }

  function wirePasswordEyes(root) {
    const showTitle = window.CctvI18n.t("Показать пароль", "Show password");
    const hideTitle = window.CctvI18n.t("Скрыть пароль", "Hide password");
    root.querySelectorAll(".pass-eye-btn").forEach((btn) => {
      if (btn.dataset.eyeWired) return;
      btn.dataset.eyeWired = "1";
      btn.addEventListener("click", () => {
        const input = btn.previousElementSibling;
        if (!input) return;
        const visible = input.type === "text";
        input.type = visible ? "password" : "text";
        btn.innerHTML = visible ? EYE_OPEN_SVG : EYE_CLOSED_SVG;
        const tip = visible ? showTitle : hideTitle;
        btn.title = tip;
        btn.setAttribute("aria-label", tip);
        btn.setAttribute("aria-pressed", visible ? "false" : "true");
      });
    });
  }
  wirePasswordEyes(document);

  const mySessionsBtn = $("#btn-my-sessions");
  if (mySessionsBtn) {
    mySessionsBtn.addEventListener("click", () => {
      if (!state.user) return;
      openUserSessionsModal(state.user.id, state.user.username, true);
    });
  }

  $("#btn-change-pass").addEventListener("click", () => {
    openModal(
      window.CctvI18n.t("Смена пароля", "Change password"),
      `
      <form id="chg-pass-form">
        <label>${window.CctvI18n.t("Текущий пароль", "Current password")}
          ${renderPasswordWrap("current_password", 'autocomplete="current-password" required')}
        </label>
        <label>${window.CctvI18n.t("Новый пароль (минимум 6 символов)", "New password (at least 6 characters)")}
          ${renderPasswordWrap("new_password", 'minlength="6" maxlength="128" autocomplete="new-password" required')}
        </label>
        <label>${window.CctvI18n.t("Повторите новый пароль", "Repeat new password")}
          ${renderPasswordWrap("new_password_confirm", 'minlength="6" maxlength="128" autocomplete="new-password" required')}
        </label>
        <div id="chg-pass-error" class="error-msg hidden"></div>
        <div class="modal-actions">
          <button type="button" class="btn" id="cancel-modal">${window.CctvI18n.t("Отмена", "Cancel")}</button>
          <button type="submit" class="btn primary">${window.CctvI18n.t("Сохранить", "Save")}</button>
        </div>
      </form>
      `,
      (body) => {
        body.querySelector("#cancel-modal").onclick = closeModal;
        wirePasswordEyes(body);
        body.querySelector("#chg-pass-form").onsubmit = async (e) => {
          e.preventDefault();
          const errEl = body.querySelector("#chg-pass-error");
          errEl.classList.add("hidden");
          const fd = new FormData(e.target);
          const newPass = String(fd.get("new_password") || "");
          const confirmPass = String(fd.get("new_password_confirm") || "");
          if (newPass !== confirmPass) {
            errEl.textContent = window.CctvI18n.t("Новые пароли не совпадают", "New passwords do not match");
            errEl.classList.remove("hidden");
            return;
          }
          try {
            await api("/api/auth/change-password", {
              method: "POST",
              body: JSON.stringify({
                current_password: fd.get("current_password"),
                new_password: newPass,
              }),
            });
            closeModal();
            showToast(window.CctvI18n.t("Пароль обновлён", "Password updated"));
          } catch (err) {
            errEl.textContent = window.CctvI18n.error(err.message);
            errEl.classList.remove("hidden");
          }
        };
      }
    );
  });

  // ---------- Mobile Camera Drawer (Live & Archive) ----------
  function closeMobileDrawers() {
    const liveSb = $("#live-cam-sidebar");
    const archSb = $("#archive-cam-sidebar");
    const bd = $("#mobile-sidebar-backdrop");
    if (liveSb) liveSb.classList.remove("mobile-open");
    if (archSb) archSb.classList.remove("mobile-open");
    if (bd) bd.classList.add("hidden");
  }

  function toggleMobileDrawer(sidebarSelector) {
    const sb = $(sidebarSelector);
    const bd = $("#mobile-sidebar-backdrop");
    if (!sb) return;
    const willOpen = !sb.classList.contains("mobile-open");
    closeMobileDrawers();
    if (willOpen) {
      sb.classList.add("mobile-open");
      if (bd) bd.classList.remove("hidden");
    }
  }

  const mobLiveBtn = $("#btn-mobile-live-cams");
  if (mobLiveBtn) mobLiveBtn.addEventListener("click", () => toggleMobileDrawer("#live-cam-sidebar"));
  const mobLiveClose = $("#btn-mobile-live-close");
  if (mobLiveClose) mobLiveClose.addEventListener("click", closeMobileDrawers);
  const mobArchBtn = $("#btn-mobile-arch-cams");
  if (mobArchBtn) mobArchBtn.addEventListener("click", () => toggleMobileDrawer("#archive-cam-sidebar"));
  const mobArchClose = $("#btn-mobile-arch-close");
  if (mobArchClose) mobArchClose.addEventListener("click", closeMobileDrawers);
  const mobBd = $("#mobile-sidebar-backdrop");
  if (mobBd) mobBd.addEventListener("click", closeMobileDrawers);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeMobileDrawers();
  });

  // ---------- Navigation ----------
  function clearBgPauseState() {
    closeMobileDrawers();
    if (state.bgPauseTimer) {
      clearTimeout(state.bgPauseTimer);
      state.bgPauseTimer = null;
    }
    state.bgSuspended = false;
    state.bgPausedTour = false;
    state.fsSlotIdx = null;
    state.fsAutoHdSlot = null;
  }

  async function switchMainView(view, targetCamId = null) {
    clearBgPauseState();
    closeMobileFocusViewer();
    state.activeView = view;
    $$(".nav-btn").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    $$(".mob-nav-item").forEach((b) => b.classList.toggle("active", b.dataset.view === view));
    $("#view-live").classList.toggle("hidden", view !== "live");
    $("#view-archive").classList.toggle("hidden", view !== "archive");
    $("#view-settings").classList.toggle("hidden", view !== "settings");

    if (view !== "archive" && window.CCTVArchive) {
      window.CCTVArchive.stop();
    }

    if (view === "live") {
      loadLiveCameras();
    } else if (view === "archive") {
      stopTour();
      destroyAllPlayers();
      try {
        const cams = await api("/api/cameras");
        state.cameras = cams;
        state.cameraMap = new Map(cams.map((c) => [c.id, c]));
        if (window.CCTVArchive) {
          await window.CCTVArchive.open({ user: state.user, cameras: cams, cameraId: targetCamId });
        }
      } catch (err) {
        showToast(window.CctvI18n.error(err.message));
      }
    } else if (view === "settings") {
      stopTour();
      destroyAllPlayers();
      if (state.user.role === "admin") loadAdminData();
      else if (canViewAudit()) loadSecurityView("auditor");
    }
  }

  $$(".nav-btn, .mob-nav-item").forEach((btn) => {
    btn.addEventListener("click", () => switchMainView(btn.dataset.view));
  });

  // ---------- Live View (VMS) ----------
  function stopAllRecordings() {
    for (const rec of state.recorders.values()) {
      try { rec.stop(); } catch {}
    }
    state.recorders.clear();
  }

  function ensureCellObserver() {
    if (state.cellObserver || typeof IntersectionObserver === "undefined") return state.cellObserver;
    const isAnyFs = () =>
      state.fsSlotIdx !== null ||
      Boolean(document.fullscreenElement) ||
      Boolean(document.querySelector(".cell-video-wrap.is-pseudo-fs"));
    state.cellObserver = new IntersectionObserver(
      (entries) => {
        if (state.activeView !== "live" || document.hidden || state.bgSuspended || isAnyFs()) return;
        for (const io of entries) {
          const slotIdx = Number(io.target.dataset.slotIdx);
          if (Number.isNaN(slotIdx)) continue;
          const prevT = state.offscreenTimers.get(slotIdx);
          if (io.isIntersecting) {
            if (prevT) {
              clearTimeout(prevT);
              state.offscreenTimers.delete(slotIdx);
            }
            const player = state.players.get(slotIdx);
            if (player) {
              player.resume("offscreen", 40);
            }
          } else {
            const cellPage = Math.floor(slotIdx / cellsPerPage());
            if (prevT || isAnyFs() || state.recorders.has(slotIdx) || state.mountedPages.has(cellPage)) continue;
            const t = setTimeout(() => {
              state.offscreenTimers.delete(slotIdx);
              if (document.hidden || isAnyFs() || state.recorders.has(slotIdx)) return;
              const pPage = Math.floor(slotIdx / cellsPerPage());
              if (state.mountedPages.has(pPage)) return;
              const player = state.players.get(slotIdx);
              if (player && !player.pausedByUser) {
                player.suspend("offscreen");
              }
            }, 2500);
            state.offscreenTimers.set(slotIdx, t);
          }
        }
      },
      { threshold: 0.05 }
    );
    return state.cellObserver;
  }

  function destroySlot(slotIdx) {
    const offT = state.offscreenTimers.get(slotIdx);
    if (offT) {
      clearTimeout(offT);
      state.offscreenTimers.delete(slotIdx);
    }
    const rec = state.recorders.get(slotIdx);
    if (rec) {
      try { rec.stop(); } catch {}
      state.recorders.delete(slotIdx);
    }
    const player = state.players.get(slotIdx);
    if (player) {
      player.destroy();
      state.players.delete(slotIdx);
    }
    const entry = state.cellMap.get(slotIdx);
    if (entry) {
      if (state.cellObserver && entry.cell) {
        try { state.cellObserver.unobserve(entry.cell); } catch {}
      }
      if (entry.abort) entry.abort.abort();
      if (entry.cell && entry.cell.parentNode) entry.cell.remove();
      state.cellMap.delete(slotIdx);
    }
  }

  function destroyAllPlayers() {
    for (const t of state.offscreenTimers.values()) clearTimeout(t);
    state.offscreenTimers.clear();
    if (state.cellObserver) {
      try { state.cellObserver.disconnect(); } catch {}
    }
    stopAllRecordings();
    for (const player of state.players.values()) player.destroy();
    state.players.clear();
    for (const entry of state.cellMap.values()) {
      if (entry.abort) entry.abort.abort();
    }
    state.cellMap.clear();
    state.pageContainers.clear();
    state.mountedPages.clear();
    state.fsSlotIdx = null;
    state.fsAutoHdSlot = null;
    const grid = $("#camera-grid");
    if (grid) {
      grid.classList.remove("has-pseudo-fs");
      grid.innerHTML = "";
    }
    closeMobileFocusViewer();
    destroyMobileLiveFeed();
  }

  // ---------- Bandwidth Saver (Auto-SD in small tiles + Eco 1fps mode + Warm GOP background pause) ----------
  function isSlowConnection() {
    try {
      const conn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
      if (!conn) return false;
      if (conn.saveData) return true;
      return ["slow-2g", "2g", "3g"].includes(String(conn.effectiveType || "").toLowerCase());
    } catch {
      return false;
    }
  }

  function shouldUseEcoForDesktopSlot(slotIdx) {
    if (state.fsSlotIdx === slotIdx) return false; // Fullscreen is ALWAYS smooth live video
    if (state.gridSize === 1) return false; // 1x1 single camera is ALWAYS live
    if (state.recorders.has(slotIdx)) return false; // Active local recording must stay live
    if (state.bwMode === "eco") return true;
    // In Auto mode keep all desktop grids (1x1..6x6) smooth live (Auto-SD + seamless HD in fullscreen);
    // auto-engage 1fps Eco ONLY on metered / slow cellular (saveData, 2g/3g).
    if (state.bwMode === "auto") return isSlowConnection();
    return false;
  }

  function shouldUseEcoForMobileCard() {
    if (state.bwMode === "eco") return true;
    if (state.bwMode === "auto") return isSlowConnection();
    return false;
  }

  function getEffectiveDesktopQuality(slotIdx, cam, slot) {
    if (!cam || !cam.has_sub) return "main";
    if (!canUseHd()) return "sub";
    if (state.recorders.has(slotIdx)) {
      const p = state.players.get(slotIdx);
      if (p) return p.quality;
    }
    if (state.bwMode !== "live") {
      if (state.fsSlotIdx === slotIdx) {
        if (slot && slot.fsQualityOverride) return slot.fsQualityOverride;
        // Auto-HD in fullscreen via Make-Before-Break: SD keeps playing live at 0ms while HD
        // warms up in the background and seamlessly swaps in as soon as the first HD frame decodes!
        return "main";
      }
      if (state.gridSize >= 2 && !(slot && slot.manualHd)) {
        return "sub"; // Auto-SD on small grid tiles
      }
    }
    return slot && slot.quality === "main" ? "main" : "sub";
  }

  function syncBandwidthUiControls() {
    const sel = $("#bw-mode-select");
    if (sel && sel.value !== state.bwMode) sel.value = state.bwMode;
    const mobBtn = $("#mob-bw-btn");
    if (mobBtn) {
      const icon = state.bwMode === "eco" ? "📉" : state.bwMode === "live" ? "⚡" : "🌿";
      mobBtn.textContent = icon;
      mobBtn.classList.toggle("active", state.bwMode === "eco");
      mobBtn.title =
        state.bwMode === "eco"
          ? window.CctvI18n.t("Трафик: Эконом 1к/с (нажмите для смены)", "Bandwidth: Eco 1fps (tap to switch)")
          : state.bwMode === "live"
          ? window.CctvI18n.t("Трафик: Живой поток (нажмите для смены)", "Bandwidth: Live stream (tap to switch)")
          : window.CctvI18n.t("Трафик: Авто (нажмите для смены)", "Bandwidth: Auto (tap to switch)");
    }
  }

  const CELL_ICONS = {
    play: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
    pause: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>',
    muted: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>',
    sound: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>',
    snap: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>',
    rec: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="12" r="6"/></svg>',
    recStop: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
    archive: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/></svg>',
    expand: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>',
    monitor: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="3" width="20" height="14" rx="2"/><line x1="8" y1="21" x2="16" y2="21"/><line x1="12" y1="17" x2="12" y2="21"/></svg>',
    close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  };

  function setCellPauseBtnState(btn, isPausedOrStopped) {
    if (!btn) return;
    btn.innerHTML = isPausedOrStopped ? CELL_ICONS.play : CELL_ICONS.pause;
    btn.classList.toggle("active-state", Boolean(isPausedOrStopped));
    btn.title = isPausedOrStopped
      ? window.CctvI18n.t("Запустить / Продолжить поток", "Start / Resume stream")
      : window.CctvI18n.t("Пауза (0% трафика)", "Pause (0% bandwidth)");
  }

  function applyBandwidthModeToAllPlayers() {
    syncBandwidthUiControls();
    let stagger = 0;
    for (const [slotIdx, player] of state.players.entries()) {
      const slot = state.slots[slotIdx];
      const cam = slot ? state.cameraMap.get(slot.cameraId) : null;
      if (!slot || !cam) continue;
      const wantEco = shouldUseEcoForDesktopSlot(slotIdx);
      const wantQ = getEffectiveDesktopQuality(slotIdx, cam, slot);
      const entry = state.cellMap.get(slotIdx);
      if (entry && entry.hoverQBtn) {
        const lbl = wantQ === "sub" ? "SD" : "HD";
        entry.hoverQBtn.textContent = lbl;
        entry.hoverQBtn.classList.toggle("is-hd", wantQ === "main");
      }
      if (player.ecoMode !== wantEco) {
        // Update quality before switching eco/live so we never double-reconnect
        player.quality = wantQ;
        player.setEcoMode(wantEco, stagger++ * 35);
      } else if (player.quality !== wantQ) {
        player.setQuality(wantQ);
      }
    }
    const wantMobEco = shouldUseEcoForMobileCard();
    let mStagger = 0;
    for (const player of mobState.players.values()) {
      if (player.ecoMode !== wantMobEco) player.setEcoMode(wantMobEco, mStagger++ * 35);
    }
  }

  function setBandwidthMode(mode, notify = true) {
    if (!["auto", "live", "eco"].includes(mode)) return;
    state.bwMode = mode;
    try { localStorage.setItem("cctv_bw_mode", mode); } catch {}
    if (mode !== "live") {
      // Clear per-tile manual HD flags when switching into Auto/Eco so Auto-SD takes effect immediately
      for (const s of state.slots) {
        if (s) delete s.manualHd;
      }
    }
    applyBandwidthModeToAllPlayers();
    if (notify) {
      const label =
        mode === "eco"
          ? window.CctvI18n.t("Экономный трафик: 1 к/с в сетке (живое видео в полном экране)", "Eco traffic: 1fps in grid (live video in fullscreen)")
          : mode === "live"
          ? window.CctvI18n.t("Режим «Живой»: плавный поток на всех камерах", "Live mode: smooth video on all cameras")
          : window.CctvI18n.t("Режим «Авто»: плавный Авто-SD в сетке и бесшовный HD в полном экране (1 к/с только на медленной сети)", "Auto mode: smooth Auto-SD in grid and seamless HD in fullscreen (1fps only on slow networks)");
      showToast(label);
    }
  }

  const bwModeSelect = $("#bw-mode-select");
  if (bwModeSelect) {
    bwModeSelect.value = state.bwMode;
    bwModeSelect.addEventListener("change", () => setBandwidthMode(bwModeSelect.value, true));
  }
  const mobBwBtn = $("#mob-bw-btn");
  if (mobBwBtn) {
    mobBwBtn.addEventListener("click", () => {
      const next = state.bwMode === "auto" ? "eco" : state.bwMode === "eco" ? "live" : "auto";
      setBandwidthMode(next, true);
    });
  }
  syncBandwidthUiControls();
  try {
    const netConn = navigator.connection || navigator.mozConnection || navigator.webkitConnection;
    if (netConn && typeof netConn.addEventListener === "function") {
      netConn.addEventListener("change", () => {
        if (state.bwMode === "auto") applyBandwidthModeToAllPlayers();
      });
    }
  } catch {}

  // Keep all active grid streams warm across fullscreen enter/exit so both entering and exiting
  // fullscreen are instant (1 frame / 0ms, ZERO stop): HD/SD swaps happen make-before-break in the background!
  function syncLiveFullscreenState() {
    const fsEl = document.fullscreenElement || document.querySelector(".cell-video-wrap.is-pseudo-fs");
    const fsCell = fsEl ? fsEl.closest(".grid-cell") : null;
    const fsPageEl = fsEl ? fsEl.closest(".monitor-grid-page") : null;
    const hasPseudoFs = Boolean(document.querySelector(".cell-video-wrap.is-pseudo-fs"));
    const grid = $("#camera-grid");
    if (grid) grid.classList.toggle("has-pseudo-fs", hasPseudoFs);
    for (const pageEl of state.pageContainers.values()) {
      pageEl.classList.toggle("has-pseudo-fs", Boolean(hasPseudoFs && pageEl === fsPageEl));
    }
    const newFsSlot = fsCell ? Number(fsCell.dataset.slotIdx) : null;
    const prevFsSlot = state.fsSlotIdx;
    for (const t of state.offscreenTimers.values()) clearTimeout(t);
    state.offscreenTimers.clear();
    if (newFsSlot !== null && !Number.isNaN(newFsSlot)) {
      if (prevFsSlot !== newFsSlot && state.slots[newFsSlot]) {
        delete state.slots[newFsSlot].fsQualityOverride;
      }
      state.fsSlotIdx = newFsSlot;
    } else {
      if (prevFsSlot !== null && state.slots[prevFsSlot]) {
        delete state.slots[prevFsSlot].fsQualityOverride;
      }
      state.fsSlotIdx = null;
      state.fsAutoHdSlot = null;
    }
    if (prevFsSlot !== state.fsSlotIdx) {
      applyBandwidthModeToAllPlayers();
      // Gently unpause ONLY if the browser compositor paused a video during native OS fullscreen exit
      // (NEVER hard-seek currentTime — hard-seeking flushes H.264 decoders and causes visible hitches!)
      for (const player of state.players.values()) {
        if (!player.destroyed && !player.suspended && !player.pausedByUser && !player.ecoMode && player.video && player.video.paused) {
          player.video.play().catch(() => {});
        }
      }
      // Refresh adaptive OSD contrast for the newly expanded/restored tile without blocking playback
      const targetSlot = state.fsSlotIdx !== null ? state.fsSlotIdx : prevFsSlot;
      const entry = targetSlot !== null ? state.cellMap.get(targetSlot) : null;
      if (entry && entry.clockEl && !entry.clockEl.classList.contains("hidden") && window.CctvOsd) {
        window.CctvOsd.sampleAndAdapt(entry.clockEl, true);
      }
    }
  }

  function stepDesktopFullscreen(delta) {
    if (state.fsSlotIdx === null || state.activeView !== "live") return;
    const wasOsFs = Boolean(document.fullscreenElement);
    const curEntry = state.cellMap.get(state.fsSlotIdx);

    // In 1x1 grid, arrow keys smoothly flip across preloaded pages without leaving fullscreen!
    if (state.gridSize === 1) {
      const tourPages = getTourPages();
      if (tourPages.length <= 1) return;
      const nextPage = getTourNextPage(state.page, delta);
      if (nextPage === state.page) return;
      if (curEntry && curEntry.videoWrap) {
        curEntry.videoWrap.classList.remove("is-pseudo-fs", "fs-controls-visible");
      }
      if (wasOsFs) {
        document.exitFullscreen().catch(() => {});
      }
      switchToPage(nextPage, { keepFullscreen: true, resetTour: true });
      const nextEntry = state.cellMap.get(nextPage);
      if (nextEntry && nextEntry.videoWrap) {
        nextEntry.videoWrap.classList.add("is-pseudo-fs", "fs-controls-visible");
      }
      syncLiveFullscreenState();
      return;
    }

    const perPage = cellsPerPage();
    const pageStart = state.page * perPage;
    const pageEnd = pageStart + perPage;
    const playingSlotsOnPage = Array.from(state.cellMap.entries())
      .filter(([idx, e]) => idx >= pageStart && idx < pageEnd && e && e.camId !== null && state.slots[idx] && state.slots[idx].playing)
      .map(([idx]) => idx)
      .sort((a, b) => a - b);
    const activeSlots = playingSlotsOnPage.length > 1
      ? playingSlotsOnPage
      : Array.from(state.cellMap.entries())
          .filter(([idx, e]) => idx >= pageStart && idx < pageEnd && e && e.camId !== null)
          .map(([idx]) => idx)
          .sort((a, b) => a - b);
    if (activeSlots.length <= 1) return;
    const curPos = activeSlots.indexOf(state.fsSlotIdx);
    const nextIdx = activeSlots[(curPos + delta + activeSlots.length) % activeSlots.length];
    if (nextIdx === state.fsSlotIdx) return;
    const nextEntry = state.cellMap.get(nextIdx);
    if (!nextEntry || !nextEntry.videoWrap) return;
    if (curEntry && curEntry.videoWrap) {
      curEntry.videoWrap.classList.remove("is-pseudo-fs", "fs-controls-visible");
    }
    if (wasOsFs) {
      document.exitFullscreen().catch(() => {});
    }
    nextEntry.videoWrap.classList.add("is-pseudo-fs", "fs-controls-visible");
    syncLiveFullscreenState();
  }

  document.addEventListener("fullscreenchange", () => {
    if (state.activeView !== "live") return;
    syncLiveFullscreenState();
  });

  document.addEventListener("keydown", (e) => {
    if (state.activeView !== "live" || mobFocus.open) return;
    const inField = document.activeElement && ["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName);
    if (e.key === "Escape") {
      const pfs = document.querySelector(".cell-video-wrap.is-pseudo-fs");
      if (pfs) {
        pfs.classList.remove("is-pseudo-fs", "fs-controls-visible");
        syncLiveFullscreenState();
      }
    } else if (state.fsSlotIdx !== null && (e.key === "ArrowRight" || e.key === "ArrowLeft")) {
      if (inField) return;
      e.preventDefault();
      stepDesktopFullscreen(e.key === "ArrowRight" ? 1 : -1);
    } else if (state.fsSlotIdx === null && !inField && (e.key === "PageDown" || e.key === "PageUp")) {
      if (getNavigablePages().length <= 1) return;
      e.preventDefault();
      stepNavigablePage(e.key === "PageDown" ? 1 : -1, { resetTour: true });
    }
  });

  // Server-side Warm GOP Hub + Background Traffic Pause:
  // - Quick Alt-Tab (<12s): stays live (0ms).
  // - Minimized >12s: suspends client WS so client bandwidth drops to 0 Mbps while server holds
  //   the stream warm with its latest keyframe GOP -> instant ~0.2-0.4s resume when window restores!
  document.addEventListener("visibilitychange", () => {
    if (!state.user) return;
    if (document.hidden) {
      clearTimeout(state.bgPauseTimer);
      state.bgPauseTimer = setTimeout(() => {
        state.bgPauseTimer = null;
        if (!document.hidden || !state.user || state.activeView !== "live") return;
        state.bgSuspended = true;
        for (const [slotIdx, player] of state.players.entries()) {
          if (state.recorders.has(slotIdx)) continue; // keep active local recording alive
          player.suspend("bg");
        }
        for (const player of mobState.players.values()) {
          player.suspend("bg");
        }
        if (mobFocus.player) {
          mobFocus.player.suspend("bg");
        }
        for (const pre of mobFocus.preloadMap.values()) {
          if (pre && pre.player) pre.player.suspend("bg");
        }
        updateMobileLiveCounter();
      }, 12000);
      return;
    }

    clearTimeout(state.bgPauseTimer);
    state.bgPauseTimer = null;
    if (state.activeView !== "live") return;

    if (state.bgSuspended) {
      state.bgSuspended = false;
      const perPage = cellsPerPage();
      const activeStart = state.page * perPage;
      const activeEnd = activeStart + perPage;
      let activeIdx = 0;
      let bgIdx = 0;
      // Wake active page cameras first (~0.2-0.3s), then preloaded background pages right after
      for (const [slotIdx, player] of state.players.entries()) {
        if (slotIdx >= activeStart && slotIdx < activeEnd) {
          player.resume("bg", activeIdx++ * 20);
        } else {
          player.resume("bg", 220 + bgIdx++ * 45);
        }
      }
      let mIdx = 0;
      for (const player of mobState.players.values()) {
        player.resume("bg", mIdx++ * 20);
      }
      if (mobFocus.player) {
        mobFocus.player.resume("bg", 0);
      }
      let pIdx = 0;
      for (const pre of mobFocus.preloadMap.values()) {
        if (pre && pre.player) pre.player.resume("bg", 220 + pIdx++ * 100);
      }
      updateMobileLiveCounter();
    } else {
      for (const player of state.players.values()) {
        if (typeof player.nudgeOnVisible === "function") player.nudgeOnVisible(true);
      }
      for (const player of mobState.players.values()) {
        if (typeof player.nudgeOnVisible === "function") player.nudgeOnVisible(true);
      }
      if (mobFocus.player && typeof mobFocus.player.nudgeOnVisible === "function") {
        mobFocus.player.nudgeOnVisible(true);
      }
      for (const pre of mobFocus.preloadMap.values()) {
        if (pre && pre.player && typeof pre.player.nudgeOnVisible === "function") pre.player.nudgeOnVisible(true);
      }
    }
  });

  window.addEventListener("online", () => {
    if (!state.user || document.hidden || state.activeView !== "live") return;
    for (const player of state.players.values()) {
      if (typeof player.nudgeOnVisible === "function") player.nudgeOnVisible(true);
    }
    for (const player of mobState.players.values()) {
      if (typeof player.nudgeOnVisible === "function") player.nudgeOnVisible(true);
    }
    if (mobFocus.player && typeof mobFocus.player.nudgeOnVisible === "function") {
      mobFocus.player.nudgeOnVisible(true);
    }
    for (const pre of mobFocus.preloadMap.values()) {
      if (pre && pre.player && typeof pre.player.nudgeOnVisible === "function") pre.player.nudgeOnVisible(true);
    }
  });

  // Shared 1-second OSD clock ticker for cameras with corner date/time enabled (0% CPU when hidden)
  let liveOsdClockTimer = null;
  function fmtLiveOsdNow() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getDate())}.${p(d.getMonth() + 1)}.${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }
  function renderLiveOsdClock(clockEl, stamp) {
    if (!clockEl) return;
    const text = stamp || fmtLiveOsdNow();
    if (window.CctvOsd && typeof window.CctvOsd.update === "function") {
      window.CctvOsd.update(clockEl, text, true);
    } else {
      clockEl.textContent = text;
    }
  }

  function tickLiveOsdClocks() {
    if (document.hidden || state.activeView !== "live") return;
    let stamp = null;
    const perPage = cellsPerPage();
    const activeStart = state.page * perPage;
    const activeEnd = activeStart + perPage;
    for (const [slotIdx, entry] of state.cellMap.entries()) {
      if (slotIdx < activeStart || slotIdx >= activeEnd) continue;
      if (entry && entry.clockEl && !entry.clockEl.classList.contains("hidden")) {
        if (!stamp) stamp = fmtLiveOsdNow();
        renderLiveOsdClock(entry.clockEl, stamp);
      }
    }
    for (const entry of mobState.cards.values()) {
      if (entry && entry.clockEl && !entry.clockEl.classList.contains("hidden")) {
        if (!stamp) stamp = fmtLiveOsdNow();
        renderLiveOsdClock(entry.clockEl, stamp);
      }
    }
    const focusClk = $("#mob-focus-clock");
    if (focusClk && !focusClk.classList.contains("hidden")) {
      if (!stamp) stamp = fmtLiveOsdNow();
      renderLiveOsdClock(focusClk, stamp);
    }
  }
  function ensureLiveOsdClockTicker() {
    if (liveOsdClockTimer) return;
    liveOsdClockTimer = setInterval(tickLiveOsdClocks, 1000);
  }

  // ---------- Frigate-Style Mobile Live Feed & Immersive Single-Camera Viewer ----------
  const mobileMediaQuery = window.matchMedia("(max-width: 760px), (max-height: 500px) and (pointer: coarse)");
  const isMobileLiveMode = () => mobileMediaQuery.matches || mobFocus.open;

  const mobState = {
    group: "all",
    search: "",
    cols: Number(localStorage.getItem("cctv_mob_cols") || 1) === 2 ? 2 : 1,
    pausedAll: false,
    players: new Map(), // camId -> CCTVPlayer
    cards: new Map(), // camId -> { card, video, dot, overlay, clockEl, qBadge, cam }
    offTimers: new Map(), // camId -> timerId
    observer: null,
  };

  const MOB_TOUR_INTERVALS = [5, 10, 20, 30, 60];
  const savedMobTourSec = Number(localStorage.getItem("cctv_mob_tour_sec"));

  const mobFocus = {
    open: false,
    camId: null,
    quality: "sub",
    player: null,
    videoEl: null,
    adopted: null, // { camId, video, parent, nextSibling, origOnStatus, origOnVideoSwap, origOnSwitching, player }
    preloadMap: new Map(), // camId -> { video, player }
    tourTimer: null,
    tourRunning: false,
    tourSec: MOB_TOUR_INTERVALS.includes(savedMobTourSec) ? savedMobTourSec : 10,
    zoom: 1,
    panX: 0,
    panY: 0,
    hideTimer: null,
    controlsWired: false,
    swipeHintShown: false,
  };

  function getActiveMobFocusVideo() {
    if (mobFocus.adopted && mobFocus.adopted.video) return mobFocus.adopted.video;
    if (mobFocus.videoEl && mobFocus.videoEl.isConnected) return mobFocus.videoEl;
    return $("#mob-focus-video");
  }

  function destroyMobFocusPreload(camId) {
    const pre = mobFocus.preloadMap.get(camId);
    if (!pre) return;
    mobFocus.preloadMap.delete(camId);
    try { if (pre.player) pre.player.destroy(); } catch {}
    try { if (pre.video && pre.video.parentNode) pre.video.remove(); } catch {}
  }

  function clearMobFocusPreloads() {
    for (const cid of Array.from(mobFocus.preloadMap.keys())) {
      destroyMobFocusPreload(cid);
    }
  }

  function getMobFocusNeighborIds(list, activeCamId) {
    if (!Array.isArray(list) || list.length <= 1) return [];
    const idx = list.findIndex((c) => c.id === activeCamId);
    if (idx === -1) return [];
    const nextId = list[(idx + 1) % list.length].id;
    const prevId = list[(idx - 1 + list.length) % list.length].id;
    const ids = [];
    if (nextId !== activeCamId) ids.push(nextId);
    // Keep both next & prev warm in background (on slow/eco networks keep only next)
    if (!isSlowConnection() && state.bwMode !== "eco" && prevId !== activeCamId && !ids.includes(prevId)) {
      ids.push(prevId);
    }
    return ids;
  }

  function syncMobFocusPreloads(list, activeCamId) {
    const stage = $("#mob-focus-stage");
    if (!mobFocus.open || !stage || document.hidden || state.bgSuspended) {
      clearMobFocusPreloads();
      return;
    }
    const wantIds = getMobFocusNeighborIds(list, activeCamId);
    const wantSet = new Set(wantIds);

    for (const cid of Array.from(mobFocus.preloadMap.keys())) {
      if (!wantSet.has(cid) || cid === activeCamId) {
        destroyMobFocusPreload(cid);
      }
    }

    let stagger = 0;
    for (const cid of wantIds) {
      if (mobFocus.preloadMap.has(cid)) {
        const pre = mobFocus.preloadMap.get(cid);
        if (pre && pre.player && typeof pre.player.setBackgroundPage === "function") {
          pre.player.setBackgroundPage(true);
        }
        continue;
      }
      // If the neighbor camera is already streaming live in the mobile feed, adopt will reuse it at 0ms -> no duplicate WS!
      const feedPl = mobState.players.get(cid);
      if (feedPl && !feedPl.destroyed && !feedPl.suspended && !feedPl.pausedByUser && !feedPl.ecoMode) {
        continue;
      }
      const cam = state.cameraMap.get(cid);
      if (!cam) continue;

      const v = document.createElement("video");
      v.autoplay = true;
      v.muted = true;
      v.playsInline = true;
      v.className = "mob-focus-preload-video";
      stage.insertBefore(v, stage.firstChild);

      const q = cam.has_sub ? "sub" : "main";
      const entry = { video: v, player: null };
      const pl = new window.CCTVPlayer(v, cid, q, () => {});
      pl.setBackgroundPage(true);
      pl.onVideoSwap = (newVid) => {
        entry.video = newVid;
        newVid.classList.add("mob-focus-preload-video");
      };
      entry.player = pl;
      mobFocus.preloadMap.set(cid, entry);
      pl.start(220 + stagger++ * 120);
    }
  }

  function updateMobileTourUi() {
    const tourBtn = $("#mob-focus-tour");
    const secBtn = $("#mob-focus-tour-sec");
    const liveTourBtn = $("#mob-live-tour-btn");
    const running = Boolean(mobFocus.tourRunning);
    if (tourBtn) tourBtn.classList.toggle("active", running);
    if (liveTourBtn) liveTourBtn.classList.toggle("active", running);
    if (secBtn) {
      secBtn.textContent = `${mobFocus.tourSec}${window.CctvI18n.t("с", "s")}`;
      secBtn.classList.toggle("hidden", !running);
    }
  }

  function stopMobileTour() {
    clearInterval(mobFocus.tourTimer);
    mobFocus.tourTimer = null;
    mobFocus.tourRunning = false;
    updateMobileTourUi();
  }

  function restartMobileTourInterval() {
    clearInterval(mobFocus.tourTimer);
    mobFocus.tourTimer = setInterval(() => {
      if (!mobFocus.open || document.hidden || state.bgSuspended || state.activeView !== "live") return;
      if (mobFocus.zoom > 1.02) return;
      if (mobFocus.player && mobFocus.player.pausedByUser) return;
      const list = getMobileFilteredCameras();
      if (list.length <= 1) {
        stopMobileTour();
        return;
      }
      stepMobileFocusCamera(1, false);
    }, mobFocus.tourSec * 1000);
  }

  function startMobileTour() {
    const list = getMobileFilteredCameras();
    if (list.length <= 1) {
      showToast(window.CctvI18n.t("Для тура нужно больше 1 камеры", "A tour requires more than 1 camera"));
      return;
    }
    mobFocus.tourRunning = true;
    updateMobileTourUi();
    restartMobileTourInterval();
    if (mobFocus.open && mobFocus.camId) {
      syncMobFocusPreloads(list, mobFocus.camId);
    }
    showToast(`${window.CctvI18n.t("Мобильный тур запущен (каждые", "Mobile tour started (every")} ${mobFocus.tourSec} ${window.CctvI18n.t("сек.)", "sec)")}`);
  }

  function releaseAdoptedMobFocusVideo() {
    const ad = mobFocus.adopted;
    if (!ad) return;
    mobFocus.adopted = null;
    const { parent, nextSibling, origOnStatus, origOnVideoSwap, origOnSwitching, player } = ad;
    const video = (player && player.video) || ad.video;
    try {
      video.style.transform = "";
      video.classList.remove("mob-focus-adopted-video");
      if (player) {
        if (player.audioEnabled && typeof player.setAudioEnabled === "function") {
          player.setAudioEnabled(false);
        } else {
          video.muted = true;
        }
        player.onStatus = origOnStatus;
        player.onVideoSwap = origOnVideoSwap;
        player.onSwitching = origOnSwitching;
      }
      const qBtn = $("#mob-focus-q");
      if (qBtn) qBtn.classList.remove("is-switching");
      if (parent && parent.isConnected) {
        if (nextSibling && nextSibling.parentNode === parent) {
          parent.insertBefore(video, nextSibling);
        } else {
          parent.insertBefore(video, parent.firstChild);
        }
        if (player && !player.destroyed && !player.suspended && !player.pausedByUser && video.paused) {
          video.play().catch(() => {});
        }
      }
    } catch {}
    const placeholderVid = $("#mob-focus-video");
    if (placeholderVid) placeholderVid.classList.remove("hidden");
  }

  function getMobileFilteredCameras() {
    let list = state.cameras || [];
    if (mobState.group !== "all") {
      list = list.filter((c) => c.recorder_name === mobState.group);
    }
    const q = (mobState.search || "").trim().toLowerCase();
    if (q) {
      list = list.filter(
        (c) =>
          String(c.name || "").toLowerCase().includes(q) ||
          String(c.recorder_name || "").toLowerCase().includes(q)
      );
    }
    return list;
  }

  function updateMobileLiveCounter() {
    const el = $("#mob-live-count");
    if (!el) return;
    if (mobState.pausedAll) {
      el.textContent = `⏸ ${window.CctvI18n.t("Пауза", "Paused")}`;
      el.classList.add("is-paused");
      return;
    }
    el.classList.remove("is-paused");
    let active = 0;
    for (const p of mobState.players.values()) {
      if (!p.destroyed && !p.suspended && !p.pausedByUser) active += 1;
    }
    el.textContent = `● ${active} ${window.CctvI18n.t("в эфире", "live")}`;
  }

  function ensureMobileFeedObserver() {
    if (mobState.observer || typeof IntersectionObserver === "undefined") return mobState.observer;
    const feed = $("#mob-cam-feed");
    if (!feed) return null;
    mobState.observer = new IntersectionObserver(
      (entries) => {
        if (state.activeView !== "live" || !isMobileLiveMode() || document.hidden || state.bgSuspended) return;
        let stagger = 0;
        for (const io of entries) {
          const camId = Number(io.target.dataset.camId);
          if (Number.isNaN(camId)) continue;
          const cardEntry = mobState.cards.get(camId);
          if (!cardEntry) continue;
          const prevT = mobState.offTimers.get(camId);
          if (io.isIntersecting) {
            if (prevT) {
              clearTimeout(prevT);
              mobState.offTimers.delete(camId);
            }
            if (mobState.pausedAll) continue;
            let player = mobState.players.get(camId);
            if (!player) {
              const initQ = cardEntry.cam.has_sub ? "sub" : "main";
              player = new window.CCTVPlayer(cardEntry.video, camId, initQ, cardEntry.updateStatus);
              player.onVideoSwap = (newVid) => {
                cardEntry.video = newVid;
                if (mobFocus.adopted && mobFocus.adopted.camId === camId) {
                  mobFocus.adopted.video = newVid;
                }
              };
              player.ecoMode = shouldUseEcoForMobileCard();
              mobState.players.set(camId, player);
              player.start(stagger++ * 55);
            } else if (player.suspended) {
              player.ecoMode = shouldUseEcoForMobileCard();
              player.resume("offscreen", stagger++ * 45);
            }
          } else {
            if (prevT) continue;
            const t = setTimeout(() => {
              mobState.offTimers.delete(camId);
              const player = mobState.players.get(camId);
              if (player && !player.pausedByUser) {
                player.suspend("offscreen");
                updateMobileLiveCounter();
              }
            }, 1500);
            mobState.offTimers.set(camId, t);
          }
        }
        updateMobileLiveCounter();
      },
      // Pre-warm 1-2 cards ahead of scroll on normal networks so scrolling reveals live video without black flashes
      { root: feed, rootMargin: isSlowConnection() || state.bwMode === "eco" ? "40px 0px" : "320px 0px", threshold: 0.05 }
    );
    return mobState.observer;
  }

  function destroyMobileCard(camId) {
    const t = mobState.offTimers.get(camId);
    if (t) {
      clearTimeout(t);
      mobState.offTimers.delete(camId);
    }
    const p = mobState.players.get(camId);
    if (p) {
      p.destroy();
      mobState.players.delete(camId);
    }
    const entry = mobState.cards.get(camId);
    if (entry) {
      if (mobState.observer && entry.card) {
        try { mobState.observer.unobserve(entry.card); } catch {}
      }
      if (entry.card && entry.card.parentNode) entry.card.remove();
      mobState.cards.delete(camId);
    }
  }

  function destroyMobileLiveFeed() {
    for (const t of mobState.offTimers.values()) clearTimeout(t);
    mobState.offTimers.clear();
    if (mobState.observer) {
      try { mobState.observer.disconnect(); } catch {}
      mobState.observer = null;
    }
    for (const p of mobState.players.values()) p.destroy();
    mobState.players.clear();
    mobState.cards.clear();
    const feed = $("#mob-cam-feed");
    if (feed) feed.innerHTML = "";
    updateMobileLiveCounter();
  }

  function renderMobileGroupPills() {
    const wrap = $("#mob-group-pills");
    if (!wrap) return;
    const groups = new Map();
    for (const c of state.cameras) {
      const g = c.recorder_name || window.CctvI18n.t("Камеры", "Cameras");
      groups.set(g, (groups.get(g) || 0) + 1);
    }
    if (mobState.group !== "all" && !groups.has(mobState.group)) {
      mobState.group = "all";
    }
    const items = [
      { key: "all", label: `${window.CctvI18n.t("Все", "All")} (${state.cameras.length})` },
      ...Array.from(groups.entries()).map(([name, cnt]) => ({ key: name, label: `${name} (${cnt})` })),
    ];
    wrap.innerHTML = "";
    for (const it of items) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `mob-group-pill ${mobState.group === it.key ? "active" : ""}`;
      btn.textContent = it.label;
      btn.addEventListener("click", () => {
        if (mobState.group === it.key) return;
        mobState.group = it.key;
        renderMobileLiveFeed();
      });
      wrap.appendChild(btn);
    }
  }

  function renderMobileLiveFeed() {
    const feed = $("#mob-cam-feed");
    if (!feed) return;
    renderMobileGroupPills();

    const colsBtn = $("#mob-cols-btn");
    if (colsBtn) colsBtn.textContent = mobState.cols === 1 ? "⊞" : "▬";
    feed.classList.toggle("cols-1", mobState.cols === 1);
    feed.classList.toggle("cols-2", mobState.cols === 2);

    const pauseBtn = $("#mob-live-pause-all");
    if (pauseBtn) {
      pauseBtn.textContent = mobState.pausedAll ? "▶" : "⏸";
      pauseBtn.classList.toggle("active", mobState.pausedAll);
    }

    const filtered = getMobileFilteredCameras();
    const keepIds = new Set(filtered.map((c) => c.id));

    for (const cid of Array.from(mobState.cards.keys())) {
      if (!keepIds.has(cid)) destroyMobileCard(cid);
    }

    const emptyOld = feed.querySelector(".mob-feed-empty");
    if (filtered.length === 0) {
      if (!emptyOld) {
        const em = document.createElement("div");
        em.className = "mob-feed-empty muted";
        em.textContent = window.CctvI18n.t("Камеры не найдены", "No cameras found");
        feed.appendChild(em);
      }
      updateMobileLiveCounter();
      return;
    }
    if (emptyOld) emptyOld.remove();

    const obs = ensureMobileFeedObserver();
    const showGroupSub = mobState.group === "all";

    filtered.forEach((cam, idx) => {
      const existing = mobState.cards.get(cam.id);
      if (existing) {
        existing.cam = cam;
        existing.nameEl.textContent = cam.name;
        if (existing.subEl) {
          existing.subEl.textContent = cam.recorder_name || "";
          existing.subEl.classList.toggle("hidden", !showGroupSub);
        }
        if (existing.clockEl) {
          const isOnlineNow = existing.dot && existing.dot.classList.contains("online");
          const wantClock = Boolean(cam.show_clock) && isOnlineNow;
          existing.clockEl.classList.toggle("hidden", !wantClock);
          if (wantClock) {
            renderLiveOsdClock(existing.clockEl);
            ensureLiveOsdClockTicker();
          }
        }
        if (feed.children[idx] !== existing.card) {
          feed.insertBefore(existing.card, feed.children[idx] || null);
        }
        return;
      }

      const card = document.createElement("article");
      card.className = "mob-cam-card";
      card.dataset.camId = cam.id;

      const hasArch = canUseArchive() && cam.can_archive && (cam.archive_support === "full" || cam.archive_support === "partial");
      const showClk = Boolean(cam.show_clock);
      if (showClk) ensureLiveOsdClockTicker();
      const qTxt = cam.has_sub ? "SD" : "HD";

      card.innerHTML = `
        <video autoplay muted playsinline></video>
        <div class="cam-osd-clock hidden"></div>
        <div class="mob-card-overlay">${mobState.pausedAll ? window.CctvI18n.t("Пауза", "Paused") : window.CctvI18n.t("Подключение...", "Connecting...")}</div>
        <div class="mob-card-meta">
          <div class="mob-card-title-wrap">
            <span class="status-dot ${mobState.pausedAll ? "" : "connecting"}"></span>
            <div class="mob-card-texts">
              <span class="mob-card-name">${esc(cam.name)}</span>
              <span class="mob-card-sub${showGroupSub ? "" : " hidden"}">${esc(cam.recorder_name || "")}</span>
            </div>
          </div>
          <div class="mob-card-badges">
            <span class="mob-card-q">${qTxt}</span>
            ${hasArch ? `<button type="button" class="mob-card-arch-btn" title="${esc(window.CctvI18n.t("Архив камеры", "Camera archive"))}">🕒</button>` : ""}
          </div>
        </div>
      `;

      let video = card.querySelector("video");
      const dot = card.querySelector(".status-dot");
      const overlay = card.querySelector(".mob-card-overlay");
      const clockEl = card.querySelector(".cam-osd-clock");
      const nameEl = card.querySelector(".mob-card-name");
      const subEl = card.querySelector(".mob-card-sub");
      const qBadge = card.querySelector(".mob-card-q");
      const archBtn = card.querySelector(".mob-card-arch-btn");

      const updateStatus = (status, text) => {
        const dotSt = status === "suspended" || status === "paused" ? "connecting" : status;
        dot.className = `status-dot ${dotSt}`;
        if (clockEl) {
          const curCam = state.cameraMap.get(cam.id) || cam;
          const showClkNow = Boolean(curCam.show_clock) && status === "online";
          clockEl.classList.toggle("hidden", !showClkNow);
          if (showClkNow) {
            renderLiveOsdClock(clockEl);
            ensureLiveOsdClockTicker();
          }
        }
        const curCardEntry = mobState.cards.get(cam.id);
        const curVid = (curCardEntry && curCardEntry.video) || video;
        const hasPoster = Boolean(curVid && curVid.poster);
        if (status === "online") {
          overlay.classList.add("hidden");
          overlay.classList.remove("lite-badge");
        } else if ((status === "paused" || status === "suspended" || status === "connecting") && hasPoster) {
          overlay.textContent = text || window.CctvI18n.t("Подключение...", "Connecting...");
          overlay.classList.add("lite-badge");
          overlay.classList.remove("hidden");
        } else {
          overlay.textContent = text || window.CctvI18n.t("Подключение...", "Connecting...");
          overlay.classList.remove("lite-badge", "hidden");
        }
        updateMobileLiveCounter();
      };

      if (archBtn) {
        archBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          switchMainView("archive", cam.id);
        });
      }

      card.addEventListener("click", () => {
        openMobileFocusViewer(cam.id);
      });

      mobState.cards.set(cam.id, { card, video, dot, overlay, clockEl, nameEl, subEl, qBadge, cam, updateStatus });

      if (feed.children[idx] !== card) {
        feed.insertBefore(card, feed.children[idx] || null);
      }
      if (obs) obs.observe(card);
    });

    updateMobileLiveCounter();
  }

  // Mobile feed header controls
  const mobSearchToggle = $("#mob-search-toggle");
  const mobSearchInput = $("#mob-cam-search");
  if (mobSearchToggle && mobSearchInput) {
    mobSearchToggle.addEventListener("click", () => {
      const opening = mobSearchInput.classList.contains("hidden");
      mobSearchInput.classList.toggle("hidden", !opening);
      mobSearchToggle.classList.toggle("active", opening);
      if (opening) {
        mobSearchInput.focus();
      } else if (mobState.search) {
        mobState.search = "";
        mobSearchInput.value = "";
        renderMobileLiveFeed();
      }
    });
    mobSearchInput.addEventListener("input", (e) => {
      mobState.search = e.target.value || "";
      renderMobileLiveFeed();
    });
  }

  const mobColsBtn = $("#mob-cols-btn");
  if (mobColsBtn) {
    mobColsBtn.addEventListener("click", () => {
      mobState.cols = mobState.cols === 1 ? 2 : 1;
      try { localStorage.setItem("cctv_mob_cols", String(mobState.cols)); } catch {}
      renderMobileLiveFeed();
    });
  }

  const mobLiveTourBtn = $("#mob-live-tour-btn");
  if (mobLiveTourBtn) {
    mobLiveTourBtn.addEventListener("click", () => {
      const list = getMobileFilteredCameras();
      if (list.length <= 1) {
        showToast(window.CctvI18n.t("Для тура нужно больше 1 камеры", "A tour requires more than 1 camera"));
        return;
      }
      // Prefer the first currently live camera in feed so opening the mobile tour is 0ms instant!
      const liveFirst = list.find((c) => {
        const p = mobState.players.get(c.id);
        return p && !p.destroyed && !p.suspended && !p.pausedByUser && p.sb;
      });
      const startCam = liveFirst || list[0];
      openMobileFocusViewer(startCam.id);
      startMobileTour();
    });
  }

  const mobPauseAllBtn = $("#mob-live-pause-all");
  if (mobPauseAllBtn) {
    mobPauseAllBtn.addEventListener("click", () => {
      mobState.pausedAll = !mobState.pausedAll;
      if (mobState.pausedAll) {
        for (const p of mobState.players.values()) p.pauseLive();
      } else {
        for (const p of mobState.players.values()) p.resumeLive();
        // Also kick observer for cards that never started yet
        if (mobState.observer) {
          mobState.observer.disconnect();
          mobState.observer = null;
        }
        const obs = ensureMobileFeedObserver();
        if (obs) {
          for (const entry of mobState.cards.values()) obs.observe(entry.card);
        }
      }
      renderMobileLiveFeed();
    });
  }

  function applyMobFocusTransform() {
    const v = getActiveMobFocusVideo();
    const stage = $("#mob-focus-stage");
    const resetBtn = $("#mob-focus-zoom-reset");
    if (!v || !stage) return;
    if (mobFocus.zoom <= 1.02) {
      mobFocus.zoom = 1;
      mobFocus.panX = 0;
      mobFocus.panY = 0;
      v.style.transform = "";
      if (resetBtn) resetBtn.classList.add("hidden");
    } else {
      const maxX = (stage.clientWidth * (mobFocus.zoom - 1)) / (2 * mobFocus.zoom);
      const maxY = (stage.clientHeight * (mobFocus.zoom - 1)) / (2 * mobFocus.zoom);
      mobFocus.panX = Math.max(-maxX, Math.min(maxX, mobFocus.panX));
      mobFocus.panY = Math.max(-maxY, Math.min(maxY, mobFocus.panY));
      v.style.transform = `scale(${mobFocus.zoom.toFixed(2)}) translate(${mobFocus.panX.toFixed(1)}px, ${mobFocus.panY.toFixed(1)}px)`;
      if (resetBtn) {
        resetBtn.textContent = `${mobFocus.zoom.toFixed(1)}× ✕`;
        resetBtn.classList.remove("hidden");
      }
    }
  }

  function wireMobileFocusViewerOnce() {
    if (mobFocus.controlsWired) return;
    mobFocus.controlsWired = true;

    const overlay = $("#mob-focus-overlay");
    const stage = $("#mob-focus-stage");
    const video = $("#mob-focus-video");
    const qBtn = $("#mob-focus-q");
    const pauseBtn = $("#mob-focus-pause");
    const muteBtn = $("#mob-focus-mute");
    const snapBtn = $("#mob-focus-snap");
    const tourBtn = $("#mob-focus-tour");
    const tourSecBtn = $("#mob-focus-tour-sec");
    const fsBtn = $("#mob-focus-fs");
    const closeBtn = $("#mob-focus-close");
    const archBtn = $("#mob-focus-arch");
    const zoomReset = $("#mob-focus-zoom-reset");
    if (!overlay || !stage || !video) return;

    const bumpChromeAutoHide = () => {
      overlay.classList.remove("controls-hidden");
      clearTimeout(mobFocus.hideTimer);
      mobFocus.hideTimer = setTimeout(() => {
        if (!mobFocus.open) return;
        const isLandscapeOrFs =
          document.fullscreenElement === overlay ||
          window.innerWidth > window.innerHeight;
        if (isLandscapeOrFs) overlay.classList.add("controls-hidden");
      }, 4200);
    };

    closeBtn.addEventListener("click", () => closeMobileFocusViewer());
    archBtn.addEventListener("click", () => {
      const cid = mobFocus.camId;
      closeMobileFocusViewer();
      if (cid) switchMainView("archive", cid);
    });
    zoomReset.addEventListener("click", (e) => {
      e.stopPropagation();
      mobFocus.zoom = 1;
      applyMobFocusTransform();
    });

    qBtn.addEventListener("click", () => {
      const cam = state.cameraMap.get(mobFocus.camId);
      if (!cam || !cam.has_sub || !canUseHd()) return;
      mobFocus.quality = mobFocus.quality === "sub" ? "main" : "sub";
      qBtn.textContent = mobFocus.quality === "sub" ? "SD" : "HD";
      qBtn.classList.toggle("is-hd", mobFocus.quality === "main");
      if (mobFocus.adopted) {
        const fc = mobState.cards.get(mobFocus.camId);
        if (fc && fc.qBadge) {
          fc.qBadge.textContent = mobFocus.quality === "sub" ? "SD" : "HD";
          fc.qBadge.classList.toggle("is-hd", mobFocus.quality === "main");
        }
      }
      if (mobFocus.player) mobFocus.player.setQuality(mobFocus.quality, true);
      bumpChromeAutoHide();
    });

    pauseBtn.addEventListener("click", () => {
      if (!mobFocus.player) return;
      if (mobFocus.player.pausedByUser) {
        mobFocus.player.resumeLive();
        pauseBtn.innerHTML = CELL_ICONS.pause;
        pauseBtn.classList.remove("active");
      } else {
        mobFocus.player.pauseLive();
        pauseBtn.innerHTML = CELL_ICONS.play;
        pauseBtn.classList.add("active");
      }
      bumpChromeAutoHide();
    });

    muteBtn.addEventListener("click", () => {
      const activeVid = getActiveMobFocusVideo();
      const wantAudio = activeVid ? activeVid.muted : true;
      if (mobFocus.player && typeof mobFocus.player.setAudioEnabled === "function") {
        mobFocus.player.setAudioEnabled(wantAudio);
      } else if (activeVid) {
        activeVid.muted = !wantAudio;
      }
      muteBtn.innerHTML = wantAudio ? CELL_ICONS.sound : CELL_ICONS.muted;
      muteBtn.classList.toggle("active", wantAudio);
      bumpChromeAutoHide();
    });

    if (tourBtn) {
      tourBtn.addEventListener("click", () => {
        if (mobFocus.tourRunning) {
          stopMobileTour();
          showToast(window.CctvI18n.t("Тур остановлен", "Tour stopped"));
        } else {
          startMobileTour();
        }
        bumpChromeAutoHide();
      });
    }

    if (tourSecBtn) {
      tourSecBtn.addEventListener("click", () => {
        const idx = MOB_TOUR_INTERVALS.indexOf(mobFocus.tourSec);
        mobFocus.tourSec = MOB_TOUR_INTERVALS[(idx + 1) % MOB_TOUR_INTERVALS.length];
        try { localStorage.setItem("cctv_mob_tour_sec", String(mobFocus.tourSec)); } catch {}
        updateMobileTourUi();
        if (mobFocus.tourRunning) restartMobileTourInterval();
        showToast(`${window.CctvI18n.t("Интервал тура:", "Tour interval:")} ${mobFocus.tourSec}${window.CctvI18n.t("с", "s")}`);
        bumpChromeAutoHide();
      });
    }

    snapBtn.addEventListener("click", () => {
      const cam = state.cameraMap.get(mobFocus.camId);
      const activeVid = getActiveMobFocusVideo();
      if (!activeVid || !activeVid.videoWidth || !activeVid.videoHeight) {
        showToast(window.CctvI18n.t("Нет активного видео для снимка", "No active video to capture"));
        return;
      }
      const c = document.createElement("canvas");
      c.width = activeVid.videoWidth;
      c.height = activeVid.videoHeight;
      c.getContext("2d").drawImage(activeVid, 0, 0, c.width, c.height);
      c.toBlob((blob) => {
        if (!blob) return;
        const u = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = u;
        const safe = String((cam && cam.name) || "cam").replace(/[^a-zA-Z0-9а-яА-ЯёЁ_-]+/g, "_");
        a.download = `${safe}_${Date.now()}.jpg`;
        a.click();
        setTimeout(() => URL.revokeObjectURL(u), 2000);
        showToast(window.CctvI18n.t("Снимок сохранён", "Snapshot saved"));
      }, "image/jpeg", 0.92);
      bumpChromeAutoHide();
    });

    fsBtn.addEventListener("click", () => {
      if (document.fullscreenElement === overlay) {
        document.exitFullscreen().catch(() => {});
      } else if (overlay.requestFullscreen) {
        overlay.requestFullscreen().catch(() => {
          overlay.classList.toggle("is-immersive");
        });
      } else {
        overlay.classList.toggle("is-immersive");
      }
      bumpChromeAutoHide();
    });

    // Touch gestures on stage: swipe left/right to switch camera, 2-finger pinch-to-zoom, 1-finger pan, double-tap zoom
    let tStartX = 0;
    let tStartY = 0;
    let tPinchDist0 = 0;
    let tPinchZoom0 = 1;
    let tPanning = false;
    let tPanStartX = 0;
    let tPanStartY = 0;
    let tMoved = false;
    let lastTapAt = 0;

    stage.addEventListener("touchstart", (e) => {
      if (e.target.closest("button")) return;
      tMoved = false;
      if (e.touches.length === 2) {
        tPanning = false;
        tPinchDist0 = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        tPinchZoom0 = mobFocus.zoom;
      } else if (e.touches.length === 1) {
        tStartX = e.touches[0].clientX;
        tStartY = e.touches[0].clientY;
        if (mobFocus.zoom > 1.02) {
          tPanning = true;
          tPanStartX = tStartX - mobFocus.panX * mobFocus.zoom;
          tPanStartY = tStartY - mobFocus.panY * mobFocus.zoom;
        }
      }
    }, { passive: true });

    stage.addEventListener("touchmove", (e) => {
      if (e.touches.length === 2 && tPinchDist0 > 10) {
        e.preventDefault();
        tMoved = true;
        const d = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        mobFocus.zoom = Math.max(1, Math.min(5, tPinchZoom0 * (d / tPinchDist0)));
        applyMobFocusTransform();
      } else if (e.touches.length === 1) {
        const dx = e.touches[0].clientX - tStartX;
        const dy = e.touches[0].clientY - tStartY;
        if (Math.hypot(dx, dy) > 8) tMoved = true;
        if (tPanning && mobFocus.zoom > 1.02) {
          e.preventDefault();
          mobFocus.panX = (e.touches[0].clientX - tPanStartX) / mobFocus.zoom;
          mobFocus.panY = (e.touches[0].clientY - tPanStartY) / mobFocus.zoom;
          applyMobFocusTransform();
        }
      }
    }, { passive: false });

    stage.addEventListener("touchend", (e) => {
      tPinchDist0 = 0;
      tPanning = false;
      if (e.changedTouches.length === 1 && mobFocus.zoom <= 1.02) {
        const dx = e.changedTouches[0].clientX - tStartX;
        const dy = e.changedTouches[0].clientY - tStartY;
        if (Math.abs(dx) > 58 && Math.abs(dx) > Math.abs(dy) * 1.4) {
          stepMobileFocusCamera(dx < 0 ? 1 : -1);
          return;
        }
      }
      if (!tMoved) {
        const now = Date.now();
        if (now - lastTapAt < 280) {
          lastTapAt = 0;
          mobFocus.zoom = mobFocus.zoom > 1.2 ? 1 : 2.2;
          mobFocus.panX = 0;
          mobFocus.panY = 0;
          applyMobFocusTransform();
        } else {
          lastTapAt = now;
          if (overlay.classList.contains("controls-hidden")) {
            bumpChromeAutoHide();
          } else {
            overlay.classList.add("controls-hidden");
          }
        }
      }
    });

    document.addEventListener("keydown", (e) => {
      if (!mobFocus.open) return;
      if (e.key === "Escape") closeMobileFocusViewer();
      else if (e.key === "ArrowRight") stepMobileFocusCamera(1);
      else if (e.key === "ArrowLeft") stepMobileFocusCamera(-1);
    });
  }

  function stepMobileFocusCamera(delta, isManual = true) {
    const list = getMobileFilteredCameras();
    if (list.length <= 1) return;
    const idx = list.findIndex((c) => c.id === mobFocus.camId);
    const nextIdx = idx === -1 ? 0 : (idx + delta + list.length) % list.length;
    openMobileFocusViewer(list[nextIdx].id);
    if (isManual && mobFocus.tourRunning) {
      restartMobileTourInterval();
    }
  }

  function renderMobileFocusStrip(list, activeId) {
    const strip = $("#mob-focus-strip");
    if (!strip) return;
    strip.innerHTML = "";
    if (list.length <= 1) {
      strip.classList.add("hidden");
      return;
    }
    strip.classList.remove("hidden");
    let activeBtn = null;
    for (const c of list) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `mob-focus-chip ${c.id === activeId ? "active" : ""}`;
      btn.textContent = c.name;
      btn.addEventListener("click", () => {
        if (c.id !== mobFocus.camId) {
          openMobileFocusViewer(c.id);
          if (mobFocus.tourRunning) restartMobileTourInterval();
        }
      });
      strip.appendChild(btn);
      if (c.id === activeId) activeBtn = btn;
    }
    if (activeBtn) {
      try { activeBtn.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" }); } catch {}
    }
  }

  function openMobileFocusViewer(camId) {
    wireMobileFocusViewerOnce();
    const cam = state.cameraMap.get(camId);
    const overlay = $("#mob-focus-overlay");
    const stage = $("#mob-focus-stage");
    const placeholderVideo = $("#mob-focus-video");
    const statusEl = $("#mob-focus-status");
    const dotEl = $("#mob-focus-dot");
    const clockEl = $("#mob-focus-clock");
    const qBtn = $("#mob-focus-q");
    const pauseBtn = $("#mob-focus-pause");
    const muteBtn = $("#mob-focus-mute");
    const archBtn = $("#mob-focus-arch");
    if (!cam || !overlay || !placeholderVideo || !stage) return;

    const list = getMobileFilteredCameras();
    const idx = list.findIndex((c) => c.id === cam.id);
    const nextNeighbors = new Set(getMobFocusNeighborIds(list, cam.id));

    // Preserve previous active camera as a background preload if it stays a neighbor (0ms back swipe!)
    if (mobFocus.adopted) {
      releaseAdoptedMobFocusVideo();
      mobFocus.player = null;
      mobFocus.videoEl = null;
    } else if (mobFocus.player) {
      const prevCamId = mobFocus.camId;
      const prevPlayer = mobFocus.player;
      const prevVideo = (prevPlayer && prevPlayer.video) || mobFocus.videoEl;
      mobFocus.player = null;
      mobFocus.videoEl = null;
      if (
        prevCamId !== null &&
        prevCamId !== cam.id &&
        nextNeighbors.has(prevCamId) &&
        !mobFocus.preloadMap.has(prevCamId) &&
        prevVideo &&
        prevVideo !== placeholderVideo &&
        !prevPlayer.destroyed &&
        !prevPlayer.pausedByUser
      ) {
        prevVideo.style.transform = "";
        prevVideo.classList.remove("mob-focus-active-video");
        prevVideo.classList.add("mob-focus-preload-video");
        if (typeof prevPlayer.setBackgroundPage === "function") prevPlayer.setBackgroundPage(true);
        prevPlayer.onStatus = () => {};
        prevPlayer.onSwitching = null;
        const demotedEntry = { video: prevVideo, player: prevPlayer };
        prevPlayer.onVideoSwap = (newVid) => {
          demotedEntry.video = newVid;
          newVid.classList.add("mob-focus-preload-video");
        };
        mobFocus.preloadMap.set(prevCamId, demotedEntry);
      } else {
        try { prevPlayer.destroy(); } catch {}
        if (prevVideo && prevVideo !== placeholderVideo && prevVideo.parentNode) {
          prevVideo.remove();
        }
      }
    }

    mobFocus.open = true;
    mobFocus.camId = cam.id;
    mobFocus.zoom = 1;
    mobFocus.panX = 0;
    mobFocus.panY = 0;

    // Check 0ms cutover sources: (1) background preloaded video in stage, (2) live adopted video from feed
    const preloaded = mobFocus.preloadMap.get(cam.id);
    const canPromotePreload = Boolean(
      preloaded &&
      preloaded.video &&
      preloaded.player &&
      !preloaded.player.destroyed &&
      !preloaded.player.suspended
    );

    const feedCard = mobState.cards.get(cam.id);
    const feedPlayer = mobState.players.get(cam.id);
    const canAdoptLive = Boolean(
      !canPromotePreload &&
      feedCard &&
      feedCard.video &&
      feedPlayer &&
      !feedPlayer.destroyed &&
      !feedPlayer.ecoMode &&
      !feedPlayer.suspended &&
      !feedPlayer.pausedByUser &&
      feedPlayer.sb &&
      feedCard.video.readyState >= 2
    );

    const canSwitchQ = Boolean(cam.has_sub && canUseHd());
    mobFocus.quality = canPromotePreload
      ? preloaded.player.quality
      : canAdoptLive
      ? feedPlayer.quality
      : (cam.has_sub ? "sub" : "main");
    if (qBtn) {
      qBtn.classList.toggle("hidden", !canSwitchQ);
      qBtn.textContent = mobFocus.quality === "sub" ? "SD" : "HD";
      qBtn.classList.toggle("is-hd", mobFocus.quality === "main");
      qBtn.classList.remove("is-switching");
    }
    if (pauseBtn) {
      pauseBtn.innerHTML = CELL_ICONS.pause;
      pauseBtn.classList.remove("active");
    }
    if (muteBtn) {
      const hasAudio = canPromotePreload && preloaded.player.audioEnabled;
      muteBtn.innerHTML = hasAudio ? CELL_ICONS.sound : CELL_ICONS.muted;
      muteBtn.classList.toggle("active", Boolean(hasAudio));
    }
    updateMobileTourUi();

    $("#mob-focus-title").textContent = cam.name;
    $("#mob-focus-pos").textContent = idx >= 0 && list.length > 1 ? `${idx + 1} / ${list.length}` : "";

    const hasArch = canUseArchive() && cam.can_archive && (cam.archive_support === "full" || cam.archive_support === "partial");
    if (archBtn) archBtn.classList.toggle("hidden", !hasArch);

    if (clockEl) {
      clockEl.classList.add("hidden");
    }

    renderMobileFocusStrip(list, cam.id);

    const swipeHint = $("#mob-focus-swipe-hint");
    if (swipeHint) {
      if (!mobFocus.swipeHintShown && list.length > 1) {
        mobFocus.swipeHintShown = true;
        swipeHint.classList.add("show");
        setTimeout(() => swipeHint.classList.remove("show"), 2600);
      } else {
        swipeHint.classList.remove("show");
      }
    }

    overlay.classList.remove("hidden", "controls-hidden", "is-immersive");
    overlay.setAttribute("aria-hidden", "false");
    const mobNav = $("#mobile-bottom-nav");
    if (mobNav) mobNav.classList.add("mob-nav-hidden");

    const onFocusStatus = (status, text) => {
      const dotSt = status === "suspended" || status === "paused" ? "connecting" : status;
      if (dotEl) dotEl.className = `status-dot ${dotSt}`;
      if (clockEl) {
        const curCam = state.cameraMap.get(cam.id) || cam;
        const showClkNow = Boolean(curCam.show_clock) && status === "online";
        clockEl.classList.toggle("hidden", !showClkNow);
        if (showClkNow) {
          renderLiveOsdClock(clockEl);
          ensureLiveOsdClockTicker();
        }
      }
      if (!statusEl) return;
      if (status === "online") {
        statusEl.classList.add("hidden");
      } else {
        statusEl.textContent = text || window.CctvI18n.t("Подключение...", "Connecting...");
        statusEl.classList.remove("hidden");
      }
    };

    const bindFocusSwitching = (pl) => {
      pl.onSwitching = (active, reverted) => {
        if (qBtn) qBtn.classList.toggle("is-switching", Boolean(active));
        if (reverted && mobFocus.player === pl) {
          mobFocus.quality = pl.quality;
          if (qBtn) {
            qBtn.textContent = mobFocus.quality === "sub" ? "SD" : "HD";
            qBtn.classList.toggle("is-hd", mobFocus.quality === "main");
          }
        }
      };
    };

    // Path 1: 0ms instant promotion from background preload inside #mob-focus-stage!
    if (canPromotePreload) {
      mobFocus.preloadMap.delete(cam.id);
      const pl = preloaded.player;
      const vid = (pl && pl.video) || preloaded.video;
      placeholderVideo.classList.add("hidden");
      vid.classList.remove("mob-focus-preload-video");
      vid.classList.add("mob-focus-active-video");
      mobFocus.videoEl = vid;
      mobFocus.player = pl;
      pl.onStatus = onFocusStatus;
      pl.onVideoSwap = (newVid) => {
        mobFocus.videoEl = newVid;
        newVid.classList.remove("mob-focus-preload-video");
        newVid.classList.add("mob-focus-active-video");
      };
      bindFocusSwitching(pl);
      if (typeof pl.setBackgroundPage === "function") pl.setBackgroundPage(false);
      applyMobFocusTransform();
      if (vid.readyState >= 2 || pl.sb) {
        onFocusStatus("online", "");
        if (clockEl && !clockEl.classList.contains("hidden") && window.CctvOsd) {
          window.CctvOsd.sampleAndAdapt(clockEl, true);
        }
      } else {
        onFocusStatus("connecting", window.CctvI18n.t("Подключение...", "Connecting..."));
      }
      syncMobFocusPreloads(list, cam.id);
      return;
    }

    // Path 2: 0ms instant adopt from already-playing mobile feed card!
    if (canAdoptLive) {
      const liveVid = feedCard.video;
      const origParent = liveVid.parentNode;
      const origNext = liveVid.nextSibling;
      const origOnStatus = feedPlayer.onStatus;
      const origOnVideoSwap = feedPlayer.onVideoSwap;
      const origOnSwitching = feedPlayer.onSwitching;
      placeholderVideo.classList.add("hidden");
      liveVid.classList.add("mob-focus-adopted-video");
      stage.insertBefore(liveVid, stage.firstChild);
      liveVid.play().catch(() => {});
      mobFocus.adopted = {
        camId: cam.id,
        video: liveVid,
        parent: origParent,
        nextSibling: origNext,
        origOnStatus,
        origOnVideoSwap,
        origOnSwitching,
        player: feedPlayer,
      };
      feedPlayer.onStatus = (st, txt) => {
        try { origOnStatus(st, txt); } catch {}
        onFocusStatus(st, txt);
      };
      feedPlayer.onVideoSwap = (newVid, oldVid) => {
        if (typeof origOnVideoSwap === "function") {
          try { origOnVideoSwap(newVid, oldVid); } catch {}
        }
        if (mobFocus.adopted && mobFocus.adopted.camId === cam.id) {
          mobFocus.adopted.video = newVid;
        }
      };
      bindFocusSwitching(feedPlayer);
      mobFocus.player = feedPlayer;
      applyMobFocusTransform();
      onFocusStatus("online", "");
      if (clockEl && !clockEl.classList.contains("hidden") && window.CctvOsd) {
        window.CctvOsd.sampleAndAdapt(clockEl, true);
      }
      syncMobFocusPreloads(list, cam.id);
      return;
    }

    // Path 3: Fresh stream on a dedicated <video> (so swiping away can preserve it in preloadMap for 0ms return!)
    placeholderVideo.classList.add("hidden");
    const activeVid = document.createElement("video");
    activeVid.autoplay = true;
    activeVid.muted = true;
    activeVid.playsInline = true;
    activeVid.className = "mob-focus-active-video";
    stage.insertBefore(activeVid, stage.firstChild);
    mobFocus.videoEl = activeVid;
    applyMobFocusTransform();

    // Pause excess distant feed cards (>4 active), keeping immediate neighbors warm for instant swipe!
    const activeFeedEntries = Array.from(mobState.players.entries()).filter(
      ([cid, p]) => cid !== cam.id && !nextNeighbors.has(cid) && !p.destroyed && !p.suspended && !p.pausedByUser
    );
    if (activeFeedEntries.length > 3) {
      for (const [, p] of activeFeedEntries.slice(3)) {
        p.suspend("focus");
      }
      updateMobileLiveCounter();
    }

    // Seed frozen poster from existing feed card if available so open feels instant with zero black flash!
    if (feedCard && feedCard.video && feedCard.video.videoWidth > 0) {
      try {
        const c = document.createElement("canvas");
        c.width = Math.min(640, feedCard.video.videoWidth);
        c.height = Math.round(c.width * (feedCard.video.videoHeight / feedCard.video.videoWidth));
        c.getContext("2d").drawImage(feedCard.video, 0, 0, c.width, c.height);
        activeVid.poster = c.toDataURL("image/jpeg", 0.72);
      } catch {}
    }

    const player = new window.CCTVPlayer(activeVid, cam.id, mobFocus.quality, onFocusStatus);
    player.onVideoSwap = (newVid) => {
      mobFocus.videoEl = newVid;
      newVid.classList.remove("mob-focus-preload-video");
      newVid.classList.add("mob-focus-active-video");
    };
    bindFocusSwitching(player);
    mobFocus.player = player;
    player.start(0);
    syncMobFocusPreloads(list, cam.id);
  }

  function closeMobileFocusViewer() {
    const overlay = $("#mob-focus-overlay");
    stopMobileTour();
    clearMobFocusPreloads();
    clearTimeout(mobFocus.hideTimer);
    mobFocus.hideTimer = null;
    if (document.fullscreenElement === overlay) {
      document.exitFullscreen().catch(() => {});
    }
    if (mobFocus.adopted) {
      releaseAdoptedMobFocusVideo();
      mobFocus.player = null;
      mobFocus.videoEl = null;
    } else if (mobFocus.player) {
      const prevVid = (mobFocus.player && mobFocus.player.video) || mobFocus.videoEl;
      mobFocus.player.destroy();
      mobFocus.player = null;
      mobFocus.videoEl = null;
      const placeholderVid = $("#mob-focus-video");
      if (prevVid && prevVid !== placeholderVid && prevVid.parentNode) {
        prevVid.remove();
      }
      if (placeholderVid) placeholderVid.classList.remove("hidden");
    }
    mobFocus.open = false;
    mobFocus.camId = null;
    if (overlay) {
      overlay.classList.add("hidden");
      overlay.classList.remove("controls-hidden", "is-immersive");
      overlay.setAttribute("aria-hidden", "true");
    }
    const mobNav = $("#mobile-bottom-nav");
    if (mobNav) mobNav.classList.remove("mob-nav-hidden");
    let resumeStagger = 0;
    for (const p of mobState.players.values()) {
      if (p.suspendReasons && p.suspendReasons.has("focus")) {
        p.resume("focus", resumeStagger++ * 50);
      }
    }
    updateMobileLiveCounter();
  }

  // Seamless desktop <-> mobile switch if viewport crosses 760px (never close active focus viewer on phone rotation!)
  const handleViewportModeChange = () => {
    if (!state.user || state.activeView !== "live") return;
    if (mobFocus.open) return;
    if (isMobileLiveMode()) {
      // Tear down desktop VMS grid players and mount Frigate mobile feed
      for (const slotIdx of Array.from(state.cellMap.keys())) destroySlot(slotIdx);
      for (const pageEl of state.pageContainers.values()) pageEl.remove();
      state.pageContainers.clear();
      state.mountedPages.clear();
      renderMobileLiveFeed();
    } else {
      closeMobileFocusViewer();
      destroyMobileLiveFeed();
      updateGridBar();
      renderSidebar();
      renderGrid();
    }
  };
  if (typeof mobileMediaQuery.addEventListener === "function") {
    mobileMediaQuery.addEventListener("change", handleViewportModeChange);
  } else if (typeof mobileMediaQuery.addListener === "function") {
    mobileMediaQuery.addListener(handleViewportModeChange);
  }

  // ---------- Saved Views (Layout Presets) ----------
  function viewsStorageKey() {
    return `cctv_views_${state.user ? state.user.username : "anon"}`;
  }

  function getSavedViews() {
    return state.savedViews && typeof state.savedViews === "object" ? state.savedViews : {};
  }

  function setSavedViews(views) {
    state.savedViews = views && typeof views === "object" ? views : {};
    try {
      localStorage.setItem(viewsStorageKey(), JSON.stringify(state.savedViews));
    } catch {}
    pushLayoutToServerNow();
  }

  function populateViewsSelect(selectedName = "") {
    const sel = $("#views-select");
    if (!sel) return;
    const views = getSavedViews();
    const names = Object.keys(views);
    sel.innerHTML = `<option value="">${window.CctvI18n.t("— Виды (", "— Views (")}${names.length}) —</option>`;
    for (const name of names) {
      const opt = document.createElement("option");
      opt.value = name;
      opt.textContent = name;
      if (name === selectedName) opt.selected = true;
      sel.appendChild(opt);
    }
    $("#btn-view-del").classList.toggle("hidden", !sel.value);
  }

  $("#views-select").addEventListener("change", (e) => {
    const name = e.target.value;
    $("#btn-view-del").classList.toggle("hidden", !name);
    if (!name) return;
    const views = getSavedViews();
    const v = views[name];
    if (!v) return;
    const validIds = new Set(state.cameras.map((c) => c.id));
    state.gridSize = Number(v.gridSize) || 2;
    state.page = Number(v.page) || 0;
    state.slots = (v.slots || []).map((s) =>
      s && validIds.has(s.cameraId)
        ? {
            cameraId: s.cameraId,
            playing: true,
            quality: !canUseHd() ? "sub" : s.quality || "sub",
          }
        : null
    );
    ensureSlotCapacity();
    saveLayout();
    renderAllLive();
    showToast(`${window.CctvI18n.t("Загружен вид «", "Loaded view “")}${name}${window.CctvI18n.t("»", "”")}`);
  });

  $("#btn-view-save").addEventListener("click", () => {
    const name = prompt(window.CctvI18n.t("Название вида (раскладки):", "View (layout) name:"), "");
    if (!name || !name.trim()) return;
    const clean = name.trim();
    const views = getSavedViews();
    views[clean] = {
      gridSize: state.gridSize,
      page: state.page,
      slots: state.slots.map((s) => (s ? { cameraId: s.cameraId, quality: s.quality } : null)),
    };
    setSavedViews(views);
    populateViewsSelect(clean);
    showToast(`${window.CctvI18n.t("Вид «", "View “")}${clean}${window.CctvI18n.t("» сохранён", "” saved")}`);
  });

  $("#btn-view-del").addEventListener("click", () => {
    const sel = $("#views-select");
    const name = sel.value;
    if (!name) return;
    if (!confirm(`${window.CctvI18n.t("Удалить сохранённый вид «", "Delete saved view “")}${name}${window.CctvI18n.t("»?", "”?")}`)) return;
    const views = getSavedViews();
    delete views[name];
    setSavedViews(views);
    populateViewsSelect("");
    showToast(`${window.CctvI18n.t("Вид «", "View “")}${name}${window.CctvI18n.t("» удалён", "” deleted")}`);
  });

  // ---------- Instant Page Switch & Carousel / Tour Mode ----------
  function switchToPage(targetPage, opts = {}) {
    const navPages = getNavigablePages();
    const requested = Number(targetPage) || 0;
    const resolved = navPages.includes(requested)
      ? requested
      : Math.max(0, Math.min(totalPages() - 1, requested));
    if (resolved === state.page) return;
    if (!opts.keepFullscreen && state.fsSlotIdx !== null) {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      document.querySelectorAll(".cell-video-wrap.is-pseudo-fs").forEach((el) => {
        el.classList.remove("is-pseudo-fs", "fs-controls-visible");
      });
      syncLiveFullscreenState();
    }
    state.page = resolved;
    renderGrid();
    updateGridBar();
    tickLiveOsdClocks();
    // Refresh adaptive OSD contrast for the newly active page without blocking the 0ms frame cutover
    if (window.CctvOsd) {
      const perPage = cellsPerPage();
      const s0 = state.page * perPage;
      for (let i = s0; i < s0 + perPage; i++) {
        const entry = state.cellMap.get(i);
        if (entry && entry.clockEl && !entry.clockEl.classList.contains("hidden")) {
          window.CctvOsd.sampleAndAdapt(entry.clockEl, false);
        }
      }
    }
    if (opts.resetTour && state.tourRunning) {
      restartTourInterval();
    }
  }

  function stepNavigablePage(delta, opts = {}) {
    const navPages = getNavigablePages();
    if (navPages.length <= 1) return;
    const pos = navPages.indexOf(state.page);
    const curPos = pos === -1 ? 0 : pos;
    const nextPos = opts.wrap
      ? (curPos + delta + navPages.length * 10) % navPages.length
      : Math.max(0, Math.min(navPages.length - 1, curPos + delta));
    if (navPages[nextPos] !== state.page) {
      switchToPage(navPages[nextPos], opts);
    }
  }

  function stopTour() {
    clearInterval(state.tourTimer);
    state.tourTimer = null;
    state.tourRunning = false;
    const btn = $("#btn-tour-toggle");
    if (btn) {
      btn.classList.remove("active");
      btn.textContent = window.CctvI18n.t("Тур", "Tour");
    }
  }

  function restartTourInterval() {
    clearInterval(state.tourTimer);
    const sec = Number($("#tour-interval").value) || 20;
    const btn = $("#btn-tour-toggle");
    if (btn) {
      btn.classList.add("active");
      btn.textContent = `${window.CctvI18n.t("Тур (", "Tour (")}${sec}${window.CctvI18n.t("с)", "s)")}`;
    }
    state.tourTimer = setInterval(() => {
      // Never yank the user out of fullscreen or churn pages while browser tab is hidden
      if (document.hidden || state.bgSuspended || state.activeView !== "live") return;
      if (state.fsSlotIdx !== null || document.fullscreenElement) return;
      const tourPages = getNavigablePages();
      if (tourPages.length <= 1) {
        stopTour();
        return;
      }
      stepNavigablePage(1, { wrap: true });
    }, sec * 1000);
  }

  function startTour() {
    stopTour();
    const playingAny = hasAnyPlayingSlots();
    const tourPages = playingAny ? getNavigablePages() : getPlacedPages();
    if (tourPages.length <= 1) {
      showToast(
        playingAny
          ? window.CctvI18n.t("Для тура нужно больше 1 активной страницы (запустите камеры или уменьшите сетку, например 2×2 / 3×3)", "A tour requires more than one active page. Start more cameras or try a smaller grid such as 2×2 / 3×3.")
          : window.CctvI18n.t("Для тура нужно больше 1 страницы с камерами (уменьшите сетку, например 2×2 или 3×3)", "A tour requires more than one page with cameras. Try a smaller grid, such as 2×2 or 3×3.")
      );
      return;
    }

    // If nothing is started yet at all, auto-start placed cameras across tour pages so Tour plays live right away.
    // If specific cameras/recorders are already running, respect the user's selection and tour ONLY those active pages!
    let autoStartedAny = false;
    if (!playingAny) {
      const perPage = cellsPerPage();
      for (const p of tourPages) {
        const start = p * perPage;
        const end = Math.min(state.slots.length, start + perPage);
        for (let i = start; i < end; i++) {
          const s = state.slots[i];
          if (s && state.cameraMap.has(s.cameraId)) {
            s.playing = true;
            autoStartedAny = true;
          }
        }
      }
    }

    normalizeCurrentPage();

    const sec = Number($("#tour-interval").value) || 20;
    state.tourRunning = true;
    restartTourInterval();
    // Immediately pre-warm the next tour page in the background so the first cutover is 0ms too!
    renderGrid();
    updateGridBar();
    if (autoStartedAny) renderSidebar();
    showToast(`${window.CctvI18n.t("Карусель запущена (каждые", "Carousel started (every")} ${sec} ${window.CctvI18n.t("сек.)", "sec)")}`);
  }

  $("#btn-tour-toggle").addEventListener("click", () => {
    if (state.tourRunning) {
      stopTour();
      showToast(window.CctvI18n.t("Карусель остановлена", "Carousel stopped"));
    } else {
      startTour();
    }
  });

  $("#tour-interval").addEventListener("change", () => {
    if (state.tourRunning) startTour();
  });

  async function loadLiveCameras() {
    try {
      const prevPlaying = new Set(
        state.slots.filter((s) => s && s.playing).map((s) => s.cameraId)
      );
      try {
        const raw = sessionStorage.getItem("cctv_resume_playing");
        sessionStorage.removeItem("cctv_resume_playing");
        if (raw) {
          for (const id of JSON.parse(raw)) prevPlaying.add(id);
        }
      } catch {}
      const [cameras, serverLayout] = await Promise.all([
        api("/api/cameras"),
        api("/api/me/layout").catch(() => null),
      ]);
      state.cameras = cameras;
      state.cameraMap = new Map(state.cameras.map((c) => [c.id, c]));
      populateRecorderFilter();
      loadLayout(serverLayout, prevPlaying);
      populateViewsSelect();
      renderAllLive();
    } catch (err) {
      showToast(window.CctvI18n.error(err.message));
    }
  }

  let camRemovedRefreshTimer = null;
  window.addEventListener("cctv:camera-removed", () => {
    if (!state.user || state.activeView !== "live") return;
    clearTimeout(camRemovedRefreshTimer);
    camRemovedRefreshTimer = setTimeout(() => {
      camRemovedRefreshTimer = null;
      if (state.user && state.activeView === "live") loadLiveCameras();
    }, 450);
  });

  window.addEventListener("cctv:before-language-reload", () => {
    try {
      if (state.activeView) sessionStorage.setItem("cctv_return_view", state.activeView);
      const playingIds = state.slots.filter((s) => s && s.playing).map((s) => s.cameraId);
      if (playingIds.length > 0) {
        sessionStorage.setItem("cctv_resume_playing", JSON.stringify(playingIds));
      }
    } catch {}
  });

  function populateRecorderFilter() {
    const sel = $("#filter-recorder");
    const names = [...new Set(state.cameras.map((c) => c.recorder_name))];
    const prev = state.recorderFilter;
    sel.innerHTML = `<option value="all">${window.CctvI18n.t("Все регистраторы (", "All recorders (")}${state.cameras.length})</option>`;
    for (const name of names) {
      const cnt = state.cameras.filter((c) => c.recorder_name === name).length;
      const opt = document.createElement("option");
      opt.value = name;
      opt.textContent = `${name} (${cnt})`;
      sel.appendChild(opt);
    }
    sel.value = names.includes(prev) ? prev : "all";
    state.recorderFilter = sel.value;
  }

  $("#filter-recorder").addEventListener("change", (e) => {
    state.recorderFilter = e.target.value;
    renderSidebar();
  });

  // Grid size buttons (1x1 .. 6x6)
  $$("#grid-selector .btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.gridSize = Number(btn.dataset.size);
      state.page = 0;
      ensureSlotCapacity();
      saveLayout();
      renderAllLive();
    });
  });

  $("#btn-page-prev").addEventListener("click", () => {
    stepNavigablePage(-1, { resetTour: true });
  });

  $("#btn-page-next").addEventListener("click", () => {
    stepNavigablePage(1, { resetTour: true });
  });

  $("#btn-clear-grid").addEventListener("click", () => {
    stopTour();
    destroyAllPlayers();
    state.slots = state.slots.map(() => null);
    state.camStatuses.clear();
    saveLayout();
    renderAllLive();
    showToast(window.CctvI18n.t("Сетка очищена", "Grid cleared"));
  });

  // Bottom sidebar batch buttons
  function startVisibleOrAll(quality) {
    const filtered =
      state.recorderFilter === "all"
        ? state.cameras
        : state.cameras.filter((c) => c.recorder_name === state.recorderFilter);

    const filteredIds = new Set(filtered.map((c) => c.id));

    // Place any filtered camera that is not yet in any slot into the first free slot
    const placedIds = new Set(state.slots.filter((s) => s !== null).map((s) => s.cameraId));
    for (const cam of filtered) {
      if (placedIds.has(cam.id)) continue;
      const freeIdx = state.slots.findIndex((s) => s === null);
      const entry = {
        cameraId: cam.id,
        playing: true,
        quality: quality === "sub" && cam.has_sub ? "sub" : "main",
        manualHd: quality === "main",
      };
      if (freeIdx !== -1) {
        state.slots[freeIdx] = entry;
      } else {
        state.slots.push(entry);
      }
      placedIds.add(cam.id);
    }

    // Start all placed cameras that match the current recorder filter
    for (const s of state.slots) {
      if (!s || !filteredIds.has(s.cameraId)) continue;
      const cam = state.cameraMap.get(s.cameraId);
      if (!cam) continue;
      s.playing = true;
      s.quality = quality === "sub" && cam.has_sub ? "sub" : "main";
      s.manualHd = s.quality === "main";
    }

    ensureSlotCapacity();
    saveLayout();
    renderAllLive();
    showToast(quality === "sub" ? `${window.CctvI18n.t("Запущено (SD):", "Started (SD):")} ${filtered.length} ${window.CctvI18n.t("кам.", "cameras")}` : `${window.CctvI18n.t("Запущено (HD):", "Started (HD):")} ${filtered.length} ${window.CctvI18n.t("кам.", "cameras")}`);
  }

  $("#btn-start-all-sub").addEventListener("click", () => startVisibleOrAll("sub"));
  $("#btn-start-all-main").addEventListener("click", () => startVisibleOrAll("main"));

  $("#btn-toggle-all-quality").addEventListener("click", () => {
    const activeSlots = state.slots.filter((s) => s && s.playing);
    if (activeSlots.length === 0) {
      showToast(window.CctvI18n.t("Нет активных потоков", "No active streams"));
      return;
    }
    const mostlySub = activeSlots.filter((s) => s.quality === "sub").length >= activeSlots.length / 2;
    const targetQ = mostlySub ? "main" : "sub";
    for (const s of activeSlots) {
      const cam = state.cameraMap.get(s.cameraId);
      s.quality = targetQ === "sub" && cam && cam.has_sub ? "sub" : "main";
      s.manualHd = s.quality === "main";
    }
    saveLayout();
    renderAllLive();
    showToast(targetQ === "sub" ? window.CctvI18n.t("Переключено на SD (субпоток)", "Switched to SD (substream)") : window.CctvI18n.t("Переключено на HD (основной поток)", "Switched to HD (main stream)"));
  });

  $("#btn-stop-all").addEventListener("click", () => {
    stopTour();
    for (const s of state.slots) {
      if (s) s.playing = false;
    }
    state.camStatuses.clear();
    renderAllLive();
    showToast(window.CctvI18n.t("Все потоки остановлены", "All streams stopped"));
  });

  function findSlotByCameraId(camId) {
    return state.slots.findIndex((s) => s && s.cameraId === camId);
  }

  function assignCameraToSlot(camId, slotIndex, autoPlay = true) {
    const cam = state.cameraMap.get(camId);
    if (!cam) return;
    // If camera is already in another slot, move it
    const existingIdx = findSlotByCameraId(camId);
    if (existingIdx !== -1 && existingIdx !== slotIndex) {
      state.slots[existingIdx] = null;
    }
    state.slots[slotIndex] = {
      cameraId: camId,
      playing: autoPlay,
      quality: cam.has_sub ? "sub" : "main",
    };
    state.selectedSlot = slotIndex;
    saveLayout();
    renderAllLive();
  }

  function toggleCameraFromSidebar(camId) {
    const idx = findSlotByCameraId(camId);
    if (idx !== -1) {
      const slot = state.slots[idx];
      slot.playing = !slot.playing;
      if (!slot.playing) state.camStatuses.set(camId, "stopped");
      // Jump to page containing this slot if turning on
      if (slot.playing) {
        state.page = Math.floor(idx / cellsPerPage());
        state.selectedSlot = idx;
      }
      renderAllLive();
      if (window.innerWidth <= 760 && slot.playing) closeMobileDrawers();
      return;
    }
    // Not in grid yet -> put into selected slot (if empty) or first empty slot on current page
    const start = state.page * cellsPerPage();
    const end = start + cellsPerPage();
    let target = state.selectedSlot;
    if (target < start || target >= end || state.slots[target] !== null) {
      const emptyOnPage = state.slots.findIndex((s, i) => i >= start && i < end && s === null);
      if (emptyOnPage !== -1) {
        target = emptyOnPage;
      } else {
        target = Math.max(start, Math.min(end - 1, state.selectedSlot));
      }
    }
    assignCameraToSlot(camId, target, true);
    if (window.innerWidth <= 760) closeMobileDrawers();
  }

  function renderAllLive() {
    if (isMobileLiveMode()) {
      renderMobileLiveFeed();
      return;
    }
    normalizeCurrentPage();
    if (state.tourRunning && getNavigablePages().length <= 1) {
      stopTour();
    }
    updateGridBar();
    renderSidebar();
    renderGrid();
  }

  function updateGridBar() {
    $$("#grid-selector .btn").forEach((b) =>
      b.classList.toggle("active", Number(b.dataset.size) === state.gridSize)
    );
    const navPages = getNavigablePages();
    const pos = Math.max(0, navPages.indexOf(state.page));
    $("#page-indicator").textContent = `${window.CctvI18n.t("Стр.", "Page")} ${pos + 1} / ${navPages.length}`;
    $("#btn-page-prev").disabled = pos <= 0;
    $("#btn-page-next").disabled = pos >= navPages.length - 1;

    const playingCount = state.slots.filter((s) => s && s.playing).length;
    const activeTxt = `${window.CctvI18n.t("Активно:", "Active:")} ${playingCount}`;
    $("#active-streams-count").textContent = activeTxt;
    const mobAct = $("#mobile-active-count");
    if (mobAct) mobAct.textContent = activeTxt;
  }

  function startRecorderCameras(recName, quality) {
    const cams = state.cameras.filter((c) => c.recorder_name === recName);
    if (cams.length === 0) return;
    const effectiveQuality = !canUseHd() ? "sub" : quality;

    const placedIds = new Set(state.slots.filter((s) => s !== null).map((s) => s.cameraId));
    const camIds = new Set(cams.map((c) => c.id));

    for (const cam of cams) {
      if (placedIds.has(cam.id)) continue;
      const freeIdx = state.slots.findIndex((s) => s === null);
      const entry = {
        cameraId: cam.id,
        playing: true,
        quality: effectiveQuality === "sub" && cam.has_sub ? "sub" : "main",
        manualHd: effectiveQuality === "main",
      };
      if (freeIdx !== -1) state.slots[freeIdx] = entry;
      else state.slots.push(entry);
      placedIds.add(cam.id);
    }

    for (const s of state.slots) {
      if (!s || !camIds.has(s.cameraId)) continue;
      const cam = state.cameraMap.get(s.cameraId);
      if (!cam) continue;
      s.playing = true;
      s.quality = effectiveQuality === "sub" && cam.has_sub ? "sub" : "main";
      s.manualHd = s.quality === "main";
    }

    ensureSlotCapacity();
    saveLayout();
    renderAllLive();
    showToast(`${recName}${window.CctvI18n.t(": запущено", ": started")} ${cams.length} ${window.CctvI18n.t("кам. (", "cameras (")}${effectiveQuality === "sub" ? "SD" : "HD"})`);
  }

  function stopRecorderCameras(recName) {
    const camIds = new Set(state.cameras.filter((c) => c.recorder_name === recName).map((c) => c.id));
    for (const s of state.slots) {
      if (s && camIds.has(s.cameraId)) {
        s.playing = false;
        state.camStatuses.set(s.cameraId, "stopped");
      }
    }
    renderAllLive();
    showToast(`${recName}${window.CctvI18n.t(": потоки остановлены", ": streams stopped")}`);
  }

  function startSingleCameraQuality(camId, quality) {
    const cam = state.cameraMap.get(camId);
    if (!cam) return;
    const effectiveQ = !canUseHd() && cam.has_sub ? "sub" : quality === "sub" && cam.has_sub ? "sub" : "main";
    let idx = findSlotByCameraId(camId);

    // Fast path: camera is already mounted (active or background-preloaded page) & playing -> switch page + quality in-place!
    if (idx !== -1) {
      const targetPage = Math.floor(idx / cellsPerPage());
      const existingPlayer = state.players.get(idx);
      if (existingPlayer && state.slots[idx].playing) {
        if (state.fsAutoHdSlot === idx) state.fsAutoHdSlot = null;
        state.slots[idx].quality = effectiveQ;
        state.slots[idx].manualHd = effectiveQ === "main";
        saveLayout();
        if (targetPage !== state.page) {
          switchToPage(targetPage, { resetTour: true });
        }
        if (existingPlayer.pausedByUser) {
          existingPlayer.quality = effectiveQ;
          existingPlayer.resumeLive();
        } else {
          existingPlayer.setQuality(effectiveQ);
        }
        const entry = state.cellMap.get(idx);
        if (entry) {
          const lbl = effectiveQ === "sub" ? "SD" : "HD";
          if (entry.hoverQBtn) {
            entry.hoverQBtn.textContent = lbl;
            entry.hoverQBtn.classList.toggle("is-hd", effectiveQ === "main");
          }
          setCellPauseBtnState(entry.pauseBtn, false);
        }
        renderSidebar();
        return;
      }
    }

    if (idx === -1) {
      const start = state.page * cellsPerPage();
      const end = start + cellsPerPage();
      let target = state.selectedSlot;
      if (target < start || target >= end || state.slots[target] !== null) {
        const emptyOnPage = state.slots.findIndex((s, i) => i >= start && i < end && s === null);
        if (emptyOnPage !== -1) target = emptyOnPage;
        else {
          const anyEmpty = state.slots.findIndex((s) => s === null);
          target = anyEmpty !== -1 ? anyEmpty : state.slots.length;
        }
      }
      state.slots[target] = { cameraId: camId, playing: true, quality: effectiveQ, manualHd: effectiveQ === "main" };
      idx = target;
    } else {
      state.slots[idx].playing = true;
      state.slots[idx].quality = effectiveQ;
      state.slots[idx].manualHd = effectiveQ === "main";
    }
    ensureSlotCapacity();
    state.page = Math.floor(idx / cellsPerPage());
    state.selectedSlot = idx;
    saveLayout();
    renderAllLive();
  }

  function stopSingleCamera(camId) {
    const idx = findSlotByCameraId(camId);
    if (idx !== -1) {
      state.slots[idx].playing = false;
      state.camStatuses.set(camId, "stopped");
      renderAllLive();
    }
  }

  function renderSidebar() {
    const listEl = $("#sidebar-cam-list");
    listEl.innerHTML = "";

    const filtered =
      state.recorderFilter === "all"
        ? state.cameras
        : state.cameras.filter((c) => c.recorder_name === state.recorderFilter);

    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="muted small-text" style="padding:12px">${window.CctvI18n.t("Нет доступных камер", "No accessible cameras")}</div>`;
      return;
    }

    const groups = new Map();
    for (const c of filtered) {
      if (!groups.has(c.recorder_name)) groups.set(c.recorder_name, []);
      groups.get(c.recorder_name).push(c);
    }

    const allowHd = canUseHd();
    const renameMode = getRenameMode();
    const canRename = renameMode !== "none";
    const renameTitle = renameMode === "personal" ? window.CctvI18n.t("Переименовать (только для себя)", "Rename (only for me)") : window.CctvI18n.t("Переименовать (для всех)", "Rename (for everyone)");

    for (const [recName, cams] of groups.entries()) {
      const collapsed = state.collapsedRecorders.has(recName);
      const node = document.createElement("div");
      node.className = "sidebar-tree-node";

      const recHasSub = cams.some((c) => c.has_sub);
      const showRecSd = recHasSub;
      const showRecHd = allowHd || !recHasSub;

      const header = document.createElement("div");
      header.className = "sidebar-tree-header";
      header.innerHTML = `
        <span class="tree-arrow">${collapsed ? "&#9656;" : "&#9662;"}</span>
        <span class="tree-rec-name" title="${esc(recName)} (${cams.length})">${esc(recName)}</span>
        <span class="inline-actions">
          ${showRecSd ? `<button class="mini-act-btn btn-rec-sd" title="${window.CctvI18n.t("Запустить все камеры регистратора (SD)", "Start all cameras on this recorder (SD)")}">SD</button>` : ""}
          ${showRecHd ? `<button class="mini-act-btn btn-rec-hd" title="${window.CctvI18n.t("Запустить все камеры регистратора (HD)", "Start all cameras on this recorder (HD)")}">HD</button>` : ""}
          <button class="mini-act-btn stop-btn btn-rec-stop" title="${window.CctvI18n.t("Остановить все камеры регистратора", "Stop all cameras on this recorder")}">&#9632;</button>
        </span>
      `;
      const recSdBtn = header.querySelector(".btn-rec-sd");
      if (recSdBtn) {
        recSdBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          startRecorderCameras(recName, "sub");
        });
      }
      const recHdBtn = header.querySelector(".btn-rec-hd");
      if (recHdBtn) {
        recHdBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          startRecorderCameras(recName, "main");
        });
      }
      header.querySelector(".btn-rec-stop").addEventListener("click", (e) => {
        e.stopPropagation();
        stopRecorderCameras(recName);
      });
      header.addEventListener("click", () => {
        if (state.collapsedRecorders.has(recName)) {
          state.collapsedRecorders.delete(recName);
        } else {
          state.collapsedRecorders.add(recName);
        }
        renderSidebar();
      });
      node.appendChild(header);

      if (!collapsed) {
        const children = document.createElement("div");
        children.className = "sidebar-tree-children";

        for (const cam of cams) {
          const slotIdx = findSlotByCameraId(cam.id);
          const slot = slotIdx !== -1 ? state.slots[slotIdx] : null;
          const isPlaying = Boolean(slot && slot.playing);
          const curQ = slot ? slot.quality : "sub";
          const st = isPlaying ? state.camStatuses.get(cam.id) || "connecting" : "";

          const item = document.createElement("div");
          item.className = `sidebar-cam-item ${isPlaying ? "playing" : ""}`;
          item.draggable = true;
          item.dataset.camId = cam.id;
          item.title = window.CctvI18n.t("Клик — вкл/выкл • Перетащите на любую ячейку сетки", "Click to toggle • Drag to a grid cell");

          const hasArch = canUseArchive() && cam.can_archive && (cam.archive_support === "full" || cam.archive_support === "partial");
          const sdActive = isPlaying && curQ === "sub";
          const hdActive = isPlaying && curQ === "main";
          item.innerHTML = `
            <span class="status-dot ${st}" id="sb-dot-${cam.id}"></span>
            <span class="cam-item-name">${esc(cam.name)}</span>
            <span class="inline-actions">
              ${cam.has_sub ? `<button class="mini-act-btn btn-cam-sd ${sdActive ? "is-active" : ""}" title="${sdActive ? window.CctvI18n.t("Нажмите ещё раз, чтобы остановить поток", "Click again to stop the stream") : window.CctvI18n.t("Субпоток (SD)", "Substream (SD)")}">SD</button>` : ""}
              ${allowHd || !cam.has_sub ? `<button class="mini-act-btn btn-cam-hd ${hdActive ? "is-active" : ""}" title="${hdActive ? window.CctvI18n.t("Нажмите ещё раз, чтобы остановить поток", "Click again to stop the stream") : window.CctvI18n.t("Основной поток (HD)", "Main stream (HD)")}">HD</button>` : ""}
              ${hasArch ? `<button class="mini-act-btn btn-sb-arch" title="${window.CctvI18n.t("Открыть архив камеры", "Open camera archive")}">&#128339;</button>` : ""}
              ${canRename ? `<button class="mini-act-btn btn-sb-rename" title="${renameTitle}">&#9998;</button>` : ""}
            </span>
          `;

          const sbArchBtn = item.querySelector(".btn-sb-arch");
          if (sbArchBtn) {
            sbArchBtn.addEventListener("click", (e) => {
              e.stopPropagation();
              switchMainView("archive", cam.id);
            });
          }

          const sdBtn = item.querySelector(".btn-cam-sd");
          if (sdBtn) {
            sdBtn.addEventListener("click", (e) => {
              e.stopPropagation();
              if (sdActive) {
                stopSingleCamera(cam.id);
              } else {
                startSingleCameraQuality(cam.id, "sub");
              }
            });
          }
          const hdBtn = item.querySelector(".btn-cam-hd");
          if (hdBtn) {
            hdBtn.addEventListener("click", (e) => {
              e.stopPropagation();
              if (hdActive) {
                stopSingleCamera(cam.id);
              } else {
                startSingleCameraQuality(cam.id, "main");
              }
            });
          }

          const renBtn = item.querySelector(".btn-sb-rename");
          if (renBtn) {
            renBtn.addEventListener("click", async (e) => {
              e.stopPropagation();
              const promptLabel =
                renameMode === "personal"
                  ? window.CctvI18n.t("Личное название камеры (оставьте пустым, чтобы вернуть общее):", "Personal camera name (leave blank to restore the shared name):")
                  : window.CctvI18n.t("Общее название камеры (для всех):", "Shared camera name (for everyone):");
              const nextName = prompt(promptLabel, cam.name);
              if (nextName === null) return;
              if (renameMode === "global" && !nextName.trim()) return;
              try {
                const res = await api(`/api/cameras/${cam.id}/rename`, {
                  method: "PATCH",
                  body: JSON.stringify({ name: nextName.trim() }),
                });
                cam.name = res.name;
                showToast(renameMode === "personal" ? window.CctvI18n.t("Личное название сохранено", "Personal name saved") : window.CctvI18n.t("Общее название обновлено", "Shared name updated"));
                renderSidebar();
                $$(".cell-title").forEach((el) => {
                  const cell = el.closest(".grid-cell");
                  const s = cell ? state.slots[Number(cell.dataset.slotIdx)] : null;
                  if (s && s.cameraId === cam.id) {
                    el.textContent = cam.name;
                    el.title = `${cam.recorder_name} — ${cam.name}`;
                    const entry = state.cellMap.get(Number(cell.dataset.slotIdx));
                    if (entry) entry.camName = cam.name;
                  }
                });
              } catch (err) {
                alert(window.CctvI18n.error(err.message));
              }
            });
          }

          item.addEventListener("click", () => toggleCameraFromSidebar(cam.id));
          item.addEventListener("dragstart", (e) => {
            e.dataTransfer.setData("text/plain", JSON.stringify({ type: "camera", cameraId: cam.id }));
          });

          children.appendChild(item);
        }

        node.appendChild(children);
      }

      listEl.appendChild(node);
    }
  }

  function renderGrid() {
    const grid = $("#camera-grid");
    grid.dataset.gridSize = String(state.gridSize);

    normalizeCurrentPage();
    const perPage = cellsPerPage();
    const mountedPages = getMountedPages(); // mountedPages[0] === state.page (active), rest are background-preloaded
    state.mountedPages = new Set(mountedPages);

    const visibleSlots = new Set();
    for (const p of mountedPages) {
      const pStart = p * perPage;
      for (let i = 0; i < perPage; i++) visibleSlots.add(pStart + i);
    }

    // 1. Instant 0ms z-index cutover on already-mounted pages BEFORE touching any background pages!
    for (const [pIdx, pageEl] of state.pageContainers.entries()) {
      const isActive = pIdx === state.page;
      pageEl.classList.toggle("is-active", isActive);
      pageEl.classList.toggle("is-preload", !isActive);
      if (isActive) pageEl.removeAttribute("aria-hidden");
      else pageEl.setAttribute("aria-hidden", "true");
    }
    for (const [slotIdx, player] of state.players.entries()) {
      if (!visibleSlots.has(slotIdx)) continue;
      const isBg = Math.floor(slotIdx / perPage) !== state.page;
      if (typeof player.setBackgroundPage === "function") {
        player.setBackgroundPage(isBg);
      }
    }

    // 2. Tear down only slots that left the active + preloaded window
    for (const slotIdx of Array.from(state.cellMap.keys())) {
      if (!visibleSlots.has(slotIdx)) destroySlot(slotIdx);
    }
    for (const slotIdx of Array.from(state.players.keys())) {
      if (!visibleSlots.has(slotIdx)) destroySlot(slotIdx);
    }

    const bindCellDropAndSelect = (cell, slotIdx) => {
      cell.addEventListener("click", () => {
        state.selectedSlot = slotIdx;
        $$(".grid-cell").forEach((c) => c.classList.toggle("selected", Number(c.dataset.slotIdx) === slotIdx));
      });
      if (canReorder()) {
        cell.addEventListener("dragover", (e) => {
          e.preventDefault();
          cell.classList.add("drag-over");
        });
        cell.addEventListener("dragleave", () => cell.classList.remove("drag-over"));
        cell.addEventListener("drop", (e) => {
          e.preventDefault();
          cell.classList.remove("drag-over");
          try {
            const payload = JSON.parse(e.dataTransfer.getData("text/plain"));
            if (payload.type === "camera") {
              assignCameraToSlot(payload.cameraId, slotIdx, true);
            } else if (payload.type === "slot" && payload.slotIdx !== slotIdx) {
              const fromIdx = payload.slotIdx;
              const tmp = state.slots[slotIdx];
              state.slots[slotIdx] = state.slots[fromIdx];
              state.slots[fromIdx] = tmp;
              state.selectedSlot = slotIdx;
              saveLayout();
              renderAllLive();
            }
          } catch {}
        });
      }
    };

    let activeStaggerIdx = 0;
    let bgStaggerIdx = 0;
    const observer = ensureCellObserver();

    // 3. Reconcile active page first (priority startup), then background preloaded pages
    for (const pageIdx of mountedPages) {
      const isBgPage = pageIdx !== state.page;
      let pageEl = state.pageContainers.get(pageIdx);
      if (!pageEl || pageEl.parentNode !== grid) {
        pageEl = document.createElement("div");
        pageEl.dataset.page = String(pageIdx);
        pageEl.className = `monitor-grid-page ${isBgPage ? "is-preload" : "is-active"}`;
        if (isBgPage) pageEl.setAttribute("aria-hidden", "true");
        grid.appendChild(pageEl);
        state.pageContainers.set(pageIdx, pageEl);
      } else {
        pageEl.classList.toggle("is-active", !isBgPage);
        pageEl.classList.toggle("is-preload", isBgPage);
        if (isBgPage) pageEl.setAttribute("aria-hidden", "true");
        else pageEl.removeAttribute("aria-hidden");
      }
      pageEl.style.gridTemplateColumns = `repeat(${state.gridSize}, minmax(0, 1fr))`;
      pageEl.style.gridTemplateRows = `repeat(${state.gridSize}, minmax(0, 1fr))`;

      const start = pageIdx * perPage;

      for (let i = 0; i < perPage; i++) {
        const slotIdx = start + i;
        const slot = state.slots[slotIdx] || null;
        const cam = slot ? state.cameraMap.get(slot.cameraId) : null;
        const existing = state.cellMap.get(slotIdx);

        // Case 1: Empty slot
        if (!cam) {
          let entry = existing;
          if (!entry || entry.camId !== null) {
            destroySlot(slotIdx);
            const cell = document.createElement("div");
            cell.className = `grid-cell ${state.selectedSlot === slotIdx ? "selected" : ""}`;
            cell.dataset.slotIdx = slotIdx;
            bindCellDropAndSelect(cell, slotIdx);
            cell.innerHTML = `
              <div class="cell-video-wrap">
                <div class="cell-placeholder">
                  <span>${window.CctvI18n.t("Ячейка", "Cell")} ${slotIdx + 1}</span>
                  <span style="font-size:11px;opacity:0.7">${canReorder() ? window.CctvI18n.t("Перетащите камеру слева", "Drag a camera from the left") : window.CctvI18n.t("Пусто", "Empty")}</span>
                </div>
              </div>
            `;
            entry = { cell, camId: null, abort: null };
            state.cellMap.set(slotIdx, entry);
          } else {
            entry.cell.classList.toggle("selected", state.selectedSlot === slotIdx);
          }
          if (pageEl.children[i] !== entry.cell) {
            pageEl.insertBefore(entry.cell, pageEl.children[i] || null);
          }
          continue;
        }

        const isPlaying = Boolean(slot.playing);
        const effectiveQ = getEffectiveDesktopQuality(slotIdx, cam, slot);
        const wantEco = shouldUseEcoForDesktopSlot(slotIdx);
        const qLabel = effectiveQ === "sub" ? "SD" : "HD";

        // Case 2: Same camera is already mounted in this slot -> reconcile ONLY this slot in-place!
        if (
          existing &&
          existing.camId === cam.id &&
          existing.camName === cam.name &&
          existing.hasSub === Boolean(cam.has_sub)
        ) {
          existing.cell.classList.toggle("selected", state.selectedSlot === slotIdx);
          if (existing.clockEl) {
            const isOnlineNow = isPlaying && state.camStatuses.get(cam.id) === "online";
            const wantClock = Boolean(cam.show_clock) && isOnlineNow;
            existing.clockEl.classList.toggle("hidden", !wantClock);
            if (wantClock && !isBgPage) {
              renderLiveOsdClock(existing.clockEl);
              ensureLiveOsdClockTicker();
            }
          }
          if (existing.hoverQBtn) {
            existing.hoverQBtn.textContent = qLabel;
            existing.hoverQBtn.classList.toggle("is-hd", effectiveQ === "main");
          }
          const activePlayer = state.players.get(slotIdx);

          if (isPlaying && !activePlayer) {
            if (existing.dot) existing.dot.className = "status-dot connecting";
            if (existing.overlay) {
              existing.overlay.textContent = window.CctvI18n.t("Подключение...", "Connecting...");
              existing.overlay.classList.remove("hidden");
            }
            setCellPauseBtnState(existing.pauseBtn, false);
            if (existing.muteBtn) {
              existing.muteBtn.innerHTML = CELL_ICONS.muted;
              existing.muteBtn.classList.remove("active-state");
            }
            const newPlayer = new window.CCTVPlayer(existing.video, cam.id, effectiveQ, existing.updateStatus);
            if (typeof existing.bindPlayerHooks === "function") existing.bindPlayerHooks(newPlayer);
            newPlayer.ecoMode = wantEco;
            if (typeof newPlayer.setBackgroundPage === "function") newPlayer.setBackgroundPage(isBgPage);
            state.players.set(slotIdx, newPlayer);
            newPlayer.start(isBgPage ? 260 + bgStaggerIdx++ * 75 : activeStaggerIdx++ * 55);
          } else if (isPlaying && activePlayer) {
            if (typeof activePlayer.setBackgroundPage === "function") {
              activePlayer.setBackgroundPage(isBgPage);
            }
            if (activePlayer.quality !== effectiveQ) {
              activePlayer.setQuality(effectiveQ);
            }
            if (activePlayer.ecoMode !== wantEco) {
              activePlayer.setEcoMode(wantEco, 0);
            }
            setCellPauseBtnState(existing.pauseBtn, Boolean(activePlayer.pausedByUser));
          } else if (!isPlaying && activePlayer) {
            const rec = state.recorders.get(slotIdx);
            if (rec) {
              try { rec.stop(); } catch {}
              state.recorders.delete(slotIdx);
            }
            activePlayer.destroy();
            state.players.delete(slotIdx);
            if (existing.clockEl) existing.clockEl.classList.add("hidden");
            if (existing.dot) existing.dot.className = "status-dot";
            if (existing.overlay) {
              existing.overlay.textContent = window.CctvI18n.t("Поток остановлен", "Stream stopped");
              existing.overlay.classList.remove("hidden", "lite-badge");
            }
            setCellPauseBtnState(existing.pauseBtn, true);
          } else {
            setCellPauseBtnState(existing.pauseBtn, true);
          }

          const movedParent = existing.cell.parentNode !== pageEl;
          if (movedParent || pageEl.children[i] !== existing.cell) {
            pageEl.insertBefore(existing.cell, pageEl.children[i] || null);
            // Reparenting a live <video> (e.g. grid size change 2x2 -> 3x3) can pause playback in Chromium
            if (movedParent && activePlayer && activePlayer.video && activePlayer.video.paused && !activePlayer.pausedByUser && !activePlayer.suspended && !activePlayer.ecoMode) {
              activePlayer.video.play().catch(() => {});
            }
          }
          continue;
        }

        // Case 3: New or different camera assigned to this slot -> rebuild only this cell
        destroySlot(slotIdx);
      const cellAbort = new AbortController();
      const cellSignal = cellAbort.signal;

      const cell = document.createElement("div");
      cell.className = `grid-cell ${state.selectedSlot === slotIdx ? "selected" : ""}`;
      cell.dataset.slotIdx = slotIdx;
      bindCellDropAndSelect(cell, slotIdx);

      if (canReorder()) {
        cell.draggable = true;
        cell.addEventListener("dragstart", (e) => {
          e.dataTransfer.setData("text/plain", JSON.stringify({ type: "slot", slotIdx }));
        });
      }

      const cellHasArch = canUseArchive() && cam.can_archive && (cam.archive_support === "full" || cam.archive_support === "partial");
      const showCamClock = Boolean(cam.show_clock);
      if (showCamClock) ensureLiveOsdClockTicker();
      cell.innerHTML = `
        <div class="cell-video-wrap">
          <video autoplay muted playsinline></video>
          <div class="cell-corner-title">
            <span class="status-dot ${isPlaying ? "connecting" : ""}"></span>
            <span class="cell-title" title="${esc(cam.recorder_name)} — ${esc(cam.name)}">${esc(cam.name)}</span>
          </div>
          <div class="rec-badge hidden">REC 00:00</div>
          <div class="cam-osd-clock hidden"></div>
          <div class="cell-overlay">${isPlaying ? window.CctvI18n.t("Подключение...", "Connecting...") : window.CctvI18n.t("Поток остановлен", "Stream stopped")}</div>
          <div class="cell-hover-bar">
            <button type="button" class="hover-btn btn-h-pause ${isPlaying ? "" : "active-state"}" title="${isPlaying ? window.CctvI18n.t("Пауза (0% трафика)", "Pause (0% bandwidth)") : window.CctvI18n.t("Запустить / Продолжить поток", "Start / Resume stream")}">${isPlaying ? CELL_ICONS.pause : CELL_ICONS.play}</button>
            ${cam.has_sub && canUseHd() ? `<button type="button" class="hover-btn hover-q-btn btn-h-q ${effectiveQ === "main" ? "is-hd" : ""}" title="${window.CctvI18n.t("Переключить SD/HD", "Switch SD/HD")}">${qLabel}</button>` : ""}
            <button type="button" class="hover-btn btn-h-mute" title="${window.CctvI18n.t("Включить / выключить звук", "Toggle audio")}">${CELL_ICONS.muted}</button>
            <button type="button" class="hover-btn btn-h-snap" title="${window.CctvI18n.t("Снимок кадра (JPG)", "Take snapshot (JPG)")}">${CELL_ICONS.snap}</button>
            <button type="button" class="hover-btn btn-h-rec" title="${window.CctvI18n.t("Записать видео на ПК", "Record video to this computer")}">${CELL_ICONS.rec}</button>
            ${cellHasArch ? `<button type="button" class="hover-btn btn-cell-arch" title="${window.CctvI18n.t("Архив камеры", "Camera archive")}">${CELL_ICONS.archive}</button>` : ""}
            <button type="button" class="hover-btn btn-h-zoom hidden" title="${window.CctvI18n.t("Сбросить цифровой зум (1×)", "Reset digital zoom (1×)")}">1×</button>
            ${canFullscreen() ? `<button type="button" class="hover-btn btn-fs" title="${window.CctvI18n.t("Полный экран", "Full screen")}">${CELL_ICONS.expand}</button>` : ""}
            ${canFullscreen() ? `<button type="button" class="hover-btn btn-h-osfs" title="${window.CctvI18n.t("Во весь экран монитора", "Native monitor fullscreen")}">${CELL_ICONS.monitor}</button>` : ""}
            ${canFullscreen() ? `<button type="button" class="hover-btn btn-h-fs" title="${window.CctvI18n.t("Свернуть обратно в сетку (Esc)", "Return to grid (Esc)")}">${CELL_ICONS.close}</button>` : ""}
            ${canReorder() ? `<button type="button" class="hover-btn danger-hover btn-remove" title="${window.CctvI18n.t("Убрать из ячейки", "Remove from cell")}">${CELL_ICONS.close}</button>` : ""}
          </div>
        </div>
      `;

      const videoWrap = cell.querySelector(".cell-video-wrap");
      let video = cell.querySelector("video");
      const overlay = cell.querySelector(".cell-overlay");
      const dot = cell.querySelector(".status-dot");
      const recBadge = cell.querySelector(".rec-badge");
      const clockEl = cell.querySelector(".cam-osd-clock");
      const hoverBar = cell.querySelector(".cell-hover-bar");

      const cellArchBtn = cell.querySelector(".btn-cell-arch");
      if (cellArchBtn) {
        cellArchBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          if (document.fullscreenElement === videoWrap) {
            document.exitFullscreen().catch(() => {});
          }
          if (videoWrap.classList.contains("is-pseudo-fs")) {
            videoWrap.classList.remove("is-pseudo-fs", "fs-controls-visible");
            syncLiveFullscreenState();
          }
          switchMainView("archive", cam.id);
        });
      }

      // --- Digital Zoom (mouse wheel) & Pan (drag when zoomed) ---
      let zoom = 1;
      let panX = 0;
      let panY = 0;
      let panning = false;
      let panStartX = 0;
      let panStartY = 0;
      const zoomBtn = cell.querySelector(".btn-h-zoom");

      const applyTransform = () => {
        if (zoom <= 1.01) {
          zoom = 1;
          panX = 0;
          panY = 0;
          video.style.transform = "";
          videoWrap.classList.remove("zoomed");
          zoomBtn.classList.add("hidden");
          if (canReorder()) cell.draggable = true;
        } else {
          const maxX = (videoWrap.clientWidth * (zoom - 1)) / (2 * zoom);
          const maxY = (videoWrap.clientHeight * (zoom - 1)) / (2 * zoom);
          panX = Math.max(-maxX, Math.min(maxX, panX));
          panY = Math.max(-maxY, Math.min(maxY, panY));
          video.style.transform = `scale(${zoom.toFixed(2)}) translate(${panX.toFixed(1)}px, ${panY.toFixed(1)}px)`;
          videoWrap.classList.add("zoomed");
          zoomBtn.textContent = `${zoom.toFixed(1)}×`;
          zoomBtn.classList.remove("hidden");
          cell.draggable = false; // disable tile drag while panning zoomed image
        }
      };

      const isCellFullscreen = () =>
        document.fullscreenElement === videoWrap ||
        document.fullscreenElement === cell ||
        videoWrap.classList.contains("is-pseudo-fs");

      videoWrap.addEventListener(
        "wheel",
        (e) => {
          if (!isCellFullscreen()) return;
          e.preventDefault();
          const delta = e.deltaY < 0 ? 0.35 : -0.35;
          zoom = Math.max(1, Math.min(6, zoom + delta));
          applyTransform();
        },
        { passive: false }
      );

      videoWrap.addEventListener("fullscreenchange", () => {
        if (!isCellFullscreen() && zoom !== 1) {
          zoom = 1;
          applyTransform();
        }
      });

      videoWrap.addEventListener("mousedown", (e) => {
        if (zoom <= 1 || e.target.closest(".cell-hover-bar")) return;
        panning = true;
        panStartX = e.clientX - panX * zoom;
        panStartY = e.clientY - panY * zoom;
        e.preventDefault();
      });

      window.addEventListener("mousemove", (e) => {
        if (!panning) return;
        panX = (e.clientX - panStartX) / zoom;
        panY = (e.clientY - panStartY) / zoom;
        applyTransform();
      }, { signal: cellSignal });

      window.addEventListener("mouseup", () => {
        panning = false;
      }, { signal: cellSignal });

      zoomBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        zoom = 1;
        applyTransform();
      });

      // --- Unified Play / Pause (0% bandwidth pause; starts stream if stopped; reconnects on error) ---
      const pauseBtn = cell.querySelector(".btn-h-pause");
      pauseBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const curSlot = state.slots[slotIdx];
        if (!curSlot) return;
        const activePlayer = state.players.get(slotIdx);
        if (!curSlot.playing || !activePlayer) {
          curSlot.playing = true;
          setCellPauseBtnState(pauseBtn, false);
          renderAllLive();
          return;
        }
        if (state.camStatuses.get(cam.id) === "error") {
          activePlayer.pausedByUser = false;
          setCellPauseBtnState(pauseBtn, false);
          activePlayer.resume(null, 0);
          activePlayer.start(0);
          return;
        }
        const isPaused = Boolean(activePlayer.pausedByUser || video.paused);
        if (isPaused) {
          if (typeof activePlayer.resumeLive === "function") {
            activePlayer.resumeLive();
          } else {
            video.play().catch(() => {});
          }
          setCellPauseBtnState(pauseBtn, false);
        } else {
          if (typeof activePlayer.pauseLive === "function" && !state.recorders.has(slotIdx)) {
            activePlayer.pauseLive();
          } else {
            video.pause();
          }
          setCellPauseBtnState(pauseBtn, true);
        }
      });

      // --- Screenshot (Canvas -> JPG) ---
      const fileStamp = () => {
        const d = new Date();
        const p = (n) => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}-${p(d.getMinutes())}-${p(d.getSeconds())}`;
      };
      const safeName = (s) => String(s || "cam").replace(/[^a-zA-Z0-9а-яА-ЯёЁ_-]+/g, "_");

      cell.querySelector(".btn-h-snap").addEventListener("click", (e) => {
        e.stopPropagation();
        const curPlayer = state.players.get(slotIdx);
        if (curPlayer && curPlayer.ecoMode && curPlayer.ecoObjectUrl) {
          const a = document.createElement("a");
          a.href = curPlayer.ecoObjectUrl;
          a.download = `${safeName(cam.name)}_${fileStamp()}.jpg`;
          a.click();
          showToast(`${window.CctvI18n.t("Снимок сохранён:", "Snapshot saved:")} ${cam.name}`);
          return;
        }
        if (!video.videoWidth || !video.videoHeight) {
          if (video.poster && video.poster.startsWith("data:image/")) {
            const a = document.createElement("a");
            a.href = video.poster;
            a.download = `${safeName(cam.name)}_${fileStamp()}.jpg`;
            a.click();
            showToast(`${window.CctvI18n.t("Снимок сохранён:", "Snapshot saved:")} ${cam.name}`);
            return;
          }
          showToast(window.CctvI18n.t("Нет активного видео для снимка", "No active video to capture"));
          return;
        }
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        canvas.getContext("2d").drawImage(video, 0, 0, canvas.width, canvas.height);
        canvas.toBlob(
          (blob) => {
            if (!blob) return;
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = `${safeName(cam.name)}_${fileStamp()}.jpg`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 2000);
            showToast(`${window.CctvI18n.t("Снимок сохранён:", "Snapshot saved:")} ${cam.name}`);
          },
          "image/jpeg",
          0.92
        );
      });

      // --- Live Video Recording to PC (MediaRecorder) ---
      const recBtn = cell.querySelector(".btn-h-rec");
      recBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const existingRec = state.recorders.get(slotIdx);
        if (existingRec) {
          existingRec.stop();
          return;
        }
        const capture = video.captureStream || video.mozCaptureStream;
        if (!capture || !video.videoWidth) {
          showToast(window.CctvI18n.t("Запись недоступна: нет активного потока или браузер не поддерживает captureStream", "Recording unavailable: no active stream, or the browser does not support captureStream"));
          return;
        }
        try {
          const stream = capture.call(video);
          const mimeTypes = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm", "video/mp4"];
          const chosenMime = mimeTypes.find((m) => MediaRecorder.isTypeSupported(m)) || "";
          const mr = chosenMime ? new MediaRecorder(stream, { mimeType: chosenMime }) : new MediaRecorder(stream);
          const chunks = [];
          const startedAt = Date.now();

          mr.ondataavailable = (ev) => {
            if (ev.data && ev.data.size > 0) chunks.push(ev.data);
          };
          mr.onstop = () => {
            clearInterval(timer);
            state.recorders.delete(slotIdx);
            recBadge.classList.add("hidden");
            recBtn.classList.remove("active-rec");
            recBtn.innerHTML = CELL_ICONS.rec;
            hoverBar.classList.remove("always-show");
            if (chunks.length > 0) {
              const ext = chosenMime.includes("mp4") ? "mp4" : "webm";
              const blob = new Blob(chunks, { type: chosenMime || "video/webm" });
              const url = URL.createObjectURL(blob);
              const a = document.createElement("a");
              a.href = url;
              a.download = `${safeName(cam.name)}_${fileStamp()}.${ext}`;
              a.click();
              setTimeout(() => URL.revokeObjectURL(url), 3000);
              showToast(`${window.CctvI18n.t("Видео сохранено:", "Video saved:")} ${cam.name}`);
            }
          };

          const timer = setInterval(() => {
            const sec = Math.floor((Date.now() - startedAt) / 1000);
            const mm = String(Math.floor(sec / 60)).padStart(2, "0");
            const ss = String(sec % 60).padStart(2, "0");
            recBadge.textContent = `REC ${mm}:${ss}`;
          }, 500);

          mr.start(1000);
          recBadge.textContent = "REC 00:00";
          recBadge.classList.remove("hidden");
          recBtn.classList.add("active-rec");
          recBtn.innerHTML = CELL_ICONS.recStop;
          hoverBar.classList.add("always-show");

          state.recorders.set(slotIdx, {
            mr,
            timer,
            stop: () => {
              if (mr.state !== "inactive") mr.stop();
            },
          });
          showToast(`${window.CctvI18n.t("Запись началась:", "Recording started:")} ${cam.name}`);
        } catch (err) {
          showToast(window.CctvI18n.t("Не удалось начать запись: ", "Could not start recording: ") + window.CctvI18n.error(err.message));
        }
      });

      // --- Audio Mute / Unmute (Video-only while muted to save bandwidth & go2rtc audio CPU) ---
      const muteBtn = cell.querySelector(".btn-h-mute");
      muteBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        const activePlayer = state.players.get(slotIdx);
        if (activePlayer && activePlayer.ecoMode) {
          showToast(window.CctvI18n.t("Звук доступен в живом видео (откройте на весь экран или режим «Живой»)", "Audio requires live video (open fullscreen or Live mode)"));
          return;
        }
        const wantAudio = activePlayer ? !activePlayer.audioEnabled : video.muted;
        if (activePlayer && typeof activePlayer.setAudioEnabled === "function") {
          activePlayer.setAudioEnabled(wantAudio);
        } else {
          video.muted = !wantAudio;
        }
        muteBtn.innerHTML = wantAudio ? CELL_ICONS.sound : CELL_ICONS.muted;
        muteBtn.classList.toggle("active-state", wantAudio);
      });

      const updateStatus = (status, text) => {
        const dotStatus = status === "suspended" || status === "paused" ? "connecting" : status;
        dot.className = `status-dot ${dotStatus}`;
        state.camStatuses.set(cam.id, dotStatus);
        const sbDot = $(`#sb-dot-${cam.id}`);
        if (sbDot) sbDot.className = `status-dot ${dotStatus}`;

        if (clockEl) {
          const latestCam = state.cameraMap.get(cam.id) || cam;
          const showClkNow = Boolean(latestCam.show_clock) && status === "online";
          clockEl.classList.toggle("hidden", !showClkNow);
          if (showClkNow) {
            renderLiveOsdClock(clockEl);
            ensureLiveOsdClockTicker();
          }
        }

        const hasPoster = Boolean(video.poster);
        if (status === "online") {
          overlay.classList.add("hidden");
          overlay.classList.remove("lite-badge");
        } else if ((status === "paused" || status === "suspended" || status === "connecting") && hasPoster) {
          overlay.textContent = text || window.CctvI18n.t("Подключение...", "Connecting...");
          overlay.classList.add("lite-badge");
          overlay.classList.remove("hidden");
        } else {
          overlay.textContent = text || window.CctvI18n.t("Подключение...", "Connecting...");
          overlay.classList.remove("lite-badge", "hidden");
        }
      };

      const hoverQBtn = cell.querySelector(".btn-h-q");
      const hoverFsBtn = cell.querySelector(".btn-h-fs");
      const hoverOsFsBtn = cell.querySelector(".btn-h-osfs");

      const bindPlayerHooks = (pl) => {
        pl.onVideoSwap = (newVid) => {
          video = newVid;
          const entry = state.cellMap.get(slotIdx);
          if (entry) entry.video = newVid;
        };
        pl.onSwitching = (active, reverted) => {
          if (hoverQBtn) hoverQBtn.classList.toggle("is-switching", Boolean(active));
          if (reverted && hoverQBtn) {
            const lbl = pl.quality === "sub" ? "SD" : "HD";
            hoverQBtn.textContent = lbl;
            hoverQBtn.classList.toggle("is-hd", pl.quality === "main");
          }
        };
      };

      state.cellMap.set(slotIdx, {
        cell,
        videoWrap,
        camId: cam.id,
        camName: cam.name,
        hasSub: Boolean(cam.has_sub),
        video,
        dot,
        overlay,
        clockEl,
        hoverQBtn,
        pauseBtn,
        muteBtn,
        updateStatus,
        bindPlayerHooks,
        abort: cellAbort,
      });

      if (observer) observer.observe(cell);

      if (isPlaying) {
        const player = new window.CCTVPlayer(video, cam.id, effectiveQ, updateStatus);
        bindPlayerHooks(player);
        player.ecoMode = wantEco;
        if (typeof player.setBackgroundPage === "function") player.setBackgroundPage(isBgPage);
        state.players.set(slotIdx, player);
        player.start(isBgPage ? 260 + bgStaggerIdx++ * 75 : activeStaggerIdx++ * 55);
      }

      const handleQualityToggle = (e) => {
        e.stopPropagation();
        const curSlot = state.slots[slotIdx];
        if (!curSlot) return;
        const curPlayer = state.players.get(slotIdx);
        const currentEffQ = curPlayer ? curPlayer.quality : getEffectiveDesktopQuality(slotIdx, cam, curSlot);
        const nextQ = currentEffQ === "sub" ? "main" : "sub";
        if (state.fsSlotIdx === slotIdx) {
          curSlot.fsQualityOverride = nextQ;
        } else {
          curSlot.quality = nextQ;
          curSlot.manualHd = nextQ === "main";
          saveLayout();
        }
        const lbl = nextQ === "sub" ? "SD" : "HD";
        if (hoverQBtn) {
          hoverQBtn.textContent = lbl;
          hoverQBtn.classList.toggle("is-hd", nextQ === "main");
        }
        if (curPlayer) curPlayer.setQuality(nextQ, true);
        renderSidebar();
      };

      if (hoverQBtn) hoverQBtn.addEventListener("click", handleQualityToggle);

      let fsTapTimer = null;

      const showFsControlsBriefly = () => {
        videoWrap.classList.add("fs-controls-visible");
        if (fsTapTimer) clearTimeout(fsTapTimer);
        fsTapTimer = setTimeout(() => {
          videoWrap.classList.remove("fs-controls-visible");
        }, 4200);
      };

      // Instant 0ms VMS viewport fullscreen (1 frame CSS expand, zero OS black blink, zero reconnect/seek!)
      const toggleFullscreen = () => {
        if (document.fullscreenElement === videoWrap) {
          document.exitFullscreen().catch(() => {});
          videoWrap.classList.remove("is-pseudo-fs", "fs-controls-visible");
          syncLiveFullscreenState();
        } else if (videoWrap.classList.contains("is-pseudo-fs")) {
          videoWrap.classList.remove("is-pseudo-fs", "fs-controls-visible");
          if (zoom !== 1) {
            zoom = 1;
            applyTransform();
          }
          syncLiveFullscreenState();
        } else {
          // Collapse any other expanded tile first
          document.querySelectorAll(".cell-video-wrap.is-pseudo-fs").forEach((el) => {
            el.classList.remove("is-pseudo-fs", "fs-controls-visible");
          });
          videoWrap.classList.add("is-pseudo-fs");
          showFsControlsBriefly();
          syncLiveFullscreenState();
        }
      };

      const toggleNativeOsFullscreen = () => {
        if (document.fullscreenElement === videoWrap) {
          document.exitFullscreen().catch(() => {});
        } else if (videoWrap.requestFullscreen) {
          videoWrap.requestFullscreen().then(() => {
            showFsControlsBriefly();
          }).catch(() => {});
        }
      };

      videoWrap.addEventListener("click", (e) => {
        if (!isCellFullscreen()) return;
        if (e.target.closest(".cell-hover-bar")) return;
        if (videoWrap.classList.contains("fs-controls-visible")) {
          videoWrap.classList.remove("fs-controls-visible");
          if (fsTapTimer) clearTimeout(fsTapTimer);
        } else {
          showFsControlsBriefly();
        }
      });

      if (hoverOsFsBtn) {
        hoverOsFsBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          toggleNativeOsFullscreen();
        });
      }

      if (hoverFsBtn) {
        hoverFsBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          toggleFullscreen();
        });
      }

      const fsBtn = cell.querySelector(".btn-fs");
      if (fsBtn) {
        fsBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          toggleFullscreen();
        });
      }
      if (canFullscreen()) {
        videoWrap.addEventListener("dblclick", (e) => {
          if (e.target.closest(".cell-hover-bar")) return;
          toggleFullscreen();
        });
      }

      const remBtn = cell.querySelector(".btn-remove");
      if (remBtn) {
        remBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          state.camStatuses.delete(cam.id);
          state.slots[slotIdx] = null;
          saveLayout();
          renderAllLive();
        });
      }

        if (pageEl.children[i] !== cell) {
          pageEl.insertBefore(cell, pageEl.children[i] || null);
        }
      }
    }

    // 4. Trim any excess cells after all page moves complete, and drop stale page containers
    for (const [pIdx, pageEl] of Array.from(state.pageContainers.entries())) {
      if (!state.mountedPages.has(pIdx)) {
        pageEl.remove();
        state.pageContainers.delete(pIdx);
      } else {
        while (pageEl.children.length > perPage) {
          pageEl.lastElementChild.remove();
        }
      }
    }

    // Keep pseudo-fullscreen stacking context synced if active
    const pfsEl = document.querySelector(".cell-video-wrap.is-pseudo-fs");
    if (pfsEl) {
      const fsPageEl = pfsEl.closest(".monitor-grid-page");
      grid.classList.add("has-pseudo-fs");
      for (const pageEl of state.pageContainers.values()) {
        pageEl.classList.toggle("has-pseudo-fs", pageEl === fsPageEl);
      }
    } else {
      grid.classList.remove("has-pseudo-fs");
      for (const pageEl of state.pageContainers.values()) {
        pageEl.classList.remove("has-pseudo-fs");
      }
    }
  }

  // ---------- Admin Panel ----------
  $$(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.adminTab;
      $$(".tab-btn").forEach((b) => b.classList.toggle("active", b.dataset.adminTab === tab));
      $$(".admin-panel").forEach((p) => p.classList.toggle("hidden", p.id !== `admin-tab-${tab}`));
      if (tab === "security") loadSecurityView("admin");
    });
  });

  $("#btn-force-sync").addEventListener("click", async () => {
    try {
      await api("/api/admin/sync", { method: "POST" });
      showToast(window.CctvI18n.t("Потоки синхронизированы с go2rtc", "Streams synced with go2rtc"));
    } catch (err) {
      showToast(window.CctvI18n.error(err.message));
    }
  });

  function fmtFileSizeShort(bytes) {
    const n = Number(bytes) || 0;
    if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(2)} ${window.CctvI18n.t("МБ", "MB")}`;
    if (n >= 1024) return `${(n / 1024).toFixed(1)} ${window.CctvI18n.t("КБ", "KB")}`;
    return `${n} ${window.CctvI18n.t("Б", "B")}`;
  }

  function postJsonWithUploadProgress(url, payloadObj, onUploadPct) {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("POST", url, true);
      xhr.withCredentials = true;
      xhr.setRequestHeader("Content-Type", "application/json");
      xhr.upload.onprogress = (ev) => {
        if (ev.lengthComputable && ev.total > 0 && typeof onUploadPct === "function") {
          onUploadPct(Math.min(100, Math.round((ev.loaded / ev.total) * 100)));
        }
      };
      xhr.onload = () => {
        let data = null;
        try { data = JSON.parse(xhr.responseText); } catch {}
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve(data || {});
        } else {
          if (xhr.status === 401 && url.startsWith("/api/admin/")) {
            showLogin();
          }
          reject(new Error((data && data.detail) || `${window.CctvI18n.t("Ошибка HTTP", "HTTP error")} ${xhr.status}`));
        }
      };
      xhr.onerror = () => reject(new Error(window.CctvI18n.t("Ошибка сети при отправке бэкапа", "Network error while uploading backup")));
      xhr.ontimeout = () => reject(new Error(window.CctvI18n.t("Превышено время ожидания ответа сервера", "Server request timed out")));
      xhr.send(JSON.stringify(payloadObj));
    });
  }

  async function openBackupImportModal(file, mode = "admin") {
    let parsed = null;
    try {
      const text = await file.text();
      parsed = JSON.parse(text);
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.users)) {
        throw new Error(window.CctvI18n.t("Некорректный формат файла бэкапа", "Invalid backup file format"));
      }
    } catch (err) {
      const msg = window.CctvI18n.t("Не удалось прочитать файл бэкапа: ", "Could not read backup file: ") + window.CctvI18n.error(err.message);
      if (mode === "setup") {
        const errEl = $("#setup-error");
        if (errEl) {
          errEl.textContent = msg;
          errEl.classList.remove("hidden");
        }
      } else {
        alert(msg);
      }
      return;
    }

    const isProtected = Boolean(parsed.encrypted_with_passphrase);
    const recCnt = Array.isArray(parsed.recorders) ? parsed.recorders.length : 0;
    const camCnt = Array.isArray(parsed.cameras) ? parsed.cameras.length : 0;
    const roleCnt = Array.isArray(parsed.roles) ? parsed.roles.length : 0;
    const userCnt = Array.isArray(parsed.users) ? parsed.users.length : 0;
    const expAt = parsed.exported_at ? fmtLocalDateTime(parsed.exported_at, true) : "";
    const endpoint = mode === "setup" ? "/api/auth/setup-import" : "/api/admin/import";

    let stageTimer = null;
    const stopTimer = () => {
      if (stageTimer) {
        clearInterval(stageTimer);
        stageTimer = null;
      }
    };

    openModal(
      window.CctvI18n.t("Восстановление настроек из бэкапа", "Restore settings from backup"),
      `
      <div id="backup-import-form-wrap">
        <div class="backup-summary-box">
          <div class="backup-summary-top">
            <span class="backup-summary-name" title="${esc(file.name)}">${esc(file.name)}</span>
            <span class="badge ${isProtected ? "green" : "gray"}">${isProtected ? window.CctvI18n.t("🔒 Защищён паролем", "🔒 Password-protected") : window.CctvI18n.t("📄 Без пароля", "📄 No password")}</span>
          </div>
          <div class="backup-summary-meta">
            <span>${fmtFileSizeShort(file.size)}</span>
            ${expAt ? `<span>· ${esc(expAt)}</span>` : ""}
          </div>
          <div class="backup-summary-pills">
            <span class="badge blue">${window.CctvI18n.t("Регистраторы:", "Recorders:")} ${recCnt}</span>
            <span class="badge blue">${window.CctvI18n.t("Камеры:", "Cameras:")} ${camCnt}</span>
            <span class="badge gray">${window.CctvI18n.t("Роли:", "Roles:")} ${roleCnt}</span>
            <span class="badge gray">${window.CctvI18n.t("Пользователи:", "Users:")} ${userCnt}</span>
          </div>
        </div>

        ${mode === "admin" ? `<div class="export-notice" style="margin:12px 0">${window.CctvI18n.t("Внимание: текущие регистраторы, камеры, роли и пользователи будут заменены данными из файла бэкапа.", "Warning: current recorders, cameras, roles and users will be replaced with data from this backup.")}</div>` : ""}

        <form id="backup-import-form" style="margin-top:12px">
          ${
            isProtected
              ? `<label>${window.CctvI18n.t("Пароль от файла бэкапа", "Backup password")}
                   ${renderPasswordWrap("backup_password", `id="import-pass-input" autocomplete="current-password" required placeholder="${window.CctvI18n.t("Введите пароль бэкапа", "Enter backup password")}"`)}
                 </label>`
              : ""
          }
          <div id="import-form-error" class="error-msg hidden"></div>
          <div class="modal-actions">
            <button type="button" class="btn" id="cancel-import-modal">${window.CctvI18n.t("Отмена", "Cancel")}</button>
            <button type="submit" class="btn primary" id="btn-run-backup-import">${window.CctvI18n.t("Восстановить настройки", "Restore settings")}</button>
          </div>
        </form>
      </div>

      <div id="backup-import-progress-wrap" class="hidden">
        <div class="export-progress-box">
          <div class="export-progress-head">
            <span id="imp-stage-title">${window.CctvI18n.t("Подготовка файла...", "Preparing file...")}</span>
            <span id="imp-pct-badge" class="badge blue">10%</span>
          </div>
          <div class="export-progress-track">
            <div class="export-progress-fill animated" id="imp-progress-bar" style="width:10%"></div>
          </div>
          <div class="export-progress-meta">
            <span id="imp-stage-sub">${window.CctvI18n.t("Не закрывайте окно до завершения восстановления", "Please keep this window open until restore completes")}</span>
            <span id="imp-elapsed">0 ${window.CctvI18n.t("с", "s")}</span>
          </div>
        </div>
        <div class="modal-actions hidden" id="imp-done-actions">
          <button type="button" class="btn primary" id="imp-btn-finish">${window.CctvI18n.t("Готово", "Done")}</button>
        </div>
      </div>
      `,
      (body) => {
        body.querySelector("#cancel-import-modal").onclick = () => closeModal(true);
        wirePasswordEyes(body);
        const passInput = body.querySelector("#import-pass-input");
        if (passInput) passInput.focus();

        const formWrap = body.querySelector("#backup-import-form-wrap");
        const progWrap = body.querySelector("#backup-import-progress-wrap");
        const errEl = body.querySelector("#import-form-error");
        const stageTitle = body.querySelector("#imp-stage-title");
        const stageSub = body.querySelector("#imp-stage-sub");
        const pctBadge = body.querySelector("#imp-pct-badge");
        const progBar = body.querySelector("#imp-progress-bar");
        const elapsedEl = body.querySelector("#imp-elapsed");
        const doneActions = body.querySelector("#imp-done-actions");

        const setProgress = (pct, title, sub) => {
          const p = Math.max(0, Math.min(100, Math.round(pct)));
          progBar.style.width = `${p}%`;
          pctBadge.textContent = `${p}%`;
          if (title) stageTitle.textContent = title;
          if (sub) stageSub.textContent = sub;
        };

        body.querySelector("#backup-import-form").onsubmit = async (e) => {
          e.preventDefault();
          errEl.classList.add("hidden");
          const payload = { ...parsed };
          if (isProtected) {
            const pwd = passInput ? passInput.value : "";
            if (!pwd) {
              errEl.textContent = window.CctvI18n.t("Введите пароль от файла бэкапа", "Enter the backup password");
              errEl.classList.remove("hidden");
              return;
            }
            payload.backup_password = pwd;
          }

          formWrap.classList.add("hidden");
          progWrap.classList.remove("hidden");
          doneActions.classList.add("hidden");
          progBar.classList.add("animated");
          pctBadge.className = "badge blue";
          setModalLocked(true);

          let curPct = 12;
          const startedAt = Date.now();
          setProgress(
            curPct,
            window.CctvI18n.t("Отправка файла на сервер...", "Uploading backup to server..."),
            window.CctvI18n.t("Передача зашифрованных настроек...", "Transferring settings...")
          );

          let uploadDone = false;
          stopTimer();
          stageTimer = setInterval(() => {
            const sec = Math.floor((Date.now() - startedAt) / 1000);
            elapsedEl.textContent = `${sec} ${window.CctvI18n.t("с", "s")}`;
            if (uploadDone && curPct < 94) {
              curPct = Math.min(94, curPct + (curPct < 75 ? 4 : 1.5));
              if (curPct < 76) {
                setProgress(
                  curPct,
                  isProtected
                    ? window.CctvI18n.t("Расшифровка и запись базы данных...", "Decrypting and restoring database...")
                    : window.CctvI18n.t("Запись настроек в базу данных...", "Restoring settings into database..."),
                  window.CctvI18n.t("Проверка и импорт регистраторов, камер, ролей и пользователей...", "Validating and importing recorders, cameras, roles and users...")
                );
              } else {
                setProgress(
                  curPct,
                  window.CctvI18n.t("Синхронизация камер с go2rtc...", "Synchronizing cameras with go2rtc..."),
                  window.CctvI18n.t("Применение потоков камер...", "Applying camera streams...")
                );
              }
            }
          }, 450);

          try {
            const res = await postJsonWithUploadProgress(endpoint, payload, (upPct) => {
              const mapped = 12 + Math.round(upPct * 0.43); // 12% -> 55%
              if (mapped > curPct) {
                curPct = mapped;
                setProgress(
                  curPct,
                  upPct < 100
                    ? window.CctvI18n.t("Отправка файла на сервер...", "Uploading backup to server...")
                    : (isProtected
                        ? window.CctvI18n.t("Расшифровка и запись базы данных...", "Decrypting and restoring database...")
                        : window.CctvI18n.t("Запись настроек в базу данных...", "Restoring settings into database...")),
                  null
                );
              }
              if (upPct >= 100) uploadDone = true;
            });

            uploadDone = true;
            stopTimer();
            progBar.classList.remove("animated");
            pctBadge.className = "badge green";
            const summaryTxt = `${window.CctvI18n.t("Регистраторов:", "Recorders:")} ${res.recorders}, ${window.CctvI18n.t("камер:", "cameras:")} ${res.cameras}, ${window.CctvI18n.t("ролей:", "roles:")} ${res.roles ?? roleCnt}, ${window.CctvI18n.t("пользователей:", "users:")} ${res.users}`;
            setProgress(
              100,
              window.CctvI18n.t("Бэкап успешно восстановлен!", "Backup restored successfully!"),
              summaryTxt
            );
            pctBadge.textContent = window.CctvI18n.t("Готово", "Done");
            setModalLocked(false);

            if (mode === "admin") {
              try {
                await Promise.all([loadAdminData(), loadCameras()]);
              } catch {}
            }

            const finishAction = () => {
              closeModal(true);
              if (mode === "setup") {
                showLogin();
                showToast(window.CctvI18n.t("Бэкап восстановлен. Войдите под своей учётной записью.", "Backup restored. Sign in with your account."));
              } else {
                showToast(`${window.CctvI18n.t("Настройки восстановлены:", "Settings restored:")} ${summaryTxt}`);
              }
            };

            doneActions.classList.remove("hidden");
            const finBtn = body.querySelector("#imp-btn-finish");
            finBtn.textContent = mode === "setup"
              ? window.CctvI18n.t("Перейти ко входу", "Go to sign in")
              : window.CctvI18n.t("Готово", "Done");
            finBtn.onclick = finishAction;
          } catch (err) {
            stopTimer();
            setModalLocked(false);
            progWrap.classList.add("hidden");
            formWrap.classList.remove("hidden");
            errEl.textContent = window.CctvI18n.t("Ошибка восстановления: ", "Restore failed: ") + window.CctvI18n.error(err.message);
            errEl.classList.remove("hidden");
            if (passInput) {
              passInput.select();
              passInput.focus();
            }
          }
        };
      },
      { onClose: stopTimer }
    );
  }

  $("#btn-export-settings").addEventListener("click", () => {
    openModal(
      window.CctvI18n.t("Выгрузить настройки (бэкап)", "Export settings (backup)"),
      `
      <form id="export-form">
        <div class="backup-mode-grid">
          <label class="backup-mode-card selected" id="exp-card-protected">
            <input type="radio" name="export_mode" value="protected" checked />
            <div>
              <div class="backup-mode-title">${window.CctvI18n.t("🔒 С паролем (рекомендуется)", "🔒 Password-protected (recommended)")}</div>
              <div class="backup-mode-sub">${window.CctvI18n.t("Шифрование PBKDF2 + Fernet, ключ в файл не сохраняется", "PBKDF2 + Fernet encryption, key is not saved inside the file")}</div>
            </div>
          </label>
          <label class="backup-mode-card" id="exp-card-plain">
            <input type="radio" name="export_mode" value="plain" />
            <div>
              <div class="backup-mode-title">${window.CctvI18n.t("📄 Без пароля (быстрый бэкап)", "📄 Without password (quick backup)")}</div>
              <div class="backup-mode-sub">${window.CctvI18n.t("Восстанавливается одним кликом без ввода пароля", "Restores in one click without entering a password")}</div>
            </div>
          </label>
        </div>

        <div id="export-pass-fields">
          <label>${window.CctvI18n.t("Пароль для шифрования бэкапа (мин. 6 символов)", "Backup encryption password (min. 6 characters)")}
            ${renderPasswordWrap("backup_pass", `id="export-pass-input" minlength="6" maxlength="128" autocomplete="new-password" required placeholder="${window.CctvI18n.t("Минимум 6 символов", "At least 6 characters")}"`)}
          </label>
          <label>${window.CctvI18n.t("Повторите пароль", "Repeat password")}
            ${renderPasswordWrap("backup_pass2", `id="export-pass-input2" minlength="6" maxlength="128" autocomplete="new-password" required`)}
          </label>
        </div>

        <div id="export-plain-notice" class="export-notice hidden" style="margin:10px 0">
          ${window.CctvI18n.t("Файл без пароля содержит ключ восстановления внутри — храните его в защищённом месте и не передавайте посторонним.", "A passwordless backup embeds its restore key inside the file — store it securely and do not share it.")}
        </div>

        <div id="export-progress-box" class="export-progress-box hidden" style="margin:10px 0">
          <div class="export-progress-head">
            <span id="exp-bk-title">${window.CctvI18n.t("Формирование файла бэкапа...", "Building backup file...")}</span>
            <span class="badge blue">...</span>
          </div>
          <div class="export-progress-track">
            <div class="export-progress-fill animated" style="width:75%"></div>
          </div>
        </div>

        <div id="export-pass-error" class="error-msg hidden"></div>
        <div class="modal-actions">
          <button type="button" class="btn" id="cancel-modal">${window.CctvI18n.t("Отмена", "Cancel")}</button>
          <button type="submit" class="btn primary" id="export-submit-btn">${window.CctvI18n.t("Скачать с паролем", "Download with password")}</button>
        </div>
      </form>
      `,
      (body) => {
        body.querySelector("#cancel-modal").onclick = () => closeModal(false);
        wirePasswordEyes(body);
        const passFields = body.querySelector("#export-pass-fields");
        const plainNotice = body.querySelector("#export-plain-notice");
        const passInput = body.querySelector("#export-pass-input");
        const passInput2 = body.querySelector("#export-pass-input2");
        const errEl = body.querySelector("#export-pass-error");
        const submitBtn = body.querySelector("#export-submit-btn");
        const progBox = body.querySelector("#export-progress-box");
        const cardProt = body.querySelector("#exp-card-protected");
        const cardPlain = body.querySelector("#exp-card-plain");

        let exportMode = "protected";
        const syncMode = () => {
          const isProt = exportMode === "protected";
          cardProt.classList.toggle("selected", isProt);
          cardPlain.classList.toggle("selected", !isProt);
          passFields.classList.toggle("hidden", !isProt);
          plainNotice.classList.toggle("hidden", isProt);
          passInput.required = isProt;
          passInput2.required = isProt;
          errEl.classList.add("hidden");
          submitBtn.textContent = isProt
            ? window.CctvI18n.t("Скачать с паролем", "Download with password")
            : window.CctvI18n.t("Скачать без пароля", "Download without password");
          if (isProt) passInput.focus();
        };

        body.querySelectorAll('input[name="export_mode"]').forEach((rb) => {
          rb.onchange = () => {
            if (rb.checked) {
              exportMode = rb.value;
              syncMode();
            }
          };
        });
        syncMode();

        body.querySelector("#export-form").onsubmit = async (e) => {
          e.preventDefault();
          errEl.classList.add("hidden");
          const isProt = exportMode === "protected";
          let pwd = "";
          if (isProt) {
            pwd = passInput.value;
            if (pwd.length < 6) {
              errEl.textContent = window.CctvI18n.t("Пароль должен содержать минимум 6 символов", "Password must be at least 6 characters");
              errEl.classList.remove("hidden");
              return;
            }
            if (pwd !== passInput2.value) {
              errEl.textContent = window.CctvI18n.t("Пароли не совпадают", "Passwords do not match");
              errEl.classList.remove("hidden");
              return;
            }
          }
          submitBtn.disabled = true;
          progBox.classList.remove("hidden");
          setModalLocked(true);
          try {
            const res = await fetch("/api/admin/export", {
              method: "POST",
              credentials: "same-origin",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ password: pwd }),
            });
            if (!res.ok) {
              const d = await res.json().catch(() => null);
              throw new Error((d && d.detail) || `HTTP ${res.status}`);
            }
            const blob = await res.blob();
            const disp = res.headers.get("Content-Disposition") || "";
            const m = disp.match(/filename="([^"]+)"/);
            const fname = m ? m[1] : (isProt ? "cctv-backup-protected.json" : "cctv-backup.json");
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = fname;
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 2000);
            closeModal(true);
            showToast(
              isProt
                ? window.CctvI18n.t("Зашифрованный бэкап скачан", "Encrypted backup downloaded")
                : window.CctvI18n.t("Бэкап настроек скачан", "Settings backup downloaded")
            );
          } catch (err) {
            setModalLocked(false);
            progBox.classList.add("hidden");
            submitBtn.disabled = false;
            errEl.textContent = window.CctvI18n.t("Ошибка выгрузки: ", "Export failed: ") + window.CctvI18n.error(err.message);
            errEl.classList.remove("hidden");
          }
        };
      }
    );
  });

  $("#btn-import-settings").addEventListener("click", () => {
    $("#import-file-input").value = "";
    $("#import-file-input").click();
  });

  $("#import-file-input").addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    openBackupImportModal(file, "admin");
  });

  async function loadAdminUpdateStatus(force = false) {
    if (!state.user || state.user.role !== "admin") return;
    const verEl = $("#admin-current-version");
    const badgeEl = $("#admin-update-badge");
    const btn = $("#btn-check-update");
    if (!verEl || !badgeEl) return;
    const origBtn = btn ? btn.textContent : "";
    if (force && btn) {
      btn.disabled = true;
      btn.textContent = window.CctvI18n.t("Проверка...", "Checking...");
    }
    try {
      const info = await api(`/api/admin/update-status${force ? "?force=true" : ""}`);
      if (info && info.current_version) {
        verEl.textContent = `v${info.current_version}`;
      }
      if (info && info.update_available && info.latest_version) {
        const rawUrl = String(info.release_url || "");
        const safeUrl = /^https:\/\/github\.com\/[A-Za-z0-9_.\-/]+$/.test(rawUrl)
          ? rawUrl
          : "https://github.com/Sergey125/cctv_web/releases";
        badgeEl.className = "update-pill available";
        badgeEl.innerHTML = `${window.CctvI18n.t("Доступно обновление", "Update available")} <a href="${esc(safeUrl)}" target="_blank" rel="noopener noreferrer">v${esc(info.latest_version)}</a>`;
      } else if (info && info.latest_version) {
        badgeEl.className = "update-pill up-to-date";
        badgeEl.textContent = window.CctvI18n.t("Актуальная версия", "Up to date");
      } else {
        badgeEl.className = "update-pill hidden";
        badgeEl.textContent = "";
        if (force) showToast(window.CctvI18n.t("Не удалось проверить обновления", "Could not check for updates"));
      }
    } catch {
      if (force) showToast(window.CctvI18n.t("Не удалось проверить обновления", "Could not check for updates"));
    } finally {
      if (force && btn) {
        btn.disabled = false;
        btn.textContent = origBtn;
      }
    }
  }

  const checkUpdateBtn = $("#btn-check-update");
  if (checkUpdateBtn) {
    checkUpdateBtn.addEventListener("click", () => loadAdminUpdateStatus(true));
  }

  async function loadCameras() {
    try {
      const cams = await api("/api/cameras");
      state.cameras = cams;
      state.cameraMap = new Map(cams.map((c) => [c.id, c]));
      const validIds = new Set(cams.map((c) => c.id));
      let pruned = false;
      state.slots = state.slots.map((s) => {
        if (s && !validIds.has(s.cameraId)) {
          pruned = true;
          return null;
        }
        return s;
      });
      if (state.savedViews && typeof state.savedViews === "object") {
        for (const v of Object.values(state.savedViews)) {
          if (v && Array.isArray(v.slots)) {
            v.slots = v.slots.map((s) => {
              if (s && !validIds.has(s.cameraId)) {
                pruned = true;
                return null;
              }
              return s;
            });
          }
        }
      }
      if (pruned) saveLayout();
    } catch {}
  }

  async function loadAdminData() {
    loadAdminUpdateStatus(false);
    try {
      const [presets, recorders, cameras, roles, users] = await Promise.all([
        api("/api/admin/presets"),
        api("/api/admin/recorders"),
        api("/api/admin/cameras"),
        api("/api/admin/roles"),
        api("/api/admin/users"),
      ]);
      state.presets = presets;
      state.adminRecorders = recorders;
      state.adminCameras = cameras;
      state.adminRoles = roles;
      state.adminUsers = users;
      renderRecorders();
      renderAdminCameras();
      renderAdminRoles();
      renderAdminUsers();
    } catch (err) {
      showToast(window.CctvI18n.error(err.message));
    }
  }

  function renderRecorders() {
    const wrap = $("#recorders-list");
    wrap.innerHTML = "";
    if (state.adminRecorders.length === 0) {
      wrap.innerHTML = `<div class="muted">${window.CctvI18n.t("Регистраторов пока нет. Нажмите «+ Добавить регистратор».", "No recorders yet. Click “+ Add recorder”.")}</div>`;
      return;
    }

    for (const rec of state.adminRecorders) {
      const presetLabel = (state.presets[rec.vendor_preset] && state.presets[rec.vendor_preset].label) || rec.vendor_preset;
      const archSup = rec.archive_support || "unknown";
      const archBadge =
        archSup === "full"
          ? `<span class="badge cyan" title="${esc(rec.archive_note || "")}">${window.CctvI18n.t("Архив: доступен", "Archive available")}</span>`
          : archSup === "partial"
          ? `<span class="badge amber" title="${esc(rec.archive_note || "")}">${window.CctvI18n.t("Архив: частично", "Partial archive support")}</span>`
          : archSup === "none"
          ? `<span class="badge gray" title="${esc(rec.archive_note || "")}">${window.CctvI18n.t("Только живой", "Live only")}</span>`
          : `<span class="badge gray">${window.CctvI18n.t("Архив: не проверен", "Archive not checked")}</span>`;

      const clkCnt = Number(rec.clock_enabled_count || 0);
      const camCnt = Number(rec.camera_count || 0);
      const clockBadge =
        clkCnt > 0
          ? `<span class="badge blue" title="${esc(window.CctvI18n.t("Дата и время в углу видео", "Corner date & time overlay"))}">🕒 ${clkCnt}/${camCnt}</span>`
          : "";

      const card = document.createElement("div");
      card.className = "rec-card";
      card.innerHTML = `
        <div class="rec-card-top">
          <h3>${esc(rec.name)}</h3>
          <div style="display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end">
            ${archBadge}
            ${clockBadge}
            <span class="badge blue">${rec.camera_count} ${window.CctvI18n.t("кан.", "channels")}</span>
          </div>
        </div>
        <div class="rec-meta">
          <div>${window.CctvI18n.t("Адрес:", "Address:")} <b>${esc(rec.host)}:${rec.rtsp_port}</b></div>
          <div>${window.CctvI18n.t("Логин:", "Username:")} <b>${esc(rec.username || "—")}</b> ${window.CctvI18n.t("• Пароль:", "• Password:")} <b>${rec.has_password ? window.CctvI18n.t("зашифрован", "encrypted") : window.CctvI18n.t("не задан", "not set")}</b></div>
          <div>${window.CctvI18n.t("Протокол:", "Protocol:")} ${esc(presetLabel)}</div>
          ${rec.archive_note ? `<div style="font-size:12px;color:${archSup === "full" ? "#67e8f9" : archSup === "partial" ? "#fcd34d" : "var(--muted)"}">${window.CctvI18n.t("Архив:", "Archive:")} ${esc(rec.archive_note)}</div>` : ""}
        </div>
        <div class="rec-actions">
          <button class="btn small primary btn-auto" title="${esc(window.CctvI18n.t("Проверить живые каналы на регистраторе, добавить новые и при желании удалить нерабочие", "Scan active channels on the recorder, add new ones, and optionally remove dead ones"))}">${window.CctvI18n.t("Обновить каналы", "Sync channels")}</button>
          ${rec.vendor_preset === "devline" ? `<button class="btn small btn-pull-names" title="${window.CctvI18n.t("Подтянуть актуальные названия камер напрямую с Линии", "Fetch current camera names directly from DevLine")}">${window.CctvI18n.t("Имена с Линии", "Names from DevLine")}</button>` : ""}
          <button class="btn small btn-probe-arch" title="${window.CctvI18n.t("Опросить регистратор на поддержку просмотра архива", "Check whether the recorder supports archive playback")}">${window.CctvI18n.t("Проверить архив", "Check archive")}</button>
          <button class="btn small btn-gen">${window.CctvI18n.t("Вручную (1..N)", "Manual (1..N)")}</button>
          <button class="btn small btn-edit">${window.CctvI18n.t("Изменить", "Edit")}</button>
          <button class="btn small danger btn-del">${window.CctvI18n.t("Удалить", "Delete")}</button>
        </div>
      `;

      card.querySelector(".btn-probe-arch").onclick = async (e) => {
        const btn = e.currentTarget;
        const orig = btn.textContent;
        btn.disabled = true;
        btn.textContent = window.CctvI18n.t("Опрос...", "Checking...");
        try {
          const res = await api(`/api/admin/recorders/${rec.id}/probe-archive`, { method: "POST" });
          showToast(res.archive_note || window.CctvI18n.t("Проверка архива завершена", "Archive check complete"));
          loadAdminData();
        } catch (err) {
          alert(window.CctvI18n.error(err.message));
        } finally {
          btn.disabled = false;
          btn.textContent = orig;
        }
      };

      card.querySelector(".btn-auto").onclick = () => openSyncChannelsModal(rec);
      const pullNamesBtn = card.querySelector(".btn-pull-names");
      if (pullNamesBtn) {
        pullNamesBtn.onclick = async (e) => {
          if (!confirm(`${window.CctvI18n.t("Обновить общие названия камер регистратора «", "Update shared names for cameras on recorder “")}${rec.name}${window.CctvI18n.t("» с сервера Линия?", "” from DevLine?")}`)) return;
          const btn = e.currentTarget;
          const orig = btn.textContent;
          btn.disabled = true;
          btn.textContent = window.CctvI18n.t("Загрузка...", "Loading...");
          try {
            const res = await api(`/api/admin/recorders/${rec.id}/auto-detect?refresh_names=true`, { method: "POST" });
            showToast(`${window.CctvI18n.t("Имена обновлены:", "Names updated:")} ${res.renamed || 0} ${window.CctvI18n.t("(всего каналов:", "(total channels:")} ${res.detected_channels.length})`);
            loadAdminData();
          } catch (err) {
            alert(window.CctvI18n.error(err.message));
          } finally {
            btn.disabled = false;
            btn.textContent = orig;
          }
        };
      }
      card.querySelector(".btn-gen").onclick = () => openGenerateChannelsModal(rec);
      card.querySelector(".btn-edit").onclick = () => openRecorderModal(rec);
      card.querySelector(".btn-del").onclick = async () => {
        if (!confirm(`${window.CctvI18n.t("Удалить регистратор «", "Delete recorder “")}${rec.name}${window.CctvI18n.t("» и все его камеры?", "” and all its cameras?")}`)) return;
        try {
          await api(`/api/admin/recorders/${rec.id}`, { method: "DELETE" });
          showToast(window.CctvI18n.t("Регистратор удалён", "Recorder deleted"));
          loadAdminData();
        } catch (err) {
          alert(window.CctvI18n.error(err.message));
        }
      };
      wrap.appendChild(card);
    }
  }

  $("#btn-add-recorder").addEventListener("click", () => openRecorderModal(null));

  $("#btn-discover-devices").addEventListener("click", () => {
    // Suggest subnets based on existing recorders (or default 192.168.1.0/24)
    const guessedSubnets = [
      ...new Set(
        state.adminRecorders
          .map((r) => {
            const parts = String(r.host || "").split(".");
            return parts.length === 4 ? `${parts[0]}.${parts[1]}.${parts[2]}.0/24` : null;
          })
          .filter(Boolean)
      ),
    ];
    const defaultSubnets = guessedSubnets.length ? guessedSubnets.join(", ") : "192.168.1.0/24";

    openModal(
      window.CctvI18n.t("Поиск регистраторов и камер в сети", "Find recorders and cameras on the network"),
      `
      <form id="discover-form">
        <label>${window.CctvI18n.t("Подсети или диапазоны IP (через запятую, до 1024 адресов)", "Subnets or IP ranges (comma-separated, up to 1024 addresses)")}
          <input type="text" name="subnets" value="${esc(defaultSubnets)}" placeholder="192.168.1.0/24, 10.0.0.0/24" required />
        </label>
        <div class="modal-actions" style="margin-top:8px;margin-bottom:14px">
          <button type="button" class="btn" id="cancel-modal">${window.CctvI18n.t("Закрыть", "Close")}</button>
          <button type="submit" class="btn primary" id="btn-run-discover">${window.CctvI18n.t("Начать поиск", "Start search")}</button>
        </div>
      </form>
      <div id="discover-results" class="small-text muted">${window.CctvI18n.t("Укажите подсеть и нажмите «Начать поиск» — сервер просканирует порты RTSP (554, 9784) и определит бренд.", "Enter a subnet and click “Start search”. The server will check RTSP ports (554, 9784) and identify the brand.")}</div>
      `,
      (body) => {
        body.querySelector("#cancel-modal").onclick = closeModal;
        const resBox = body.querySelector("#discover-results");
        const runBtn = body.querySelector("#btn-run-discover");

        body.querySelector("#discover-form").onsubmit = async (e) => {
          e.preventDefault();
          const subnets = new FormData(e.target).get("subnets");
          runBtn.disabled = true;
          runBtn.textContent = window.CctvI18n.t("Сканирование...", "Scanning...");
          resBox.innerHTML = `<div class="muted">${window.CctvI18n.t("Сканирование подсети, подождите 2–5 секунд...", "Scanning the subnet. Please wait 2–5 seconds...")}</div>`;
          try {
            const res = await api("/api/admin/discover", {
              method: "POST",
              body: JSON.stringify({ subnets }),
            });
            if (!res.devices || res.devices.length === 0) {
              resBox.innerHTML = `<div class="muted">${window.CctvI18n.t("Проверено адресов:", "Addresses checked:")} ${res.scanned}${window.CctvI18n.t(". Устройств с открытым RTSP не найдено.", ". No devices with an open RTSP port found.")}</div>`;
              return;
            }
            resBox.innerHTML = `
              <div class="muted" style="margin-bottom:8px">${window.CctvI18n.t("Проверено адресов:", "Addresses checked:")} ${res.scanned} ${window.CctvI18n.t("• Найдено устройств:", "• Devices found:")} <b>${res.devices.length}</b></div>
              <div style="display:flex;flex-direction:column;gap:8px">
                ${res.devices
                  .map(
                    (d, i) => `
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;background:var(--bg);border:1px solid var(--border);border-radius:6px">
                    <div>
                      <div><b>${esc(d.host)}:${d.rtsp_port}</b> — <span class="badge blue">${esc(d.detected_brand)}</span></div>
                      <div class="muted" style="font-size:11px;margin-top:2px">${esc(d.server_banner)}</div>
                    </div>
                    <div style="display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end">
                      ${
                        d.already_added
                          ? window.CctvI18n.t("<span class=\"badge green\">Уже добавлен</span>", "<span class=\"badge green\">Already added</span>")
                          : `<button type="button" class="btn small primary btn-pick-rec" data-idx="${i}">${window.CctvI18n.t("+ Регистратор", "+ Recorder")}</button>
                             <button type="button" class="btn small btn-pick-cam" data-idx="${i}">${window.CctvI18n.t("+ Камера", "+ Camera")}</button>`
                      }
                    </div>
                  </div>`
                  )
                  .join("")}
              </div>
            `;
            resBox.querySelectorAll(".btn-pick-rec").forEach((btn) => {
              btn.onclick = () => {
                const d = res.devices[Number(btn.dataset.idx)];
                closeModal();
                openRecorderModal({
                  id: null,
                  name: `${d.detected_brand} (${d.host})`,
                  host: d.host,
                  rtsp_port: d.rtsp_port,
                  username: "admin",
                  has_password: false,
                  vendor_preset: d.vendor_preset,
                  custom_main_tpl: "",
                  custom_sub_tpl: "",
                });
              };
            });
            resBox.querySelectorAll(".btn-pick-cam").forEach((btn) => {
              btn.onclick = () => {
                const d = res.devices[Number(btn.dataset.idx)];
                const preset = state.presets[d.vendor_preset] || state.presets.xm || {};
                const fill = (tpl) =>
                  (tpl || "")
                    .replaceAll("{host}", d.host)
                    .replaceAll("{port}", String(d.rtsp_port))
                    .replaceAll("{user}", "admin")
                    .replaceAll("{pass}", "")
                    .replaceAll("{ch2}", "01")
                    .replaceAll("{ch0}", "0")
                    .replaceAll("{altcam_sub}", "1")
                    .replaceAll("{ch}", "1");
                closeModal();
                openCameraModal({
                  id: null,
                  recorder_id: null,
                  name: `${d.detected_brand} (${d.host})`,
                  channel: 1,
                  sort_order: 0,
                  rtsp_url: fill(preset.main),
                  rtsp_sub_url: fill(preset.sub),
                  enabled: 1,
                });
              };
            });
          } catch (err) {
            resBox.innerHTML = `<div class="error-msg">${esc(window.CctvI18n.error(err.message))}</div>`;
          } finally {
            runBtn.disabled = false;
            runBtn.textContent = window.CctvI18n.t("Начать поиск", "Start search");
          }
        };
      }
    );
  });

  function openRecorderModal(rec) {
    const isEdit = Boolean(rec && rec.id);
    const presetOptions = Object.entries(state.presets)
      .map(([k, v]) => `<option value="${esc(k)}" ${rec && rec.vendor_preset === k ? "selected" : ""}>${esc(v.label)}</option>`)
      .join("");

    openModal(
      isEdit ? window.CctvI18n.t("Редактировать регистратор", "Edit recorder") : window.CctvI18n.t("Добавить регистратор", "Add recorder"),
      `
      <form id="rec-form">
        <label>${window.CctvI18n.t("Название", "Name")}
          <input type="text" name="name" value="${esc(rec ? rec.name : "")}${window.CctvI18n.t("\" placeholder=\"Например: Tantos (Склад)\" required /", "\" placeholder=\"Example: Tantos (Warehouse)\" required /")}>
        </label>
        <div class="form-row">
          <label>${window.CctvI18n.t("IP-адрес или хост", "IP address or host")}
            <div style="display:flex;gap:6px;margin-top:4px">
              <input type="text" name="host" id="rec-host-input" value="${esc(rec ? rec.host : "")}" placeholder="192.168.1.100" style="margin-top:0" required />
              <button type="button" class="btn small" id="btn-detect-preset" title="${window.CctvI18n.t("Автоматически определить порт и бренд по IP", "Detect port and brand by IP address")}">${window.CctvI18n.t("Определить", "Detect")}</button>
            </div>
          </label>
          <label>${window.CctvI18n.t("RTSP-порт", "RTSP port")}
            <input type="number" name="rtsp_port" id="rec-port-input" value="${rec ? rec.rtsp_port : 554}" min="1" max="65535" required />
          </label>
        </div>
        <div class="form-row">
          <label>${window.CctvI18n.t("Логин регистратора", "Recorder username")}
            <input type="text" name="username" value="${esc(rec ? rec.username : "admin")}" autocomplete="off" />
          </label>
          <label>${window.CctvI18n.t("Пароль регистратора", "Recorder password")}
            ${
              isEdit
                ? `${renderPasswordWrap("password", `id="rec-pass-input" value="" placeholder="${window.CctvI18n.t("Не изменяется", "Unchanged")}" autocomplete="new-password" disabled`)}
                   <label class="perm-item" style="margin-top:6px;font-size:12px;color:var(--muted)">
                     <input type="checkbox" id="rec-change-pass-cb" />
                     ${window.CctvI18n.t("Изменить пароль", "Change password")}
                   </label>`
                : renderPasswordWrap("password", 'value="" autocomplete="new-password"')
            }
          </label>
        </div>
        <label>${window.CctvI18n.t("Шаблон RTSP (бренд / платформа)", "RTSP template (brand / platform)")}
          <select name="vendor_preset" id="rec-preset-select">${presetOptions}</select>
        </label>
        <div id="custom-tpl-box" class="${rec && rec.vendor_preset === "custom" ? "" : "hidden"}">
          <label>${window.CctvI18n.t("Свой шаблон основного потока ({host}, {port}, {user}, {pass}, {ch}, {ch2})", "Custom main stream template ({host}, {port}, {user}, {pass}, {ch}, {ch2})")}
            <input type="text" name="custom_main_tpl" value="${esc(rec ? rec.custom_main_tpl : "")}" placeholder="rtsp://{user}:{pass}@{host}:{port}/ch{ch}/main" />
          </label>
          <label>${window.CctvI18n.t("Свой шаблон субпотока (опционально)", "Custom substream template (optional)")}
            <input type="text" name="custom_sub_tpl" value="${esc(rec ? rec.custom_sub_tpl : "")}" placeholder="rtsp://{user}:{pass}@{host}:{port}/ch{ch}/sub" />
          </label>
        </div>
        <label class="perm-item" style="margin-top:10px">
          <input type="checkbox" id="rec-show-clock-cb" ${
            isEdit
              ? (Number(rec.camera_count || 0) > 0
                  ? Number(rec.clock_enabled_count || 0) >= Number(rec.camera_count || 0)
                  : Boolean(rec.show_clock))
                ? "checked"
                : ""
              : ""
          } />
          <span>${window.CctvI18n.t("🕒 Показывать дату и время в углу на всех камерах этого регистратора", "🕒 Show date & time in the corner on all cameras of this recorder")}${
            isEdit && Number(rec.clock_enabled_count || 0) > 0 && Number(rec.clock_enabled_count || 0) < Number(rec.camera_count || 0)
              ? ` <span class="muted small-text">(${rec.clock_enabled_count} ${window.CctvI18n.t("из", "of")} ${rec.camera_count})</span>`
              : ""
          }</span>
        </label>
        <div class="modal-actions">
          <button type="button" class="btn" id="cancel-modal">${window.CctvI18n.t("Отмена", "Cancel")}</button>
          <button type="submit" class="btn primary">${window.CctvI18n.t("Сохранить", "Save")}</button>
        </div>
      </form>
      `,
      (body) => {
        body.querySelector("#cancel-modal").onclick = closeModal;
        wirePasswordEyes(body);
        const sel = body.querySelector("#rec-preset-select");
        const customBox = body.querySelector("#custom-tpl-box");
        sel.onchange = () => customBox.classList.toggle("hidden", sel.value !== "custom");

        const detectBtn = body.querySelector("#btn-detect-preset");
        if (detectBtn) {
          detectBtn.onclick = async () => {
            const hostVal = (body.querySelector("#rec-host-input").value || "").trim();
            if (!hostVal) {
              alert(window.CctvI18n.t("Сначала введите IP-адрес", "Enter an IP address first"));
              return;
            }
            const orig = detectBtn.textContent;
            detectBtn.disabled = true;
            detectBtn.textContent = "...";
            try {
              const res = await api("/api/admin/discover", {
                method: "POST",
                body: JSON.stringify({ subnets: hostVal }),
              });
              if (res.devices && res.devices.length > 0) {
                const d = res.devices[0];
                body.querySelector("#rec-port-input").value = d.rtsp_port;
                sel.value = d.vendor_preset;
                customBox.classList.toggle("hidden", sel.value !== "custom");
                showToast(`${window.CctvI18n.t("Определён:", "Detected:")} ${d.detected_brand} ${window.CctvI18n.t("(порт", "(port")} ${d.rtsp_port})`);
              } else {
                showToast(window.CctvI18n.t("Не удалось определить — RTSP-порты (554/9784) не ответили", "Detection failed: RTSP ports (554/9784) did not respond"));
              }
            } catch (err) {
              alert(window.CctvI18n.error(err.message));
            } finally {
              detectBtn.disabled = false;
              detectBtn.textContent = orig;
            }
          };
        }

        const chgPassCb = body.querySelector("#rec-change-pass-cb");
        const passInput = body.querySelector("#rec-pass-input");
        if (chgPassCb && passInput) {
          chgPassCb.onchange = () => {
            passInput.disabled = !chgPassCb.checked;
            if (!chgPassCb.checked) passInput.value = "";
            else passInput.focus();
          };
        }

        const recClockCb = body.querySelector("#rec-show-clock-cb");
        let recClockTouched = !isEdit;
        if (recClockCb) {
          if (
            isEdit &&
            Number(rec.clock_enabled_count || 0) > 0 &&
            Number(rec.clock_enabled_count || 0) < Number(rec.camera_count || 0)
          ) {
            recClockCb.indeterminate = true;
          }
          recClockCb.onchange = () => {
            recClockTouched = true;
            recClockCb.indeterminate = false;
          };
        }

        body.querySelector("#rec-form").onsubmit = async (e) => {
          e.preventDefault();
          const fd = new FormData(e.target);
          const payload = {
            name: fd.get("name"),
            host: fd.get("host"),
            rtsp_port: Number(fd.get("rtsp_port")) || 554,
            username: fd.get("username") || "",
            password: !isEdit || (chgPassCb && chgPassCb.checked) ? (fd.get("password") || "") : "",
            clear_password: Boolean(isEdit && chgPassCb && chgPassCb.checked && !(fd.get("password") || "")),
            vendor_preset: fd.get("vendor_preset"),
            custom_main_tpl: fd.get("custom_main_tpl") || "",
            custom_sub_tpl: fd.get("custom_sub_tpl") || "",
            show_clock: recClockCb && recClockTouched ? Boolean(recClockCb.checked) : null,
          };
          try {
            let savedRec = null;
            if (isEdit) {
              savedRec = await api(`/api/admin/recorders/${rec.id}?rebuild_urls=true`, {
                method: "PUT",
                body: JSON.stringify(payload),
              });
              showToast(`${window.CctvI18n.t("Обновлено •", "Updated •")} ${savedRec.archive_note || window.CctvI18n.t("RTSP обновлены", "RTSP links updated")}`);
            } else {
              savedRec = await api("/api/admin/recorders", { method: "POST", body: JSON.stringify(payload) });
              showToast(`${window.CctvI18n.t("Регистратор добавлен •", "Recorder added •")} ${savedRec.archive_note || ""}`);
            }
            closeModal();
            await Promise.all([loadAdminData(), loadCameras()]);
            if (state.activeView === "live") renderAllLive();
          } catch (err) {
            alert(window.CctvI18n.error(err.message));
          }
        };
      }
    );
  }

  function openSyncChannelsModal(rec) {
    const isDevLine = rec.vendor_preset === "devline";
    const maxChInit = Math.max(32, Number(rec.camera_count || 0) > 32 ? 64 : 32);

    openModal(
      `${window.CctvI18n.t("Обновление каналов —", "Sync channels —")} ${rec.name}`,
      `
      <div id="sync-ch-box">
        <div style="display:flex;flex-direction:column;gap:8px;margin-bottom:12px;padding:10px 12px;border:1px solid var(--border);border-radius:8px;background:var(--bg)">
          <label class="perm-item" style="margin:0">
            <input type="checkbox" id="sync-verify-rtsp" checked />
            <span>${window.CctvI18n.t("Проверять живой RTSP-поток (отсеивать 404 / отключённые камеры)", "Verify live RTSP stream (detect 404 / offline cameras)")}</span>
          </label>
          ${
            isDevLine
              ? `<label class="perm-item" style="margin:0">
                   <input type="checkbox" id="sync-refresh-names" />
                   <span>${window.CctvI18n.t("Обновить общие названия камер с сервера Линия", "Update shared camera names from DevLine")}</span>
                 </label>`
              : ""
          }
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:2px">
            <span class="small-text muted">${window.CctvI18n.t("Проверять каналов до:", "Scan up to channel:")}</span>
            <select id="sync-max-ch" class="bar-select" style="width:auto">
              <option value="16" ${maxChInit === 16 ? "selected" : ""}>16</option>
              <option value="32" ${maxChInit === 32 ? "selected" : ""}>32</option>
              <option value="64" ${maxChInit === 64 ? "selected" : ""}>64</option>
            </select>
            <button type="button" class="btn small" id="btn-sync-rescan" style="margin-left:auto">↻ ${window.CctvI18n.t("Пересканировать", "Rescan")}</button>
          </div>
        </div>

        <div id="sync-preview-area" style="min-height:110px">
          <div class="muted small-text" style="padding:20px;text-align:center">${window.CctvI18n.t("Опрос регистратора и проверка RTSP-потоков...", "Scanning recorder and checking RTSP streams...")}</div>
        </div>

        <div class="modal-actions">
          <button type="button" class="btn" id="cancel-modal">${window.CctvI18n.t("Отмена", "Cancel")}</button>
          <button type="button" class="btn primary" id="btn-sync-apply" disabled>${window.CctvI18n.t("Применить", "Apply")}</button>
        </div>
      </div>
      `,
      (body) => {
        body.querySelector("#cancel-modal").onclick = closeModal;
        const verifyCb = body.querySelector("#sync-verify-rtsp");
        const namesCb = body.querySelector("#sync-refresh-names");
        const maxSel = body.querySelector("#sync-max-ch");
        const rescanBtn = body.querySelector("#btn-sync-rescan");
        const applyBtn = body.querySelector("#btn-sync-apply");
        const previewEl = body.querySelector("#sync-preview-area");

        let lastPreview = null;

        const updateApplyLabel = () => {
          if (!lastPreview) {
            applyBtn.disabled = true;
            applyBtn.textContent = window.CctvI18n.t("Применить", "Apply");
            return;
          }
          const delCbs = Array.from(previewEl.querySelectorAll(".sync-del-cb:checked"));
          const delCnt = delCbs.length;
          const totalRem = (lastPreview.to_remove || []).length;
          const addCnt = (lastPreview.to_add || []).length;
          const parts = [];
          if (addCnt > 0) parts.push(`+${addCnt}`);
          if (delCnt > 0) parts.push(`-${delCnt}`);
          applyBtn.disabled = false;
          applyBtn.classList.toggle("danger", delCnt > 0);
          applyBtn.classList.toggle("primary", delCnt === 0);
          applyBtn.textContent =
            parts.length > 0
              ? `${window.CctvI18n.t("Применить", "Apply")} (${parts.join(" / ")})`
              : totalRem > 0
              ? window.CctvI18n.t("Обновить потоки (без удаления)", "Refresh streams (keep offline)")
              : window.CctvI18n.t("Обновить потоки", "Refresh streams");
        };

        const runScan = async () => {
          lastPreview = null;
          applyBtn.disabled = true;
          rescanBtn.disabled = true;
          previewEl.innerHTML = `<div class="muted small-text" style="padding:20px;text-align:center">${window.CctvI18n.t("Опрос регистратора и проверка RTSP-потоков...", "Scanning recorder and checking RTSP streams...")}</div>`;
          try {
            const res = await api(`/api/admin/recorders/${rec.id}/auto-detect`, {
              method: "POST",
              body: JSON.stringify({
                max_channels: Number(maxSel.value) || 32,
                refresh_names: Boolean(namesCb && namesCb.checked),
                verify_rtsp: Boolean(verifyCb && verifyCb.checked),
                dry_run: true,
                prune_missing: false,
              }),
            });
            lastPreview = res;
            const toAdd = res.to_add || [];
            const toUpd = res.to_update || [];
            const toRem = res.to_remove || [];
            const offFound = res.offline_found || [];
            const renCnt = toUpd.filter((u) => u.will_rename).length;

            let html = `
              <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:10px">
                <span class="badge green">${window.CctvI18n.t("Рабочих:", "Working:")} ${res.detected_channels.length}</span>
                <span class="badge blue">${window.CctvI18n.t("Новых:", "New:")} ${toAdd.length}</span>
                <span class="badge gray">${window.CctvI18n.t("Обновится:", "Updated:")} ${toUpd.length}${renCnt ? ` (${window.CctvI18n.t("переим.:", "renamed:")} ${renCnt})` : ""}</span>
                ${toRem.length > 0 ? `<span class="badge amber">${window.CctvI18n.t("Не отвечают:", "Offline/missing:")} ${toRem.length}</span>` : ""}
              </div>
            `;

            if (toAdd.length > 0) {
              html += `
                <div style="margin-bottom:10px;border:1px solid var(--border);border-radius:8px;overflow:hidden">
                  <div style="padding:6px 10px;font-size:12px;font-weight:600;background:rgba(59,130,246,0.12);color:#93c5fd">${window.CctvI18n.t("Будут добавлены новые каналы:", "New channels to add:")}</div>
                  <div style="max-height:120px;overflow-y:auto;padding:6px 10px;font-size:12.5px">
                    ${toAdd.map((a) => `<div>+ <b>${esc(a.name)}</b> <span class="muted">(#${a.channel})</span></div>`).join("")}
                  </div>
                </div>
              `;
            }

            if (toRem.length > 0) {
              html += `
                <div style="margin-bottom:10px;border:1px solid rgba(239,68,68,0.4);border-radius:8px;overflow:hidden;background:rgba(239,68,68,0.06)">
                  <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;background:rgba(239,68,68,0.14)">
                    <span style="font-size:12px;font-weight:600;color:#fca5a5">🗑 ${window.CctvI18n.t("Не отвечают / отсутствуют — отметьте для удаления:", "Offline / missing — check to delete:")}</span>
                    <button type="button" class="btn small" id="btn-sync-toggle-del-all" style="padding:2px 8px;font-size:11px">${window.CctvI18n.t("Выбрать все", "Select all")}</button>
                  </div>
                  <div style="max-height:160px;overflow-y:auto">
                    ${toRem
                      .map(
                        (r) => `
                        <label class="perm-item" style="margin:0;padding:6px 10px;border-top:1px solid rgba(255,255,255,0.05)">
                          <input type="checkbox" class="sync-del-cb" value="${r.id}" ${r.status_code === 404 || r.status_code === 551 ? "checked" : ""} />
                          <span style="flex:1"><b>${esc(r.name)}</b> <span class="muted">(#${r.channel})</span></span>
                          <span class="small-text" style="color:#fca5a5">${esc(r.reason)}</span>
                        </label>`
                      )
                      .join("")}
                  </div>
                </div>
              `;
            } else {
              html += `<div class="muted small-text" style="padding:4px 2px">${window.CctvI18n.t("Все существующие камеры этого регистратора отвечают и работают.", "All existing cameras on this recorder are responding.")}</div>`;
            }

            if (offFound.length > 0) {
              html += `
                <div class="muted small-text" style="margin-top:8px">
                  ${window.CctvI18n.t("Пропущено неактивных каналов на сервере:", "Skipped offline channels on server:")}
                  ${offFound.map((o) => `${esc(o.name)} (#${o.channel}, ${esc(o.reason)})`).join(", ")}
                </div>
              `;
            }

            previewEl.innerHTML = html;
            const delCbs = Array.from(previewEl.querySelectorAll(".sync-del-cb"));
            delCbs.forEach((cb) => cb.addEventListener("change", updateApplyLabel));
            const toggleAllDel = previewEl.querySelector("#btn-sync-toggle-del-all");
            if (toggleAllDel) {
              const syncToggleTxt = () => {
                const allChecked = delCbs.length > 0 && delCbs.every((c) => c.checked);
                toggleAllDel.textContent = allChecked
                  ? window.CctvI18n.t("Снять все", "Clear all")
                  : window.CctvI18n.t("Выбрать все", "Select all");
              };
              syncToggleTxt();
              delCbs.forEach((cb) => cb.addEventListener("change", syncToggleTxt));
              toggleAllDel.onclick = () => {
                const allChecked = delCbs.every((c) => c.checked);
                delCbs.forEach((c) => (c.checked = !allChecked));
                syncToggleTxt();
                updateApplyLabel();
              };
            }
            updateApplyLabel();
          } catch (err) {
            previewEl.innerHTML = `<div class="error-msg">${esc(window.CctvI18n.error(err.message))}</div>`;
            updateApplyLabel();
          } finally {
            rescanBtn.disabled = false;
          }
        };

        rescanBtn.onclick = runScan;
        verifyCb.onchange = runScan;
        if (namesCb) namesCb.onchange = runScan;
        maxSel.onchange = runScan;

        applyBtn.onclick = async () => {
          if (!lastPreview) return;
          const delIds = Array.from(previewEl.querySelectorAll(".sync-del-cb:checked")).map((cb) => Number(cb.value));
          if (
            delIds.length > 0 &&
            !confirm(
              `${window.CctvI18n.t("Удалить выбранные неработающие камеры (", "Delete selected offline cameras (")}${delIds.length}${window.CctvI18n.t(" шт.) из системы и go2rtc?", ") from the system and go2rtc?")}`
            )
          ) {
            return;
          }
          applyBtn.disabled = true;
          rescanBtn.disabled = true;
          applyBtn.textContent = window.CctvI18n.t("Применение...", "Applying...");
          try {
            const res = await api(`/api/admin/recorders/${rec.id}/auto-detect`, {
              method: "POST",
              body: JSON.stringify({
                max_channels: Number(maxSel.value) || 32,
                refresh_names: Boolean(namesCb && namesCb.checked),
                verify_rtsp: Boolean(verifyCb && verifyCb.checked),
                dry_run: false,
                prune_missing: delIds.length > 0,
                delete_camera_ids: delIds,
              }),
            });
            const parts = [
              `${window.CctvI18n.t("Рабочих:", "Working:")} ${res.detected_channels.length}`,
            ];
            if (res.created) parts.push(`${window.CctvI18n.t("добавлено:", "added:")} ${res.created}`);
            if (res.renamed) parts.push(`${window.CctvI18n.t("переименовано:", "renamed:")} ${res.renamed}`);
            if (res.deleted) parts.push(`${window.CctvI18n.t("удалено:", "deleted:")} ${res.deleted}`);
            showToast(parts.join(" • "));
            closeModal();
            await Promise.all([loadAdminData(), loadCameras()]);
            if (state.activeView === "live") renderAllLive();
          } catch (err) {
            alert(window.CctvI18n.error(err.message));
            updateApplyLabel();
            rescanBtn.disabled = false;
          }
        };

        runScan();
      }
    );
  }

  function openGenerateChannelsModal(rec) {
    openModal(
      `${window.CctvI18n.t("Создать каналы —", "Create channels —")} ${rec.name}`,
      `
      <form id="gen-form">
        <div class="form-row">
          <label>${window.CctvI18n.t("Количество каналов", "Number of channels")}
            <input type="number" name="count" value="8" min="1" max="64" required />
          </label>
          <label>${window.CctvI18n.t("Начать с канала №", "Start at channel no.")}
            <input type="number" name="start_channel" value="1" min="1" max="64" required />
          </label>
        </div>
        <label class="perm-item" style="margin-top:8px">
          <input type="checkbox" name="replace_existing" />
          ${window.CctvI18n.t("Удалить старые каналы этого регистратора и создать заново", "Delete this recorder’s old channels and recreate them")}
        </label>
        <div class="modal-actions">
          <button type="button" class="btn" id="cancel-modal">${window.CctvI18n.t("Отмена", "Cancel")}</button>
          <button type="submit" class="btn primary">${window.CctvI18n.t("Создать каналы", "Create channels")}</button>
        </div>
      </form>
      `,
      (body) => {
        body.querySelector("#cancel-modal").onclick = closeModal;
        body.querySelector("#gen-form").onsubmit = async (e) => {
          e.preventDefault();
          const fd = new FormData(e.target);
          try {
            const res = await api(`/api/admin/recorders/${rec.id}/generate-channels`, {
              method: "POST",
              body: JSON.stringify({
                count: Number(fd.get("count")),
                start_channel: Number(fd.get("start_channel")),
                replace_existing: fd.get("replace_existing") === "on",
              }),
            });
            closeModal();
            showToast(`${window.CctvI18n.t("Создано каналов:", "Channels created:")} ${res.created}`);
            loadAdminData();
          } catch (err) {
            alert(window.CctvI18n.error(err.message));
          }
        };
      }
    );
  }

  function renderAdminCameras() {
    const tbody = $("#cameras-tbody");
    tbody.innerHTML = "";
    if (state.adminCameras.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" class="muted">${window.CctvI18n.t("Камер пока нет.", "No cameras yet.")}</td></tr>`;
      return;
    }

    for (const cam of state.adminCameras) {
      const aliases = Array.isArray(cam.aliases) ? cam.aliases : [];
      const aliasesHtml =
        aliases.length === 0
          ? '<span class="muted">—</span>'
          : `<div style="display:flex;flex-wrap:wrap;gap:4px">` +
            aliases
              .map((a) => {
                const who = a.full_name ? `${a.full_name} (${a.username})` : a.username;
                return `<span class="badge gray" style="display:inline-flex;align-items:center;gap:5px" title="${esc(who)}">
                  <span><b>${esc(a.full_name || a.username)}:</b> ${esc(a.alias)}</span>
                  <button type="button" class="cam-ctrl-btn danger-mini btn-del-alias" data-uid="${a.user_id}${window.CctvI18n.t("\" title=\"Сбросить личное название пользователя\"", "\" title=\"Reset the user’s personal camera name\"")}>&times;</button>
                </span>`;
              })
              .join("") +
            `</div>`;

      const actualRec = (cam.actual_recorder_name || "").trim();
      const groupName = (cam.group_name || "").trim();
      const recCellHtml = groupName
        ? `${actualRec ? esc(actualRec) : `<span class="muted">${window.CctvI18n.t("Отдельная", "Standalone")}</span>`} <span class="badge blue" title="${window.CctvI18n.t("Группа камер", "Camera group")}">${esc(groupName)}</span>`
        : esc(actualRec || cam.recorder_name);

      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td data-label="ID">${cam.id}</td>
        <td data-label="${esc(window.CctvI18n.t("Регистратор", "Recorder"))}">${recCellHtml}</td>
        <td class="td-primary" data-label="${esc(window.CctvI18n.t("Название", "Name"))}"><b>${esc(cam.name)}</b></td>
        <td data-label="${esc(window.CctvI18n.t("Личные названия", "Personal names"))}">${aliasesHtml}</td>
        <td data-label="${esc(window.CctvI18n.t("Канал", "Channel"))}">#${cam.channel}</td>
        <td data-label="${esc(window.CctvI18n.t("Статус", "Status"))}">${cam.enabled ? window.CctvI18n.t("<span class=\"badge green\">Вкл</span>", "<span class=\"badge green\">On</span>") : window.CctvI18n.t("<span class=\"badge gray\">Выкл</span>", "<span class=\"badge gray\">Off</span>")}${cam.show_clock ? ` <span class="badge blue" title="${esc(window.CctvI18n.t("Дата и время в углу включены", "Corner date & time overlay enabled"))}">🕒</span>` : ""}</td>
        <td class="td-actions">
          <button class="btn small btn-edit">${window.CctvI18n.t("Изменить", "Edit")}</button>
          <button class="btn small danger btn-del">${window.CctvI18n.t("Удалить", "Delete")}</button>
        </td>
      `;
      tr.querySelectorAll(".btn-del-alias").forEach((btn) => {
        btn.onclick = async () => {
          const uid = Number(btn.dataset.uid);
          if (!confirm(window.CctvI18n.t("Сбросить личное название этой камеры для пользователя?", "Reset this user’s personal name for the camera?"))) return;
          try {
            await api(`/api/admin/cameras/${cam.id}/aliases/${uid}`, { method: "DELETE" });
            showToast(window.CctvI18n.t("Личное название сброшено", "Personal name reset"));
            loadAdminData();
          } catch (err) {
            alert(window.CctvI18n.error(err.message));
          }
        };
      });
      tr.querySelector(".btn-edit").onclick = () => openCameraModal(cam);
      tr.querySelector(".btn-del").onclick = async () => {
        if (!confirm(`${window.CctvI18n.t("Удалить камеру «", "Delete camera “")}${cam.name}${window.CctvI18n.t("»?", "”?")}`)) return;
        try {
          await api(`/api/admin/cameras/${cam.id}`, { method: "DELETE" });
          showToast(window.CctvI18n.t("Камера удалена", "Camera deleted"));
          loadAdminData();
        } catch (err) {
          alert(window.CctvI18n.error(err.message));
        }
      };
      tbody.appendChild(tr);
    }
  }

  $("#btn-add-camera").addEventListener("click", () => openCameraModal(null));
  const camClockOsdBtn = $("#btn-cameras-clock-osd");
  if (camClockOsdBtn) camClockOsdBtn.addEventListener("click", () => openCamerasClockModal());

  function openCamerasClockModal() {
    if (!state.adminCameras || state.adminCameras.length === 0) {
      showToast(window.CctvI18n.t("Сначала добавьте камеры", "Add cameras first"));
      return;
    }
    const groups = new Map();
    for (const cam of state.adminCameras) {
      const key = cam.recorder_name || window.CctvI18n.t("Отдельные камеры", "Standalone cameras");
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(cam);
    }
    let listHtml = "";
    let grpIdx = 0;
    for (const [grpName, cams] of groups.entries()) {
      const gId = grpIdx++;
      const itemsHtml = cams
        .map(
          (c) => `
          <label class="perm-item" style="margin:0;padding:6px 10px 6px 26px;border-bottom:1px solid rgba(255,255,255,0.05)">
            <input type="checkbox" class="clock-osd-cb" data-grp="${gId}" value="${c.id}" ${c.show_clock ? "checked" : ""} />
            <span style="flex:1">${esc(c.name)}</span>
            <span class="muted small-text">#${c.channel}</span>
          </label>`
        )
        .join("");
      listHtml += `
        <div class="perm-group-block" style="margin-bottom:10px">
          <label class="perm-item" style="margin:0;font-size:12.5px;font-weight:600;color:var(--text);padding:7px 10px;background:rgba(255,255,255,0.04);border-bottom:1px solid var(--border)">
            <input type="checkbox" class="clock-osd-grp-cb" data-grp="${gId}" />
            <span style="flex:1">${esc(grpName)}</span>
            <span class="muted small-text clock-osd-grp-cnt" data-grp="${gId}"></span>
          </label>
          <div>${itemsHtml}</div>
        </div>
      `;
    }

    openModal(
      window.CctvI18n.t("🕒 Дата и время поверх камер", "🕒 Date & time overlay on cameras"),
      `
      <form id="clock-osd-form">
        <p class="muted small-text" style="margin-bottom:10px">
          ${window.CctvI18n.t("Выберите регистратор целиком или отдельные камеры — в правом верхнем углу видео будет выводиться текущая дата и время (и время записи в архиве). Изменения применяются сразу без переподключения потоков.", "Select a whole recorder or individual cameras — the current date and time will appear in the top-right corner of the video (and recording time in Archive). Changes apply immediately without reconnecting streams.")}
        </p>
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:10px;flex-wrap:wrap">
          <span id="clock-osd-counter" class="small-text muted"></span>
          <div style="display:flex;gap:6px">
            <button type="button" class="btn small" id="btn-clock-select-all">${window.CctvI18n.t("Выбрать все", "Select all")}</button>
            <button type="button" class="btn small" id="btn-clock-clear-all">${window.CctvI18n.t("Снять все", "Clear all")}</button>
          </div>
        </div>
        <div style="max-height:360px;overflow-y:auto;border:1px solid var(--border);border-radius:8px;background:var(--bg)">
          ${listHtml}
        </div>
        <div class="modal-actions">
          <button type="button" class="btn" id="cancel-modal">${window.CctvI18n.t("Отмена", "Cancel")}</button>
          <button type="submit" class="btn primary">${window.CctvI18n.t("Сохранить", "Save")}</button>
        </div>
      </form>
      `,
      (body) => {
        body.querySelector("#cancel-modal").onclick = closeModal;
        const cbs = Array.from(body.querySelectorAll(".clock-osd-cb"));
        const grpCbs = Array.from(body.querySelectorAll(".clock-osd-grp-cb"));
        const counter = body.querySelector("#clock-osd-counter");
        const updateCounter = () => {
          const cnt = cbs.filter((cb) => cb.checked).length;
          if (counter) {
            counter.textContent = `${window.CctvI18n.t("Выбрано:", "Selected:")} ${cnt} ${window.CctvI18n.t("из", "of")} ${cbs.length}`;
          }
          for (const gcb of grpCbs) {
            const gId = gcb.dataset.grp;
            const children = cbs.filter((c) => c.dataset.grp === gId);
            const onCnt = children.filter((c) => c.checked).length;
            gcb.checked = children.length > 0 && onCnt === children.length;
            gcb.indeterminate = onCnt > 0 && onCnt < children.length;
            const gCntEl = body.querySelector(`.clock-osd-grp-cnt[data-grp="${gId}"]`);
            if (gCntEl) gCntEl.textContent = `${onCnt}/${children.length}`;
          }
        };
        updateCounter();
        cbs.forEach((cb) => cb.addEventListener("change", updateCounter));
        grpCbs.forEach((gcb) =>
          gcb.addEventListener("change", () => {
            const gId = gcb.dataset.grp;
            cbs.filter((c) => c.dataset.grp === gId).forEach((c) => (c.checked = gcb.checked));
            updateCounter();
          })
        );
        body.querySelector("#btn-clock-select-all").onclick = () => {
          cbs.forEach((cb) => (cb.checked = true));
          updateCounter();
        };
        body.querySelector("#btn-clock-clear-all").onclick = () => {
          cbs.forEach((cb) => (cb.checked = false));
          updateCounter();
        };
        body.querySelector("#clock-osd-form").onsubmit = async (e) => {
          e.preventDefault();
          const ids = cbs.filter((cb) => cb.checked).map((cb) => Number(cb.value));
          try {
            await api("/api/admin/cameras/clock", {
              method: "PUT",
              body: JSON.stringify({ camera_ids: ids }),
            });
            showToast(window.CctvI18n.t("Настройки даты и времени сохранены", "Date & time overlay settings saved"));
            closeModal();
            await Promise.all([loadAdminData(), loadCameras()]);
            if (state.activeView === "live") renderAllLive();
          } catch (err) {
            alert(window.CctvI18n.error(err.message));
          }
        };
      }
    );
  }

  function openCameraModal(cam) {
    const isEditCam = Boolean(cam && cam.id);
    const recOpts =
      `<option value="">${window.CctvI18n.t("— Отдельная камера —", "— Standalone camera —")}</option>` +
      state.adminRecorders
        .map((r) => `<option value="${r.id}" ${cam && cam.recorder_id === r.id ? "selected" : ""}>${esc(r.name)}</option>`)
        .join("");

    const existingGroups = [...new Set(
      (state.adminCameras || [])
        .map((c) => (c.group_name || "").trim())
        .filter(Boolean)
    )].sort((a, b) => a.localeCompare(b));
    const groupOptsHtml = existingGroups.map((g) => `<option value="${esc(g)}"></option>`).join("");

    openModal(
      isEditCam ? window.CctvI18n.t("Редактировать камеру", "Edit camera") : window.CctvI18n.t("Добавить камеру", "Add camera"),
      `
      <form id="cam-form">
        <div class="form-row">
          <label>${window.CctvI18n.t("Название камеры", "Camera name")}
            <input type="text" name="name" value="${esc(cam ? cam.name : "")}" required />
          </label>
          <label>${window.CctvI18n.t("Регистратор", "Recorder")}
            <select name="recorder_id">${recOpts}</select>
          </label>
        </div>
        <label>${window.CctvI18n.t("Группа (опционально — выберите или введите новую)", "Group (optional — choose or type a new one)")}
          <div style="display:flex;gap:8px;align-items:center">
            <input type="text" name="group_name" id="cam-group-input" list="camera-groups-list" value="${esc(cam && cam.group_name ? cam.group_name : "")}" placeholder="${window.CctvI18n.t("Например: Склад, Улица, Периметр", "e.g. Warehouse, Street, Perimeter")}" />
            <button type="button" class="btn small" id="btn-new-cam-group" style="margin-top:4px;flex-shrink:0">${window.CctvI18n.t("+ Новая", "+ New")}</button>
          </div>
          <datalist id="camera-groups-list">${groupOptsHtml}</datalist>
        </label>
        <div class="form-row">
          <label>${window.CctvI18n.t("Номер канала", "Channel number")}
            <input type="number" name="channel" value="${cam ? cam.channel : 1}" min="1" max="128" required />
          </label>
          <label>${window.CctvI18n.t("Порядок сортировки", "Sort order")}
            <input type="number" name="sort_order" value="${cam ? cam.sort_order : 0}" />
          </label>
        </div>
        <label>${window.CctvI18n.t("RTSP-ссылка (основной поток HD)", "RTSP URL (HD main stream)")}
          <input type="text" name="rtsp_url" value="${esc(cam ? cam.rtsp_url : "")}" required />
        </label>
        <label>${window.CctvI18n.t("RTSP-ссылка (субпоток SD, опционально)", "RTSP URL (SD substream, optional)")}
          <input type="text" name="rtsp_sub_url" value="${esc(cam ? cam.rtsp_sub_url : "")}" />
        </label>
        <label class="perm-item">
          <input type="checkbox" name="enabled" ${!cam || cam.enabled ? "checked" : ""} />
          ${window.CctvI18n.t("Камера включена", "Camera enabled")}
        </label>
        <label class="perm-item">
          <input type="checkbox" name="show_clock" ${cam && cam.show_clock ? "checked" : ""} />
          ${window.CctvI18n.t("Показывать дату и время в углу видео", "Show date and time in video corner")}
        </label>
        <div class="modal-actions">
          <button type="button" class="btn" id="cancel-modal">${window.CctvI18n.t("Отмена", "Cancel")}</button>
          <button type="submit" class="btn primary">${window.CctvI18n.t("Сохранить", "Save")}</button>
        </div>
      </form>
      `,
      (body) => {
        body.querySelector("#cancel-modal").onclick = closeModal;
        const groupInput = body.querySelector("#cam-group-input");
        const newGroupBtn = body.querySelector("#btn-new-cam-group");
        if (newGroupBtn && groupInput) {
          newGroupBtn.onclick = () => {
            const g = prompt(window.CctvI18n.t("Название новой группы камер:", "New camera group name:"), groupInput.value || "");
            if (g !== null && g.trim()) {
              groupInput.value = g.trim();
            }
          };
        }
        body.querySelector("#cam-form").onsubmit = async (e) => {
          e.preventDefault();
          const fd = new FormData(e.target);
          const recVal = fd.get("recorder_id");
          const payload = {
            recorder_id: recVal ? Number(recVal) : null,
            group_name: String(fd.get("group_name") || "").trim(),
            name: fd.get("name"),
            channel: Number(fd.get("channel")) || 1,
            sort_order: Number(fd.get("sort_order")) || 0,
            rtsp_url: fd.get("rtsp_url"),
            rtsp_sub_url: fd.get("rtsp_sub_url") || "",
            enabled: fd.get("enabled") === "on",
            show_clock: fd.get("show_clock") === "on",
          };
          try {
            if (isEditCam) {
              await api(`/api/admin/cameras/${cam.id}`, { method: "PUT", body: JSON.stringify(payload) });
              showToast(window.CctvI18n.t("Камера обновлена", "Camera updated"));
            } else {
              await api("/api/admin/cameras", { method: "POST", body: JSON.stringify(payload) });
              showToast(window.CctvI18n.t("Камера добавлена", "Camera added"));
            }
            closeModal();
            await Promise.all([loadAdminData(), loadCameras()]);
            if (state.activeView === "live") renderAllLive();
          } catch (err) {
            alert(window.CctvI18n.error(err.message));
          }
        };
      }
    );
  }

  function buildCameraChecklistHtml(selectedViewIds, selectedArchIds, selectedDlIds) {
    const viewSet = new Set(selectedViewIds || []);
    const archSet = new Set(selectedArchIds || []);
    const dlSet = new Set(selectedDlIds || []);
    const groups = new Map();
    for (const cam of state.adminCameras) {
      const key = cam.recorder_name || window.CctvI18n.t("Отдельные камеры", "Standalone cameras");
      if (!groups.has(key)) {
        groups.set(key, {
          name: key,
          support: cam.archive_support || "none",
          cams: [],
        });
      }
      groups.get(key).cams.push(cam);
    }
    if (state.adminCameras.length === 0) {
      return `<p class="muted small-text">${window.CctvI18n.t("Сначала добавьте камеры, чтобы назначать права.", "Add cameras before assigning permissions.")}</p>`;
    }

    let html = `
      <div class="perm-matrix-master">
        <span class="perm-matrix-master-label">${window.CctvI18n.t("Общие права на все камеры", "Common permissions for all cameras")}</span>
        <div class="perm-matrix-cols">
          <label class="perm-pill-cb" title="${window.CctvI18n.t("Выбрать / снять просмотр для всех камер", "Select / clear viewing for all cameras")}">
            <input type="checkbox" class="master-view-cb" />
            <span>${window.CctvI18n.t("&#128065; Все просмотр", "&#128065; View all")}</span>
          </label>
          <label class="perm-pill-cb arch-pill" title="${window.CctvI18n.t("Выбрать / снять архив для всех камер", "Select / clear archive access for all cameras")}">
            <input type="checkbox" class="master-arch-cb" />
            <span>${window.CctvI18n.t("&#128339; Весь архив", "&#128339; All archives")}</span>
          </label>
          <label class="perm-pill-cb dl-pill" title="${window.CctvI18n.t("Выбрать / снять скачивание архива для всех камер", "Select / clear archive downloads for all cameras")}">
            <input type="checkbox" class="master-dl-cb" />
            <span>${window.CctvI18n.t("&#11015; Все скачивания", "&#11015; Download all")}</span>
          </label>
        </div>
      </div>
    `;

    for (const grp of groups.values()) {
      const recArchBadge =
        grp.support === "full"
          ? `<span class="badge cyan" style="font-size:10px;padding:1px 6px">${window.CctvI18n.t("Архив", "Archive")}</span>`
          : grp.support === "partial"
          ? `<span class="badge amber" style="font-size:10px;padding:1px 6px">${window.CctvI18n.t("Частично", "Partial")}</span>`
          : `<span class="badge gray" style="font-size:10px;padding:1px 6px">${window.CctvI18n.t("Только живой", "Live only")}</span>`;

      const rowsHtml = grp.cams
        .map((c) => {
          const isDl = dlSet.has(c.id);
          const isArch = archSet.has(c.id) || isDl;
          const isView = viewSet.has(c.id) || isArch;
          const noArch = c.archive_support !== "full" && c.archive_support !== "partial";
          return `
            <div class="perm-matrix-row" data-cam-id="${c.id}">
              <span class="perm-matrix-cam" title="${esc(c.name)}">${esc(c.name)}</span>
              <div class="perm-matrix-cols">
                <label class="perm-pill-cb">
                  <input type="checkbox" class="cam-perm-cb cam-view-cb" value="${c.id}" ${isView ? "checked" : ""} />
                  <span>${window.CctvI18n.t("Просмотр", "View")}</span>
                </label>
                <label class="perm-pill-cb arch-pill ${noArch ? "no-arch-hint" : ""}" title="${noArch ? window.CctvI18n.t("Регистратор пока не поддерживает открытый API архива", "The recorder does not currently expose an archive API") : window.CctvI18n.t("Доступ к архиву этой камеры", "Access this camera’s archive")}">
                  <input type="checkbox" class="cam-arch-cb" value="${c.id}" ${isArch ? "checked" : ""} />
                  <span>${window.CctvI18n.t("Архив", "Archive")}</span>
                </label>
                <label class="perm-pill-cb dl-pill ${noArch ? "no-arch-hint" : ""}" title="${noArch ? window.CctvI18n.t("Регистратор пока не поддерживает открытый API архива", "The recorder does not currently expose an archive API") : window.CctvI18n.t("Разрешить скачивание архива этой камеры", "Allow downloading this camera’s archive")}">
                  <input type="checkbox" class="cam-dl-cb" value="${c.id}" ${isDl ? "checked" : ""} />
                  <span>${window.CctvI18n.t("Скачивание", "Download")}</span>
                </label>
              </div>
            </div>
          `;
        })
        .join("");

      html += `
        <div class="perm-group">
          <div class="perm-group-header">
            <span style="display:inline-flex;align-items:center;gap:6px">${esc(grp.name)} ${recArchBadge}</span>
            <div class="perm-matrix-cols">
              <label class="perm-pill-cb">
                <input type="checkbox" class="grp-view-cb" />
                <span>${window.CctvI18n.t("Все просмотр", "View all")}</span>
              </label>
              <label class="perm-pill-cb arch-pill">
                <input type="checkbox" class="grp-arch-cb" />
                <span>${window.CctvI18n.t("Весь архив", "All archives")}</span>
              </label>
              <label class="perm-pill-cb dl-pill">
                <input type="checkbox" class="grp-dl-cb" />
                <span>${window.CctvI18n.t("Все скачивания", "Download all")}</span>
              </label>
            </div>
          </div>
          <div class="perm-matrix-list">${rowsHtml}</div>
        </div>
      `;
    }
    return html;
  }

  function wireChecklistGroupButtons(container, onAnyArchiveChecked, onAnyDownloadChecked) {
    const syncMasterAndGroups = () => {
      const allView = Array.from(container.querySelectorAll(".cam-view-cb"));
      const allArch = Array.from(container.querySelectorAll(".cam-arch-cb"));
      const allDl = Array.from(container.querySelectorAll(".cam-dl-cb"));

      const setTri = (cb, list) => {
        if (!cb || list.length === 0) return;
        const cnt = list.filter((x) => x.checked).length;
        cb.checked = cnt === list.length;
        cb.indeterminate = cnt > 0 && cnt < list.length;
      };

      setTri(container.querySelector(".master-view-cb"), allView);
      setTri(container.querySelector(".master-arch-cb"), allArch);
      setTri(container.querySelector(".master-dl-cb"), allDl);

      container.querySelectorAll(".perm-group").forEach((grp) => {
        setTri(grp.querySelector(".grp-view-cb"), Array.from(grp.querySelectorAll(".cam-view-cb")));
        setTri(grp.querySelector(".grp-arch-cb"), Array.from(grp.querySelectorAll(".cam-arch-cb")));
        setTri(grp.querySelector(".grp-dl-cb"), Array.from(grp.querySelectorAll(".cam-dl-cb")));
      });
    };

    const masterView = container.querySelector(".master-view-cb");
    const masterArch = container.querySelector(".master-arch-cb");
    const masterDl = container.querySelector(".master-dl-cb");
    if (masterView) {
      masterView.onchange = () => {
        const v = masterView.checked;
        container.querySelectorAll(".cam-view-cb").forEach((cb) => (cb.checked = v));
        if (!v) {
          container.querySelectorAll(".cam-arch-cb").forEach((cb) => (cb.checked = false));
          container.querySelectorAll(".cam-dl-cb").forEach((cb) => (cb.checked = false));
        }
        syncMasterAndGroups();
      };
    }
    if (masterArch) {
      masterArch.onchange = () => {
        const v = masterArch.checked;
        container.querySelectorAll(".cam-arch-cb").forEach((cb) => (cb.checked = v));
        if (v) {
          container.querySelectorAll(".cam-view-cb").forEach((cb) => (cb.checked = true));
          if (onAnyArchiveChecked) onAnyArchiveChecked();
        } else {
          container.querySelectorAll(".cam-dl-cb").forEach((cb) => (cb.checked = false));
        }
        syncMasterAndGroups();
      };
    }
    if (masterDl) {
      masterDl.onchange = () => {
        const v = masterDl.checked;
        container.querySelectorAll(".cam-dl-cb").forEach((cb) => (cb.checked = v));
        if (v) {
          container.querySelectorAll(".cam-arch-cb").forEach((cb) => (cb.checked = true));
          container.querySelectorAll(".cam-view-cb").forEach((cb) => (cb.checked = true));
          if (onAnyDownloadChecked) onAnyDownloadChecked();
        }
        syncMasterAndGroups();
      };
    }

    container.querySelectorAll(".perm-group").forEach((grp) => {
      const gv = grp.querySelector(".grp-view-cb");
      const ga = grp.querySelector(".grp-arch-cb");
      const gd = grp.querySelector(".grp-dl-cb");
      if (gv) {
        gv.onchange = () => {
          const v = gv.checked;
          grp.querySelectorAll(".cam-view-cb").forEach((cb) => (cb.checked = v));
          if (!v) {
            grp.querySelectorAll(".cam-arch-cb").forEach((cb) => (cb.checked = false));
            grp.querySelectorAll(".cam-dl-cb").forEach((cb) => (cb.checked = false));
          }
          syncMasterAndGroups();
        };
      }
      if (ga) {
        ga.onchange = () => {
          const v = ga.checked;
          grp.querySelectorAll(".cam-arch-cb").forEach((cb) => (cb.checked = v));
          if (v) {
            grp.querySelectorAll(".cam-view-cb").forEach((cb) => (cb.checked = true));
            if (onAnyArchiveChecked) onAnyArchiveChecked();
          } else {
            grp.querySelectorAll(".cam-dl-cb").forEach((cb) => (cb.checked = false));
          }
          syncMasterAndGroups();
        };
      }
      if (gd) {
        gd.onchange = () => {
          const v = gd.checked;
          grp.querySelectorAll(".cam-dl-cb").forEach((cb) => (cb.checked = v));
          if (v) {
            grp.querySelectorAll(".cam-arch-cb").forEach((cb) => (cb.checked = true));
            grp.querySelectorAll(".cam-view-cb").forEach((cb) => (cb.checked = true));
            if (onAnyDownloadChecked) onAnyDownloadChecked();
          }
          syncMasterAndGroups();
        };
      }
    });

    container.querySelectorAll(".perm-matrix-row").forEach((row) => {
      const vcb = row.querySelector(".cam-view-cb");
      const acb = row.querySelector(".cam-arch-cb");
      const dcb = row.querySelector(".cam-dl-cb");
      if (vcb && acb) {
        vcb.onchange = () => {
          if (!vcb.checked) {
            acb.checked = false;
            if (dcb) dcb.checked = false;
          }
          syncMasterAndGroups();
        };
        acb.onchange = () => {
          if (acb.checked) {
            vcb.checked = true;
            if (onAnyArchiveChecked) onAnyArchiveChecked();
          } else if (dcb) {
            dcb.checked = false;
          }
          syncMasterAndGroups();
        };
      }
      if (dcb && vcb && acb) {
        dcb.onchange = () => {
          if (dcb.checked) {
            acb.checked = true;
            vcb.checked = true;
            if (onAnyDownloadChecked) onAnyDownloadChecked();
          }
          syncMasterAndGroups();
        };
      }
    });

    syncMasterAndGroups();
  }

  const SESSION_TTL_OPTIONS = [
    [15, window.CctvI18n.t("15 минут", "15 minutes")],
    [30, window.CctvI18n.t("30 минут", "30 minutes")],
    [60, window.CctvI18n.t("1 час", "1 hour")],
    [240, window.CctvI18n.t("4 часа", "4 hours")],
    [480, window.CctvI18n.t("8 часов", "8 hours")],
    [720, window.CctvI18n.t("12 часов (смена)", "12 hours (shift)")],
    [1440, window.CctvI18n.t("24 часа", "24 hours")],
    [10080, window.CctvI18n.t("7 дней", "7 days")],
    [43200, window.CctvI18n.t("30 дней", "30 days")],
    [0, window.CctvI18n.t("Бессрочно (365 дней)", "No expiration (365 days)")],
  ];

  function formatTtlLabel(mins) {
    const val = mins === undefined || mins === null ? 10080 : Number(mins);
    const found = SESSION_TTL_OPTIONS.find(([m]) => m === val);
    return found ? found[1] : `${val} ${window.CctvI18n.t("мин.", "min.")}`;
  }

  function buildTtlOptionsHtml(selectedMins) {
    const val = selectedMins === undefined || selectedMins === null ? 10080 : Number(selectedMins);
    return SESSION_TTL_OPTIONS.map(
      ([m, lbl]) => `<option value="${m}" ${m === val ? "selected" : ""}>${lbl}</option>`
    ).join("");
  }

  // --- Roles (Presets) ---
  function renderAdminRoles() {
    const wrap = $("#roles-list");
    wrap.innerHTML = "";
    if (state.adminRoles.length === 0) {
      wrap.innerHTML = `<div class="muted">${window.CctvI18n.t("Ролей пока нет. Нажмите «+ Создать роль», чтобы настроить доступ к камерам, архиву и функциям.", "No roles yet. Click “+ Create role” to configure camera, archive and feature access.")}</div>`;
      return;
    }

    for (const r of state.adminRoles) {
      const renText =
        r.rename_mode === "global"
          ? window.CctvI18n.t("Имя: общее", "Name: shared")
          : r.rename_mode === "personal"
          ? window.CctvI18n.t("Имя: своё", "Name: personal")
          : window.CctvI18n.t("Без переименования", "No renaming");
      const archCount = Array.isArray(r.archive_camera_ids) ? r.archive_camera_ids.length : 0;
      const dlCount = Array.isArray(r.download_camera_ids) ? r.download_camera_ids.length : 0;
      const hasArch = Boolean(r.allow_archive);
      const card = document.createElement("div");
      card.className = `rec-card role-card-rich ${hasArch ? "has-archive" : ""}`;
      card.innerHTML = `
        <div class="rec-card-top">
          <h3>${esc(r.name)}</h3>
          <span class="badge blue">${r.camera_ids.length} ${window.CctvI18n.t("кам. ·", "cameras ·")} ${r.user_count} ${window.CctvI18n.t("польз.", "users")}</span>
        </div>
        ${r.description ? `<div class="muted small-text">${esc(r.description)}</div>` : ""}
        <div style="display:flex;gap:5px;flex-wrap:wrap">
          <span class="badge ${r.allow_hd ? "green" : "gray"}">${r.allow_hd ? window.CctvI18n.t("HD разрешён", "HD allowed") : window.CctvI18n.t("Только SD", "SD only")}</span>
          <span class="badge ${hasArch ? "cyan" : "gray"}">${hasArch ? `${window.CctvI18n.t("Архив:", "Archive:")} ${archCount} ${window.CctvI18n.t("кам.", "cameras")}` : window.CctvI18n.t("Без архива", "No archive")}</span>
          ${hasArch ? `<span class="badge ${r.allow_archive_download ? "green" : "gray"}">${r.allow_archive_download ? `${window.CctvI18n.t("Скачивание:", "Download:")} ${dlCount} ${window.CctvI18n.t("кам.", "cameras")}` : window.CctvI18n.t("Только просмотр", "View only")}</span>` : ""}
          ${r.allow_audit_log ? `<span class="badge purple">${window.CctvI18n.t("Журнал безопасности", "Audit log")}</span>` : ""}
          ${r.allow_server_stats ? `<span class="badge blue">${window.CctvI18n.t("Нагрузка сервера", "Server load")}</span>` : ""}
          <span class="badge ${r.rename_mode !== "none" ? "blue" : "gray"}">${renText}</span>
          <span class="badge ${r.allow_reorder ? "green" : "gray"}">${r.allow_reorder ? window.CctvI18n.t("Сетка: общая", "Grid: shared") : window.CctvI18n.t("Сетка: только у себя", "Grid: personal only")}</span>
          <span class="badge gray">${window.CctvI18n.t("Сессия:", "Session:")} ${formatTtlLabel(r.session_ttl_minutes)}</span>
        </div>
        <div class="rec-actions">
          <button class="btn small primary btn-edit">${window.CctvI18n.t("Изменить", "Edit")}</button>
          <button class="btn small danger btn-del">${window.CctvI18n.t("Удалить", "Delete")}</button>
        </div>
      `;
      card.querySelector(".btn-edit").onclick = () => openRoleModal(r);
      card.querySelector(".btn-del").onclick = async () => {
        if (!confirm(`${window.CctvI18n.t("Удалить роль «", "Delete role “")}${r.name}${window.CctvI18n.t("»? Пользователи с этой ролью перейдут на индивидуальные права.", "”? Users assigned to this role will switch to individual permissions.")}`)) return;
        try {
          await api(`/api/admin/roles/${r.id}`, { method: "DELETE" });
          showToast(window.CctvI18n.t("Роль удалена", "Role deleted"));
          loadAdminData();
        } catch (err) {
          alert(window.CctvI18n.error(err.message));
        }
      };
      wrap.appendChild(card);
    }
  }

  $("#btn-add-role").addEventListener("click", () => openRoleModal(null));

  const ROLE_PRESETS = [
    {
      id: "viewer_sd",
      label: window.CctvI18n.t("👁 Наблюдатель (SD)", "👁 Viewer (SD)"),
      name: window.CctvI18n.t("Наблюдатель (SD)", "Viewer (SD)"),
      description: window.CctvI18n.t("Только живой просмотр в SD, сетка только у себя, без архива", "SD live view only, personal grid, no archive"),
      allow_hd: false,
      allow_reorder: false,
      allow_fullscreen: true,
      allow_archive: false,
      allow_archive_download: false,
      allow_audit_log: false,
      allow_server_stats: false,
      rename_mode: "none",
      session_ttl_minutes: 480,
    },
    {
      id: "guard_arch",
      label: window.CctvI18n.t("🛡 Охрана (HD + Архив)", "🛡 Security (HD + Archive)"),
      name: window.CctvI18n.t("Охрана (HD + Архив)", "Security (HD + Archive)"),
      description: window.CctvI18n.t("Просмотр в HD и доступ к архиву без скачивания MP4, сетка только у себя", "HD view and archive access without MP4 downloads; personal grid"),
      allow_hd: true,
      allow_reorder: false,
      allow_fullscreen: true,
      allow_archive: true,
      allow_archive_download: false,
      allow_audit_log: false,
      allow_server_stats: false,
      rename_mode: "none",
      session_ttl_minutes: 720,
    },
    {
      id: "manager_full",
      label: window.CctvI18n.t("👔 Руководитель (Полный + MP4)", "👔 Manager (Full + MP4)"),
      name: window.CctvI18n.t("Руководитель (Полный + MP4)", "Manager (Full + MP4)"),
      description: window.CctvI18n.t("HD, просмотр и скачивание архива MP4, общая сетка, личные названия", "HD, archive and MP4 downloads, shared grid, personal names"),
      allow_hd: true,
      allow_reorder: true,
      allow_fullscreen: true,
      allow_archive: true,
      allow_archive_download: true,
      allow_audit_log: false,
      allow_server_stats: false,
      rename_mode: "personal",
      session_ttl_minutes: 0,
    },
    {
      id: "sec_auditor",
      label: window.CctvI18n.t("🔐 Служба безопасности (Аудит)", "🔐 Security Officer (Audit)"),
      name: window.CctvI18n.t("Служба безопасности (Аудит)", "Security Officer (Audit)"),
      description: window.CctvI18n.t("HD, просмотр и экспорт архива, доступ к журналу безопасности, нагрузке сервера и онлайн-активности (без изменения настроек)", "HD, archive & MP4 export, read-only access to security audit log, server load and online users"),
      allow_hd: true,
      allow_reorder: false,
      allow_fullscreen: true,
      allow_archive: true,
      allow_archive_download: true,
      allow_audit_log: true,
      allow_server_stats: true,
      rename_mode: "none",
      session_ttl_minutes: 720,
    },
    {
      id: "kiosk_post",
      label: window.CctvI18n.t("📺 Монитор / Пост", "📺 Monitor / Station"),
      name: window.CctvI18n.t("Монитор / Пост", "Monitor / Station"),
      description: window.CctvI18n.t("Непрерывный живой просмотр в HD, сетка только локально, бессрочная сессия", "Continuous HD live view, local grid only, non-expiring session"),
      allow_hd: true,
      allow_reorder: false,
      allow_fullscreen: true,
      allow_archive: false,
      allow_archive_download: false,
      allow_audit_log: false,
      allow_server_stats: false,
      rename_mode: "none",
      session_ttl_minutes: 0,
    },
  ];

  function openRoleModal(r) {
    const permsHtml = buildCameraChecklistHtml(
      r ? r.camera_ids : [],
      r ? r.archive_camera_ids : [],
      r ? r.download_camera_ids : []
    );
    const presetsHtml = ROLE_PRESETS.map(
      (p) => `<button type="button" class="btn small role-preset-btn" data-preset="${p.id}" title="${esc(p.description)}">${p.label}</button>`
    ).join("");
    openModal(
      r ? `${window.CctvI18n.t("Редактировать роль:", "Edit role:")} ${r.name}` : window.CctvI18n.t("Новая роль (группа доступа)", "New role (access group)"),
      `
      <form id="role-form">
        <div class="rbac-section-title" style="margin-top:0">${window.CctvI18n.t("Готовые профили", "Ready-made profiles")}</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:12px">
          ${presetsHtml}
        </div>
        <div class="form-row">
          <label>${window.CctvI18n.t("Название роли / группы", "Role / group name")}
            <input type="text" name="name" value="${esc(r ? r.name : "")}${window.CctvI18n.t("\" placeholder=\"Например: Охрана / Просмотр архива\" required /", "\" placeholder=\"Example: Security / Archive viewing\" required /")}>
          </label>
          <label>${window.CctvI18n.t("Описание (опционально)", "Description (optional)")}
            <input type="text" name="description" value="${esc(r ? r.description : "")}${window.CctvI18n.t("\" placeholder=\"Краткое описание прав\" /", "\" placeholder=\"Short description of permissions\" /")}>
          </label>
        </div>

        <div class="rbac-section-title">${window.CctvI18n.t("Права и возможности", "Permissions and features")}</div>
        <div class="perm-switch-grid">
          <label class="perm-switch-card">
            <span class="perm-switch-info">
              <span class="perm-switch-title">${window.CctvI18n.t("HD-поток (SD ↔ HD)", "HD stream (SD ↔ HD)")}</span>
              <span class="perm-switch-sub">${window.CctvI18n.t("Переключение качества видео", "Change video quality")}</span>
            </span>
            <span class="ui-switch">
              <input type="checkbox" name="allow_hd" ${!r || r.allow_hd ? "checked" : ""} />
              <span class="ui-switch-slider"></span>
            </span>
          </label>

          <label class="perm-switch-card">
            <span class="perm-switch-info">
              <span class="perm-switch-title">${window.CctvI18n.t("Управление общей сеткой", "Manage shared grid")}</span>
              <span class="perm-switch-sub">${window.CctvI18n.t("Если выкл — меняет сетку только локально у себя", "If off, grid changes are local only")}</span>
            </span>
            <span class="ui-switch">
              <input type="checkbox" name="allow_reorder" ${!r || r.allow_reorder ? "checked" : ""} />
              <span class="ui-switch-slider"></span>
            </span>
          </label>

          <label class="perm-switch-card">
            <span class="perm-switch-info">
              <span class="perm-switch-title">${window.CctvI18n.t("Полный экран", "Full screen")}</span>
              <span class="perm-switch-sub">${window.CctvI18n.t("Разворачивание и зум колесом", "Expand and scroll to zoom")}</span>
            </span>
            <span class="ui-switch">
              <input type="checkbox" name="allow_fullscreen" ${!r || r.allow_fullscreen ? "checked" : ""} />
              <span class="ui-switch-slider"></span>
            </span>
          </label>

          <label class="perm-switch-card accent-archive">
            <span class="perm-switch-info">
              <span class="perm-switch-title">${window.CctvI18n.t("&#128339; Доступ к архиву (общий)", "&#128339; Archive access (global)")}</span>
              <span class="perm-switch-sub">${window.CctvI18n.t("Открывает раздел «Архив» и таймлайн", "Enables the Archive tab and timeline")}</span>
            </span>
            <span class="ui-switch cyan">
              <input type="checkbox" name="allow_archive" id="role-allow-arch" ${r && r.allow_archive ? "checked" : ""} />
              <span class="ui-switch-slider"></span>
            </span>
          </label>

          <label class="perm-switch-card accent-archive" id="role-dl-card">
            <span class="perm-switch-info">
              <span class="perm-switch-title">${window.CctvI18n.t("&#11015; Скачивание записей (MP4)", "&#11015; Download recordings (MP4)")}</span>
              <span class="perm-switch-sub">${window.CctvI18n.t("Экспорт клипов (удаление запрещено всем)", "Export clips (no one can delete recordings)")}</span>
            </span>
            <span class="ui-switch cyan">
              <input type="checkbox" name="allow_archive_download" id="role-allow-arch-dl" ${r && r.allow_archive_download ? "checked" : ""} />
              <span class="ui-switch-slider"></span>
            </span>
          </label>

          <label class="perm-switch-card">
            <span class="perm-switch-info">
              <span class="perm-switch-title">${window.CctvI18n.t("🔐 Журнал безопасности (Аудит)", "🔐 Security Audit Log")}</span>
              <span class="perm-switch-sub">${window.CctvI18n.t("Просмотр входов, скачиваний и онлайна (без админ-правок)", "Read-only view of logins, downloads and online users")}</span>
            </span>
            <span class="ui-switch">
              <input type="checkbox" name="allow_audit_log" ${r && r.allow_audit_log ? "checked" : ""} />
              <span class="ui-switch-slider"></span>
            </span>
          </label>

          <label class="perm-switch-card">
            <span class="perm-switch-info">
              <span class="perm-switch-title">${window.CctvI18n.t("📊 Нагрузка на сервер (ЦП / ОЗУ / Сеть)", "📊 Server Load (CPU / RAM / Network)")}</span>
              <span class="perm-switch-sub">${window.CctvI18n.t("Показывает круговые индикаторы нагрузки в верхней панели", "Shows circular load gauges in the top bar")}</span>
            </span>
            <span class="ui-switch">
              <input type="checkbox" name="allow_server_stats" ${r && r.allow_server_stats ? "checked" : ""} />
              <span class="ui-switch-slider"></span>
            </span>
          </label>
        </div>

        <div class="form-row">
          <label style="margin-bottom:8px">${window.CctvI18n.t("Переименование камер", "Rename cameras")}
            <select name="rename_mode">
              <option value="none" ${!r || r.rename_mode === "none" ? "selected" : ""}>${window.CctvI18n.t("Запрещено", "Not allowed")}</option>
              <option value="personal" ${r && r.rename_mode === "personal" ? "selected" : ""}>${window.CctvI18n.t("Только для себя (личное имя)", "Only for me (personal name)")}</option>
              <option value="global" ${r && r.rename_mode === "global" ? "selected" : ""}>${window.CctvI18n.t("Общее название (для всех)", "Shared name (for everyone)")}</option>
            </select>
          </label>
          <label style="margin-bottom:8px">${window.CctvI18n.t("Время сессии", "Session duration")}
            <select name="session_ttl_minutes">${buildTtlOptionsHtml(r ? r.session_ttl_minutes : 10080)}</select>
          </label>
        </div>

        <div class="rbac-section-title">${window.CctvI18n.t("Камеры: Просмотр, Архив и Скачивание", "Cameras: View, Archive and Download")}</div>
        ${permsHtml}

        <div class="modal-actions">
          <button type="button" class="btn" id="cancel-modal">${window.CctvI18n.t("Отмена", "Cancel")}</button>
          <button type="submit" class="btn primary">${window.CctvI18n.t("Сохранить роль", "Save role")}</button>
        </div>
      </form>
      `,
      (body) => {
        body.querySelector("#cancel-modal").onclick = closeModal;
        const archCb = body.querySelector("#role-allow-arch");
        const dlCb = body.querySelector("#role-allow-arch-dl");
        const dlCard = body.querySelector("#role-dl-card");

        const syncArchUi = () => {
          dlCb.disabled = !archCb.checked;
          if (!archCb.checked) dlCb.checked = false;
          dlCard.style.opacity = archCb.checked ? "1" : "0.45";
        };
        archCb.onchange = syncArchUi;
        syncArchUi();

        // One-click role template presets
        body.querySelectorAll(".role-preset-btn").forEach((btn) => {
          btn.onclick = () => {
            const p = ROLE_PRESETS.find((x) => x.id === btn.dataset.preset);
            if (!p) return;
            const form = body.querySelector("#role-form");
            if (!r) {
              form.elements.name.value = p.name;
              form.elements.description.value = p.description;
            }
            form.elements.allow_hd.checked = p.allow_hd;
            form.elements.allow_reorder.checked = p.allow_reorder;
            form.elements.allow_fullscreen.checked = p.allow_fullscreen;
            archCb.checked = p.allow_archive;
            dlCb.checked = p.allow_archive_download;
            form.elements.allow_audit_log.checked = Boolean(p.allow_audit_log);
            form.elements.allow_server_stats.checked = Boolean(p.allow_server_stats);
            form.elements.rename_mode.value = p.rename_mode;
            form.elements.session_ttl_minutes.value = String(p.session_ttl_minutes);
            syncArchUi();
            showToast(`${window.CctvI18n.t("Применён профиль «", "Applied profile “")}${p.name}${window.CctvI18n.t("»", "”")}`);
          };
        });

        wireChecklistGroupButtons(
          body,
          () => {
            if (!archCb.checked) {
              archCb.checked = true;
              syncArchUi();
            }
          },
          () => {
            if (!archCb.checked || !dlCb.checked) {
              archCb.checked = true;
              syncArchUi();
              dlCb.checked = true;
            }
          }
        );

        body.querySelector("#role-form").onsubmit = async (e) => {
          e.preventDefault();
          const fd = new FormData(e.target);
          const camIds = Array.from(body.querySelectorAll(".cam-view-cb:checked")).map((cb) => Number(cb.value));
          const archIds = Array.from(body.querySelectorAll(".cam-arch-cb:checked")).map((cb) => Number(cb.value));
          const dlIds = Array.from(body.querySelectorAll(".cam-dl-cb:checked")).map((cb) => Number(cb.value));
          const payload = {
            name: fd.get("name"),
            description: fd.get("description") || "",
            allow_hd: fd.get("allow_hd") === "on",
            allow_reorder: fd.get("allow_reorder") === "on",
            allow_fullscreen: fd.get("allow_fullscreen") === "on",
            allow_archive: archCb.checked,
            allow_archive_download: archCb.checked && dlCb.checked,
            allow_audit_log: fd.get("allow_audit_log") === "on",
            allow_server_stats: fd.get("allow_server_stats") === "on",
            rename_mode: fd.get("rename_mode") || "none",
            session_ttl_minutes: Number(fd.get("session_ttl_minutes")),
            camera_ids: camIds,
            archive_camera_ids: archIds,
            download_camera_ids: dlIds,
          };
          try {
            if (r) {
              await api(`/api/admin/roles/${r.id}`, { method: "PUT", body: JSON.stringify(payload) });
              showToast(window.CctvI18n.t("Роль обновлена", "Role updated"));
            } else {
              await api("/api/admin/roles", { method: "POST", body: JSON.stringify(payload) });
              showToast(window.CctvI18n.t("Роль создана", "Role created"));
            }
            closeModal();
            loadAdminData();
          } catch (err) {
            alert(window.CctvI18n.error(err.message));
          }
        };
      },
      { wide: true }
    );
  }

  function renderAdminUsers() {
    const tbody = $("#users-tbody");
    tbody.innerHTML = "";

    for (const u of state.adminUsers) {
      const roleObj = u.custom_role_id ? state.adminRoles.find((r) => r.id === u.custom_role_id) : null;
      const roleArchCnt = roleObj && Array.isArray(roleObj.archive_camera_ids) ? roleObj.archive_camera_ids.length : 0;
      const userArchCnt = Array.isArray(u.archive_camera_ids) ? u.archive_camera_ids.length : 0;
      const totalDlCnt = new Set([
        ...((roleObj && Array.isArray(roleObj.download_camera_ids) ? roleObj.download_camera_ids : [])),
        ...(Array.isArray(u.download_camera_ids) ? u.download_camera_ids : []),
      ]).size;

      const accessText =
        u.role === "admin"
          ? window.CctvI18n.t("<span class=\"badge blue\">Все камеры + архив</span>", "<span class=\"badge blue\">All cameras + archive</span>")
          : roleObj
          ? `<span class="badge blue">${window.CctvI18n.t("Роль:", "Role:")} ${roleObj.camera_ids.length} ${window.CctvI18n.t("кам.", "cameras")}</span>${u.camera_ids.length ? ` <span class="badge gray">+${u.camera_ids.length} ${window.CctvI18n.t("доп.", "extra")}</span>` : ""}${roleArchCnt + userArchCnt > 0 ? ` <span class="badge cyan">${window.CctvI18n.t("Архив:", "Archive:")} ${new Set([...(roleObj.archive_camera_ids || []), ...(u.archive_camera_ids || [])]).size}</span>` : ""}${totalDlCnt > 0 ? ` <span class="badge green" title="${window.CctvI18n.t("Камеры с правом скачивания", "Cameras with download permission")}">⬇ ${totalDlCnt}</span>` : ""}`
          : `<span class="badge gray">${u.camera_ids.length} ${window.CctvI18n.t("из", "of")} ${state.adminCameras.length}</span>${userArchCnt > 0 ? ` <span class="badge cyan">${window.CctvI18n.t("Архив:", "Archive:")} ${userArchCnt}</span>` : ""}${totalDlCnt > 0 ? ` <span class="badge green" title="${window.CctvI18n.t("Камеры с правом скачивания", "Cameras with download permission")}">⬇ ${totalDlCnt}</span>` : ""}`;

      const effHd = u.role === "admin" || (roleObj ? roleObj.allow_hd : u.allow_hd);
      const effRen = u.role === "admin" ? "global" : roleObj ? roleObj.rename_mode : u.rename_mode;
      let effArch = false;
      let effDl = false;
      if (u.role === "admin") {
        effArch = true;
        effDl = true;
      } else if (u.archive_override !== null && u.archive_override !== undefined) {
        effArch = Number(u.archive_override) >= 1;
        effDl = Number(u.archive_override) >= 2;
      } else if (roleObj) {
        effArch = Boolean(roleObj.allow_archive);
        effDl = Boolean(roleObj.allow_archive && roleObj.allow_archive_download);
      } else {
        effArch = Boolean(u.allow_archive);
        effDl = Boolean(u.allow_archive && u.allow_archive_download);
      }

      const effAudit = u.role === "admin" || (roleObj ? Boolean(roleObj.allow_audit_log) : Boolean(u.allow_audit_log));
      const auditBadge = effAudit && u.role !== "admin" ? `<span class="badge purple">${window.CctvI18n.t("Аудит", "Audit")}</span>` : "";
      const effStats = u.role === "admin" || (roleObj ? Boolean(roleObj.allow_server_stats) : Boolean(u.allow_server_stats));
      const statsBadge = effStats && u.role !== "admin" ? `<span class="badge blue">${window.CctvI18n.t("Сервер", "Server")}</span>` : "";
      const hdBadge = effHd ? '<span class="badge green">HD</span>' : window.CctvI18n.t("<span class=\"badge gray\">Только SD</span>", "<span class=\"badge gray\">SD only</span>");
      const archBadge = effArch
        ? effDl
          ? window.CctvI18n.t("<span class=\"badge cyan\">Архив + MP4</span>", "<span class=\"badge cyan\">Archive + MP4</span>")
          : window.CctvI18n.t("<span class=\"badge cyan\">Архив (просм.)</span>", "<span class=\"badge cyan\">Archive (view)</span>")
        : "";
      const renBadge =
        effRen === "global"
          ? window.CctvI18n.t("<span class=\"badge blue\">Имя: общее</span>", "<span class=\"badge blue\">Name: shared</span>")
          : effRen === "personal"
          ? window.CctvI18n.t("<span class=\"badge green\">Имя: своё</span>", "<span class=\"badge green\">Name: personal</span>")
          : "";

      const roleCell =
        u.role === "admin"
          ? window.CctvI18n.t("<span class=\"badge blue\">Админ</span>", "<span class=\"badge blue\">Admin</span>")
          : roleObj
          ? `<span class="badge green">${esc(roleObj.name)}</span>`
          : window.CctvI18n.t("<span class=\"badge gray\">Индивидуальные</span>", "<span class=\"badge gray\">Individual</span>");

      const effTtl =
        u.role !== "admin" && roleObj
          ? (u.session_ttl_override !== null && u.session_ttl_override !== undefined
              ? u.session_ttl_override
              : roleObj.session_ttl_minutes)
          : u.session_ttl_minutes;
      const ttlBadge = `<span class="badge gray">${formatTtlLabel(effTtl)}</span>`;

      const fullName = [u.first_name, u.last_name].filter(Boolean).join(" ").trim();
      const isOnline = Boolean(u.is_online);
      const loginFull = fmtLocalDateTime(u.last_login_at, true);
      const seenFull = fmtLocalDateTime(u.last_seen_at, true);
      const tooltipParts = [];
      if (loginFull) tooltipParts.push(`${window.CctvI18n.t("Последний вход:", "Last login:")} ${loginFull}`);
      if (seenFull) tooltipParts.push(`${window.CctvI18n.t("Активность:", "Last active:")} ${seenFull}`);
      if (u.last_session_device || u.last_session_ip) {
        tooltipParts.push(`${window.CctvI18n.t("Устройство:", "Device:")} ${[u.last_session_device, u.last_session_ip].filter(Boolean).join(" · ")}`);
      }
      const sessCnt = Number(u.active_sessions_count || 0);
      const activityTip = tooltipParts.join("\n");
      const activitySub = isOnline
        ? (u.last_login_at
            ? `${window.CctvI18n.t("Вход:", "Login:")} ${fmtLocalDateTime(u.last_login_at)}`
            : window.CctvI18n.t("Сейчас активен", "Active now"))
        : (u.last_login_at
            ? `${window.CctvI18n.t("Вход:", "Login:")} ${fmtLocalDateTime(u.last_login_at)}`
            : u.last_seen_at
            ? `${window.CctvI18n.t("Был:", "Seen:")} ${fmtRelativeSeen(u.last_seen_at)}`
            : window.CctvI18n.t("Не заходил", "Never signed in"));
      const activityCell = `
        <div class="user-activity-cell" title="${esc(activityTip)}">
          <span class="user-online-pill ${isOnline ? "online" : "offline"}">
            <i class="u-dot"></i>${isOnline ? window.CctvI18n.t("Онлайн", "Online") : window.CctvI18n.t("Офлайн", "Offline")}
          </span>
          <span class="user-activity-sub">${esc(activitySub)}</span>
        </div>
      `;

      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td class="td-primary" data-label="${esc(window.CctvI18n.t("Логин", "Username"))}"><b>${esc(u.username)}</b></td>
        <td data-label="${esc(window.CctvI18n.t("Имя", "Name"))}">${fullName ? esc(fullName) : '<span class="muted">—</span>'}</td>
        <td data-label="${esc(window.CctvI18n.t("Роль", "Role"))}">${roleCell}</td>
        <td data-label="${esc(window.CctvI18n.t("Активность", "Activity"))}">${activityCell}</td>
        <td data-label="${esc(window.CctvI18n.t("Статус", "Status"))}"><div class="td-badges-wrap">${u.is_active ? window.CctvI18n.t("<span class=\"badge green\">Активен</span>", "<span class=\"badge green\">Active</span>") : window.CctvI18n.t("<span class=\"badge red\">Отключён</span>", "<span class=\"badge red\">Disabled</span>")} ${hdBadge} ${archBadge} ${auditBadge} ${statsBadge} ${renBadge} ${ttlBadge}</div></td>
        <td data-label="${esc(window.CctvI18n.t("Камеры", "Cameras"))}"><div class="td-badges-wrap">${accessText}</div></td>
        <td class="td-actions">
          <button class="btn small btn-sessions" title="${esc(window.CctvI18n.t("Посмотреть все активные устройства и выйти на конкретном", "View active devices and sign out of a specific device"))}">💻 ${window.CctvI18n.t("Устройства", "Devices")}${sessCnt > 0 ? ` (${sessCnt})` : ""}</button>
          <button class="btn small btn-edit">${window.CctvI18n.t("Права / Изменить", "Permissions / Edit")}</button>
          ${u.id !== state.user.id ? `<button class="btn small btn-revoke" title="${window.CctvI18n.t("Завершить все активные сессии пользователя", "Revoke all active sessions for this user")}">${window.CctvI18n.t("Выгнать", "Kick")}</button>` : ""}
          ${u.id !== state.user.id ? window.CctvI18n.t("<button class=\"btn small danger btn-del\">Удалить</button>", "<button class=\"btn small danger btn-del\">Delete</button>") : ""}
        </td>
      `;
      tr.querySelector(".btn-sessions").onclick = () => openUserSessionsModal(u.id, u.username, false);
      tr.querySelector(".btn-edit").onclick = () => openUserModal(u);
      const revBtn = tr.querySelector(".btn-revoke");
      if (revBtn) {
        revBtn.onclick = async () => {
          if (!confirm(`${window.CctvI18n.t("Завершить все сессии пользователя «", "Revoke all active sessions for “")}${u.username}${window.CctvI18n.t("»?", "”?")}`)) return;
          try {
            await api(`/api/admin/users/${u.id}/revoke-sessions`, { method: "POST" });
            showToast(window.CctvI18n.t("Сессии пользователя завершены", "User sessions revoked"));
            state.adminUsers = await api("/api/admin/users");
            renderAdminUsers();
          } catch (err) {
            alert(window.CctvI18n.error(err.message));
          }
        };
      }
      const delBtn = tr.querySelector(".btn-del");
      if (delBtn) {
        delBtn.onclick = async () => {
          if (!confirm(`${window.CctvI18n.t("Удалить пользователя «", "Delete user “")}${u.username}${window.CctvI18n.t("»?", "”?")}`)) return;
          try {
            await api(`/api/admin/users/${u.id}`, { method: "DELETE" });
            showToast(window.CctvI18n.t("Пользователь удалён", "User deleted"));
            loadAdminData();
          } catch (err) {
            alert(window.CctvI18n.error(err.message));
          }
        };
      }
      tbody.appendChild(tr);
    }
  }

  async function openUserSessionsModal(targetUserId, targetUsername, isSelfMode = false) {
    const title = isSelfMode
      ? window.CctvI18n.t("Мои активные устройства", "My active devices")
      : `${window.CctvI18n.t("Активные устройства:", "Active devices:")} ${targetUsername}`;
    openModal(
      title,
      `<div class="muted small-text" style="padding:18px 0;text-align:center">${window.CctvI18n.t("Загрузка списка устройств...", "Loading active devices...")}</div>`
    );

    async function refreshSessionsBody() {
      const modalBody = $("#modal-body");
      if (!modalBody) return;
      try {
        const url = isSelfMode ? "/api/me/sessions" : `/api/security/users/${targetUserId}/sessions`;
        const data = await api(url);
        const sessions = Array.isArray(data.sessions) ? data.sessions : [];
        const canRevoke = isSelfMode || Boolean(data.can_revoke);

        const iconFor = (dtype) => (dtype === "mobile" ? "📱" : dtype === "tablet" ? "📟" : "💻");
        let listHtml = "";
        if (sessions.length === 0) {
          listHtml = `<div class="muted small-text" style="padding:20px 0;text-align:center">${window.CctvI18n.t("Активных сессий нет (пользователь не входил или все сессии завершены)", "No active sessions found")}</div>`;
        } else {
          listHtml = `<div class="sessions-list">${sessions
            .map((s) => {
              const curBadge = s.is_current
                ? `<span class="badge blue">${window.CctvI18n.t("Текущее устройство", "This device")}</span>`
                : "";
              const onBadge = `<span class="user-online-pill ${s.is_online ? "online" : "offline"}"><i class="u-dot"></i>${s.is_online ? window.CctvI18n.t("Онлайн", "Online") : window.CctvI18n.t("Офлайн", "Offline")}</span>`;
              const streamBadge =
                Number(s.active_streams || 0) > 0
                  ? `<span class="badge cyan">📹 ${s.active_streams} ${window.CctvI18n.t("пот.", "str.")}</span>`
                  : "";
              const revokeBtn = canRevoke
                ? `<button type="button" class="btn small danger btn-revoke-one-sess" data-jti="${esc(s.jti)}" data-dev="${esc(s.device_label)}" data-ip="${esc(s.ip)}" data-current="${s.is_current ? "1" : "0"}">${window.CctvI18n.t("Выйти на этом устройстве", "Sign out this device")}</button>`
                : "";
              return `
                <div class="session-card ${s.is_current ? "is-current" : ""} ${s.is_online ? "is-online" : ""}" title="${esc(s.user_agent || "")}">
                  <div class="session-card-top">
                    <div class="session-dev-title">
                      <span class="session-dev-icon">${iconFor(s.device_type)}</span>
                      <span>${esc(s.device_label || window.CctvI18n.t("Браузер", "Browser"))}</span>
                      ${curBadge}
                      ${onBadge}
                      ${streamBadge}
                    </div>
                    ${revokeBtn}
                  </div>
                  <div class="session-meta-grid">
                    <div class="session-meta-item">IP: <b>${esc(s.ip || "—")}</b></div>
                    <div class="session-meta-item">${window.CctvI18n.t("Вход:", "Signed in:")} <b>${esc(fmtLocalDateTime(s.created_at, true) || "—")}</b></div>
                    <div class="session-meta-item">${window.CctvI18n.t("Активность:", "Last active:")} <b>${esc(s.is_online ? window.CctvI18n.t("сейчас", "now") : (fmtRelativeSeen(s.last_seen_at) || "—"))}</b></div>
                    <div class="session-meta-item">${window.CctvI18n.t("Истекает:", "Expires:")} <b>${esc(fmtLocalDateTime(s.expires_at, false) || "—")}</b></div>
                  </div>
                </div>
              `;
            })
            .join("")}</div>`;
        }

        const canKickOthersSelf = isSelfMode && sessions.length > 1;
        const canKickAllAdmin = !isSelfMode && canRevoke && sessions.length > 0 && Number(targetUserId) !== Number(state.user.id);
        modalBody.innerHTML = `
          <p class="muted small-text" style="margin:0 0 12px">
            ${window.CctvI18n.t(
              "Список устройств с активным входом. При выходе на конкретном устройстве его живые потоки и сессия завершатся мгновенно, не затрагивая остальные устройства.",
              "Active logged-in devices. Signing out a specific device disconnects its live streams and session immediately without affecting other devices."
            )}
          </p>
          ${listHtml}
          <div class="sessions-modal-footer">
            <span class="muted small-text">${window.CctvI18n.t("Всего устройств:", "Total devices:")} <b>${sessions.length}</b></span>
            <div style="display:flex;gap:8px;flex-wrap:wrap">
              <button type="button" class="btn small" id="btn-sess-refresh">↻ ${window.CctvI18n.t("Обновить", "Refresh")}</button>
              ${canKickOthersSelf ? `<button type="button" class="btn small danger" id="btn-sess-revoke-others">${window.CctvI18n.t("Выйти на остальных устройствах", "Sign out other devices")}</button>` : ""}
              ${canKickAllAdmin ? `<button type="button" class="btn small danger" id="btn-sess-revoke-all">${window.CctvI18n.t("Выгнать со всех устройств", "Sign out all devices")}</button>` : ""}
              <button type="button" class="btn small" id="btn-sess-close">${window.CctvI18n.t("Закрыть", "Close")}</button>
            </div>
          </div>
        `;

        const refBtn = modalBody.querySelector("#btn-sess-refresh");
        if (refBtn) refBtn.onclick = () => refreshSessionsBody();
        const closeBtn = modalBody.querySelector("#btn-sess-close");
        if (closeBtn) closeBtn.onclick = () => closeModal();

        modalBody.querySelectorAll(".btn-revoke-one-sess").forEach((btn) => {
          btn.onclick = async () => {
            const jti = btn.dataset.jti;
            const dev = btn.dataset.dev || "";
            const ip = btn.dataset.ip || "";
            const isCur = btn.dataset.current === "1";
            const msg = isCur
              ? window.CctvI18n.t("Завершить сессию на текущем устройстве? Потребуется повторный вход.", "Sign out of this current device? You will need to sign in again.")
              : `${window.CctvI18n.t("Выйти на устройстве «", "Sign out device “")}${dev}${ip ? ` (${ip})` : ""}${window.CctvI18n.t("»?", "”?")}`;
            if (!confirm(msg)) return;
            try {
              const ep = isSelfMode
                ? `/api/me/sessions/${encodeURIComponent(jti)}/revoke`
                : `/api/admin/users/${targetUserId}/sessions/${encodeURIComponent(jti)}/revoke`;
              const res = await api(ep, { method: "POST" });
              if (res && res.signed_out_current) {
                closeModal();
                showLogin();
                return;
              }
              showToast(window.CctvI18n.t("Устройство отключено", "Device signed out"));
              await refreshSessionsBody();
              if (state.user && state.user.role === "admin") {
                state.adminUsers = await api("/api/admin/users").catch(() => state.adminUsers);
                renderAdminUsers();
                if (!$("#admin-tab-security").classList.contains("hidden")) loadSecurityView("admin");
              }
            } catch (err) {
              alert(window.CctvI18n.error(err.message));
            }
          };
        });

        const revOthersBtn = modalBody.querySelector("#btn-sess-revoke-others");
        if (revOthersBtn) {
          revOthersBtn.onclick = async () => {
            if (!confirm(window.CctvI18n.t("Завершить сессии на всех остальных устройствах кроме текущего?", "Sign out of all other devices except this one?"))) return;
            try {
              await api("/api/me/sessions/revoke-others", { method: "POST" });
              showToast(window.CctvI18n.t("Остальные устройства отключены", "Other devices signed out"));
              await refreshSessionsBody();
            } catch (err) {
              alert(window.CctvI18n.error(err.message));
            }
          };
        }

        const revAllBtn = modalBody.querySelector("#btn-sess-revoke-all");
        if (revAllBtn) {
          revAllBtn.onclick = async () => {
            if (!confirm(`${window.CctvI18n.t("Завершить все сессии пользователя «", "Sign out all devices for “")}${targetUsername}${window.CctvI18n.t("»?", "”?")}`)) return;
            try {
              await api(`/api/admin/users/${targetUserId}/revoke-sessions`, { method: "POST" });
              showToast(window.CctvI18n.t("Все сессии пользователя завершены", "All user sessions revoked"));
              await refreshSessionsBody();
              state.adminUsers = await api("/api/admin/users").catch(() => state.adminUsers);
              renderAdminUsers();
              if (!$("#admin-tab-security").classList.contains("hidden")) loadSecurityView("admin");
            } catch (err) {
              alert(window.CctvI18n.error(err.message));
            }
          };
        }
      } catch (err) {
        modalBody.innerHTML = `<div class="error-msg">${esc(window.CctvI18n.error(err.message))}</div>`;
      }
    }

    await refreshSessionsBody();
  }

  const AUDIT_ACTION_LABELS = {
    initial_setup: ["Первичная настройка", "Initial setup"],
    setup_import: ["Восстановление бэкапа", "Setup backup import"],
    login_ok: ["Вход в систему", "Sign in"],
    login_fail: ["Неудачный вход", "Failed sign in"],
    login_locked: ["Блокировка перебора", "Brute-force lockout"],
    logout: ["Выход", "Sign out"],
    password_change: ["Смена пароля", "Password changed"],
    session_revoked: ["Выход с устройства", "Device signed out"],
    sessions_revoked: ["Сброс сессий", "Sessions revoked"],
    user_create: ["Создан пользователь", "User created"],
    user_update: ["Изменён пользователь", "User updated"],
    user_delete: ["Удалён пользователь", "User deleted"],
    recorder_create: ["Добавлен регистратор", "Recorder added"],
    recorder_update: ["Изменён регистратор", "Recorder updated"],
    recorder_delete: ["Удалён регистратор", "Recorder deleted"],
    camera_create: ["Добавлена камера", "Camera added"],
    camera_update: ["Изменена камера", "Camera updated"],
    camera_delete: ["Удалена камера", "Camera deleted"],
    role_create: ["Создана роль", "Role created"],
    role_update: ["Изменена роль", "Role updated"],
    role_delete: ["Удалена роль", "Role deleted"],
    network_discover: ["Поиск устройств в сети", "Network discovery"],
    streams_sync: ["Синхронизация потоков", "Streams synced"],
    archive_download: ["Скачивание архива", "Archive clip download"],
    archive_export: ["Пакетная выгрузка архива", "Batch archive export"],
    backup_export: ["Экспорт бэкапа", "Backup exported"],
    backup_import: ["Импорт бэкапа", "Backup imported"],
  };

  async function loadSecurityView(mode = "admin") {
    if (!state.user || !canViewAudit()) return;
    const isAud = mode === "auditor";
    const gridEl = $(isAud ? "#auditor-security-status-grid" : "#security-status-grid");
    const onlineEl = $(isAud ? "#auditor-sec-online-strip" : "#admin-sec-online-strip");
    const tbody = $(isAud ? "#auditor-audit-tbody" : "#audit-tbody");
    if (!gridEl || !tbody) return;
    try {
      const [sec, logs, onlineUsers] = await Promise.all([
        api("/api/admin/security-status"),
        api("/api/admin/audit-log?limit=150"),
        api("/api/security/online-users").catch(() => []),
      ]);
      const checks = [
        {
          title: window.CctvI18n.t("Шифрование HTTPS / WSS", "HTTPS / WSS Encryption"),
          ok: Boolean(sec.https_active && sec.https_enforced),
          badge: sec.https_active ? "TLS" : "HTTP",
          sub: sec.https_enforced
            ? window.CctvI18n.t("Весь трафик клиент-сервер шифруется, HTTP заблокирован", "All client-server traffic encrypted, HTTP redirected")
            : window.CctvI18n.t("Рекомендуется включить HTTPS_ENABLED=1", "Enable HTTPS_ENABLED=1"),
        },
        {
          title: window.CctvI18n.t("Cookie сессии", "Session Cookies"),
          ok: Boolean(sec.secure_cookies),
          badge: sec.secure_cookies ? "Secure + HttpOnly" : "HttpOnly",
          sub: window.CctvI18n.t("HMAC-SHA256 + SameSite=Lax + отзыв сессий", "HMAC-SHA256 + SameSite=Lax + revocation"),
        },
        {
          title: window.CctvI18n.t("Изоляция контейнера", "Container Isolation"),
          ok: Boolean(sec.non_root_runtime),
          badge: sec.non_root_runtime ? `uid=${sec.runtime_uid}` : "root",
          sub: sec.non_root_runtime
            ? window.CctvI18n.t("Приложение работает без прав root", "Running as unprivileged user")
            : window.CctvI18n.t("Запущено от root", "Running as root"),
        },
        {
          title: window.CctvI18n.t("CSP / CSRF / WS Origin", "CSP / CSRF / WS Origin"),
          ok: Boolean(sec.csp_enabled && sec.csrf_origin_guard && sec.ws_origin_guard),
          badge: window.CctvI18n.t("Активно", "Active"),
          sub: window.CctvI18n.t("script-src 'self', X-Frame-Options: DENY, Swagger скрыт", "script-src 'self', X-Frame-Options: DENY, Swagger hidden"),
        },
        {
          title: window.CctvI18n.t("Шифрование бэкапов", "Backup Encryption"),
          ok: Boolean(sec.encrypted_backups_supported !== false),
          badge: "PBKDF2 + Fernet",
          sub: window.CctvI18n.t("Доступна защита бэкапа паролем при выгрузке", "Password-protected backup export available"),
        },
        {
          title: window.CctvI18n.t("Ошибки входа (24ч)", "Failed Logins (24h)"),
          ok: Number(sec.fails_24h || 0) < 5 && Number(sec.active_lockouts || 0) === 0,
          badge: `${sec.fails_24h || 0}`,
          sub: `${window.CctvI18n.t("Блокировок сейчас:", "Active lockouts:")} ${sec.active_lockouts || 0}`,
        },
      ];
      gridEl.innerHTML = checks
        .map(
          (c) => `
          <div class="sec-check-card ${c.ok ? "ok" : "warn"}">
            <div class="sec-check-head">
              <span>${esc(c.title)}</span>
              <span class="badge ${c.ok ? "green" : "amber"}">${esc(c.badge)}</span>
            </div>
            <div class="sec-check-sub">${esc(c.sub)}</div>
          </div>`
        )
        .join("");

      if (onlineEl) {
        if (!onlineUsers || onlineUsers.length === 0) {
          onlineEl.innerHTML = `<span class="muted small-text">—</span>`;
        } else {
          onlineEl.innerHTML = onlineUsers
            .map((u) => {
              const on = Boolean(u.is_online);
              const full = [u.first_name, u.last_name].filter(Boolean).join(" ").trim();
              const sub = u.last_login_at
                ? `${window.CctvI18n.t("Вход:", "Login:")} ${fmtLocalDateTime(u.last_login_at)}`
                : window.CctvI18n.t("Не заходил", "Never");
              const devCnt = Number(u.active_sessions_count || 0);
              const devInfo = [u.last_session_device, u.last_session_ip].filter(Boolean).join(" · ");
              const tip = [full || u.username, sub, devInfo, window.CctvI18n.t("Нажмите, чтобы посмотреть устройства", "Click to inspect devices")].filter(Boolean).join(" — ");
              return `
                <button type="button" class="sec-online-chip ${on ? "online" : ""}" data-uid="${u.id}" data-uname="${esc(u.username)}" title="${esc(tip)}">
                  <span class="user-online-pill ${on ? "online" : "offline"}"><i class="u-dot"></i>${on ? window.CctvI18n.t("Онлайн", "Online") : window.CctvI18n.t("Офлайн", "Offline")}</span>
                  <b>${esc(u.username)}</b>
                  <span class="sec-dev-pill">💻 ${devCnt}</span>
                  <span class="muted">${esc(sub)}</span>
                </button>`;
            })
            .join("");
          onlineEl.querySelectorAll(".sec-online-chip[data-uid]").forEach((chip) => {
            chip.addEventListener("click", () => {
              openUserSessionsModal(Number(chip.dataset.uid), chip.dataset.uname || "", false);
            });
          });
        }
      }

      tbody.innerHTML = "";
      if (!logs || logs.length === 0) {
        tbody.innerHTML = `<tr><td colspan="7" class="muted" style="text-align:center">${window.CctvI18n.t("Событий пока нет", "No audit events yet")}</td></tr>`;
        return;
      }
      for (const ev of logs) {
        const pair = AUDIT_ACTION_LABELS[ev.action];
        const actLabel = pair ? window.CctvI18n.t(pair[0], pair[1]) : ev.action;
        const stCls = ev.status === "ok" ? "green" : ev.status === "denied" ? "amber" : "red";
        const stText =
          ev.status === "ok"
            ? "OK"
            : ev.status === "denied"
            ? window.CctvI18n.t("Блок", "Denied")
            : window.CctvI18n.t("Ошибка", "Fail");
        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td class="td-primary" data-label="${esc(window.CctvI18n.t("Время", "Time"))}" style="white-space:nowrap;font-variant-numeric:tabular-nums">${esc(fmtLocalDateTime(ev.ts, true))}</td>
          <td data-label="${esc(window.CctvI18n.t("Пользователь", "User"))}"><b>${ev.username ? esc(ev.username) : '<span class="muted">—</span>'}</b></td>
          <td data-label="IP" style="font-variant-numeric:tabular-nums">${esc(ev.ip || "—")}</td>
          <td data-label="${esc(window.CctvI18n.t("Событие", "Event"))}">${esc(actLabel)}</td>
          <td data-label="${esc(window.CctvI18n.t("Объект", "Target"))}">${esc(ev.target || "—")}</td>
          <td data-label="${esc(window.CctvI18n.t("Статус", "Status"))}"><span class="badge ${stCls}">${esc(stText)}</span></td>
          <td class="audit-detail-cell" data-label="${esc(window.CctvI18n.t("Детали", "Details"))}" title="${esc(ev.detail || "")}">${esc(ev.detail || "—")}</td>
        `;
        tbody.appendChild(tr);
      }
    } catch (err) {
      showToast(window.CctvI18n.error(err.message));
    }
  }

  const refreshSecBtn = $("#btn-refresh-security");
  if (refreshSecBtn) {
    refreshSecBtn.addEventListener("click", () => {
      loadSecurityView("admin");
      showToast(window.CctvI18n.t("Журнал безопасности обновлён", "Security log refreshed"));
    });
  }
  const refreshAudSecBtn = $("#btn-refresh-auditor-security");
  if (refreshAudSecBtn) {
    refreshAudSecBtn.addEventListener("click", () => {
      loadSecurityView("auditor");
      showToast(window.CctvI18n.t("Журнал безопасности обновлён", "Security log refreshed"));
    });
  }

  $("#btn-add-user").addEventListener("click", () => openUserModal(null));
  const refreshUsersBtn = $("#btn-refresh-users");
  if (refreshUsersBtn) {
    refreshUsersBtn.addEventListener("click", async () => {
      try {
        state.adminUsers = await api("/api/admin/users");
        renderAdminUsers();
        showToast(window.CctvI18n.t("Статусы пользователей обновлены", "User statuses refreshed"));
      } catch (err) {
        showToast(window.CctvI18n.error(err.message));
      }
    });
  }

  function openUserModal(u) {
    const permsHtml = buildCameraChecklistHtml(
      u ? u.camera_ids : [],
      u ? u.archive_camera_ids : [],
      u ? u.download_camera_ids : []
    );
    const selectedRoleId = u && u.custom_role_id ? String(u.custom_role_id) : "";
    const hasCustomRole = Boolean(selectedRoleId);

    // Visual Role Picker Cards
    const roleCardsHtml = [
      `
        <div class="role-pick-card ${!hasCustomRole ? "selected" : ""}" data-role-id="">
          <div class="role-pick-card-top">
            <span class="role-pick-name">${window.CctvI18n.t("Индивидуальные права", "Individual permissions")}</span>
            <span class="role-pick-check">&#10003;</span>
          </div>
          <div class="role-pick-desc">${window.CctvI18n.t("Настроить каждую камеру, HD и архив вручную", "Set camera-by-camera, HD and archive permissions manually")}</div>
          <div class="role-pick-pills"><span class="badge gray">${window.CctvI18n.t("Свой набор", "Custom")}</span></div>
        </div>
      `,
      ...state.adminRoles.map((r) => {
        const isSel = selectedRoleId === String(r.id);
        const aCnt = (r.archive_camera_ids || []).length;
        return `
          <div class="role-pick-card ${isSel ? "selected" : ""}" data-role-id="${r.id}">
            <div class="role-pick-card-top">
              <span class="role-pick-name">${esc(r.name)}</span>
              <span class="role-pick-check">&#10003;</span>
            </div>
            ${r.description ? `<div class="role-pick-desc">${esc(r.description)}</div>` : ""}
            <div class="role-pick-pills">
              <span class="badge blue">${r.camera_ids.length} ${window.CctvI18n.t("кам.", "cameras")}</span>
              <span class="badge ${r.allow_hd ? "green" : "gray"}">${r.allow_hd ? "HD" : "SD"}</span>
              ${r.allow_archive ? `<span class="badge cyan">${window.CctvI18n.t("Архив", "Archive")}${aCnt ? ` (${aCnt})` : ""}${r.allow_archive_download ? " + MP4" : ""}</span>` : `<span class="badge gray">${window.CctvI18n.t("Без архива", "No archive")}</span>`}
              ${r.allow_audit_log ? `<span class="badge purple">${window.CctvI18n.t("Аудит", "Audit")}</span>` : ""}
              ${r.allow_server_stats ? `<span class="badge blue">${window.CctvI18n.t("Сервер", "Server")}</span>` : ""}
            </div>
          </div>
        `;
      }),
    ].join("");

    const curOv = u && u.archive_override !== null && u.archive_override !== undefined ? String(u.archive_override) : "role";

    openModal(
      u ? `${window.CctvI18n.t("Пользователь:", "User:")} ${u.username}` : window.CctvI18n.t("Новый пользователь", "New user"),
      `
      <form id="user-form">
        <div class="form-row">
          <label>${window.CctvI18n.t("Логин", "Username")}
            <input type="text" name="username" value="${esc(u ? u.username : "")}" ${u ? "disabled" : "required"} minlength="2" />
          </label>
          <label>${window.CctvI18n.t("Тип доступа", "Access type")}
            <select name="role" id="user-role-sel">
              <option value="user" ${!u || u.role === "user" ? "selected" : ""}>${window.CctvI18n.t("Пользователь", "User")}</option>
              <option value="admin" ${u && u.role === "admin" ? "selected" : ""}>${window.CctvI18n.t("Администратор (полный доступ)", "Administrator (full access)")}</option>
            </select>
          </label>
        </div>
        <div class="form-row">
          <label>${window.CctvI18n.t("Имя", "First name")}
            <input type="text" name="first_name" value="${esc(u ? u.first_name || "" : "")}${window.CctvI18n.t("\" placeholder=\"Иван\" /", "\" placeholder=\"John\" /")}>
          </label>
          <label>${window.CctvI18n.t("Фамилия", "Last name")}
            <input type="text" name="last_name" value="${esc(u ? u.last_name || "" : "")}${window.CctvI18n.t("\" placeholder=\"Иванов\" /", "\" placeholder=\"Smith\" /")}>
          </label>
        </div>
        <div class="form-row">
          <label>${u ? window.CctvI18n.t("Новый пароль (пусто — не менять)", "New password (leave blank to keep current)") : window.CctvI18n.t("Пароль (мин. 6 символов)", "Password (at least 6 characters)")}
            ${renderPasswordWrap("password", `${u ? "" : "required"} minlength="6" maxlength="128" autocomplete="new-password"`)}
          </label>
          <label>${u ? window.CctvI18n.t("Повторите новый пароль", "Repeat new password") : window.CctvI18n.t("Повторите пароль", "Repeat password")}
            ${renderPasswordWrap("password_confirm", `${u ? "" : "required"} minlength="6" maxlength="128" autocomplete="new-password"`)}
          </label>
        </div>
        <label id="user-ttl-wrap">${window.CctvI18n.t("Время сессии", "Session duration")}
          <select name="session_ttl_minutes" id="user-ttl-sel">${buildTtlOptionsHtml(u ? u.session_ttl_minutes : 10080)}</select>
        </label>

        <label class="perm-switch-card" style="margin-bottom:10px">
          <span class="perm-switch-info">
            <span class="perm-switch-title">${window.CctvI18n.t("Учётная запись активна", "Account is active")}</span>
            <span class="perm-switch-sub">${window.CctvI18n.t("Выключите, чтобы временно заблокировать вход", "Turn off to temporarily block sign-in")}</span>
          </span>
          <span class="ui-switch">
            <input type="checkbox" name="is_active" ${!u || u.is_active ? "checked" : ""} />
            <span class="ui-switch-slider"></span>
          </span>
        </label>

        <div id="user-perms-section" class="${u && u.role === "admin" ? "hidden" : ""}">
          <div class="rbac-section-title">${window.CctvI18n.t("Группа доступа (Роль)", "Access group (role)")}</div>
          <input type="hidden" name="custom_role_id" id="user-custom-role-val" value="${esc(selectedRoleId)}" />
          <div class="role-picker-grid" id="user-role-picker">${roleCardsHtml}</div>

          <!-- Archive override when a Role is picked -->
          <div id="user-role-arch-override" class="${hasCustomRole ? "" : "hidden"}">
            <div class="rbac-section-title">${window.CctvI18n.t("Доступ к архиву (для этого пользователя)", "Archive access (for this user)")}</div>
            <div class="seg-pills" id="user-arch-ov-pills">
              <label class="seg-pill ${curOv === "role" ? "active" : ""}">
                <input type="radio" name="arch_ov" value="role" ${curOv === "role" ? "checked" : ""} />
                <span>${window.CctvI18n.t("Как в роли", "Inherit from role")}</span>
              </label>
              <label class="seg-pill ${curOv === "0" ? "active" : ""}">
                <input type="radio" name="arch_ov" value="0" ${curOv === "0" ? "checked" : ""} />
                <span>${window.CctvI18n.t("Запретить", "Deny")}</span>
              </label>
              <label class="seg-pill ${curOv === "1" ? "active" : ""}">
                <input type="radio" name="arch_ov" value="1" ${curOv === "1" ? "checked" : ""} />
                <span>${window.CctvI18n.t("Только просмотр", "View only")}</span>
              </label>
              <label class="seg-pill ${curOv === "2" ? "active" : ""}">
                <input type="radio" name="arch_ov" value="2" ${curOv === "2" ? "checked" : ""} />
                <span>${window.CctvI18n.t("Просмотр + MP4", "View + MP4")}</span>
              </label>
            </div>
          </div>

          <!-- Individual switches when no Role is picked -->
          <div id="user-individual-flags" class="${hasCustomRole ? "hidden" : ""}">
            <div class="rbac-section-title">${window.CctvI18n.t("Индивидуальные права", "Individual permissions")}</div>
            <div class="perm-switch-grid">
              <label class="perm-switch-card">
                <span class="perm-switch-info">
                  <span class="perm-switch-title">${window.CctvI18n.t("HD-поток (SD ↔ HD)", "HD stream (SD ↔ HD)")}</span>
                  <span class="perm-switch-sub">${window.CctvI18n.t("Переключение качества видео", "Change video quality")}</span>
                </span>
                <span class="ui-switch">
                  <input type="checkbox" name="allow_hd" ${!u || u.allow_hd ? "checked" : ""} />
                  <span class="ui-switch-slider"></span>
                </span>
              </label>

              <label class="perm-switch-card accent-archive">
                <span class="perm-switch-info">
                  <span class="perm-switch-title">${window.CctvI18n.t("&#128339; Доступ к архиву (общий)", "&#128339; Archive access (global)")}</span>
                  <span class="perm-switch-sub">${window.CctvI18n.t("Открывает раздел «Архив» и таймлайн", "Enables the Archive tab and timeline")}</span>
                </span>
                <span class="ui-switch cyan">
                  <input type="checkbox" name="allow_archive" id="user-allow-arch" ${u && u.allow_archive ? "checked" : ""} />
                  <span class="ui-switch-slider"></span>
                </span>
              </label>

              <label class="perm-switch-card accent-archive" id="user-dl-card">
                <span class="perm-switch-info">
                  <span class="perm-switch-title">${window.CctvI18n.t("&#11015; Скачивание записей (MP4)", "&#11015; Download recordings (MP4)")}</span>
                  <span class="perm-switch-sub">${window.CctvI18n.t("Без права удаления записей", "Cannot delete recordings")}</span>
                </span>
                <span class="ui-switch cyan">
                  <input type="checkbox" name="allow_archive_download" id="user-allow-arch-dl" ${u && u.allow_archive_download ? "checked" : ""} />
                  <span class="ui-switch-slider"></span>
                </span>
              </label>

              <label class="perm-switch-card">
                <span class="perm-switch-info">
                  <span class="perm-switch-title">${window.CctvI18n.t("🔐 Журнал безопасности (Аудит)", "🔐 Security Audit Log")}</span>
                  <span class="perm-switch-sub">${window.CctvI18n.t("Просмотр входов, скачиваний и онлайна (только чтение)", "Read-only view of logins, downloads and online users")}</span>
                </span>
                <span class="ui-switch">
                  <input type="checkbox" name="allow_audit_log" ${u && u.allow_audit_log ? "checked" : ""} />
                  <span class="ui-switch-slider"></span>
                </span>
              </label>

              <label class="perm-switch-card">
                <span class="perm-switch-info">
                  <span class="perm-switch-title">${window.CctvI18n.t("📊 Нагрузка на сервер (ЦП / ОЗУ / Сеть)", "📊 Server Load (CPU / RAM / Network)")}</span>
                  <span class="perm-switch-sub">${window.CctvI18n.t("Круговые индикаторы нагрузки в верхней панели", "Circular load gauges in the top bar")}</span>
                </span>
                <span class="ui-switch">
                  <input type="checkbox" name="allow_server_stats" ${u && u.allow_server_stats ? "checked" : ""} />
                  <span class="ui-switch-slider"></span>
                </span>
              </label>
            </div>

            <label style="margin-bottom:10px">${window.CctvI18n.t("Переименование камер", "Rename cameras")}
              <select name="rename_mode">
                <option value="none" ${!u || u.rename_mode === "none" ? "selected" : ""}>${window.CctvI18n.t("Запрещено", "Not allowed")}</option>
                <option value="personal" ${u && u.rename_mode === "personal" ? "selected" : ""}>${window.CctvI18n.t("Только для себя (личное имя)", "Only for me (personal name)")}</option>
                <option value="global" ${u && u.rename_mode === "global" ? "selected" : ""}>${window.CctvI18n.t("Общее название (для всех)", "Shared name (for everyone)")}</option>
              </select>
            </label>
          </div>

          <div class="rbac-section-title" id="user-cams-label">
            ${hasCustomRole ? window.CctvI18n.t("Дополнительные камеры (сверх выбранной роли)", "Additional cameras (beyond those in the selected role)") : window.CctvI18n.t("Камеры: Просмотр, Архив и Скачивание", "Cameras: View, Archive and Download")}
          </div>
          ${permsHtml}
        </div>

        <div class="modal-actions">
          <button type="button" class="btn" id="cancel-modal">${window.CctvI18n.t("Отмена", "Cancel")}</button>
          <button type="submit" class="btn primary">${window.CctvI18n.t("Сохранить", "Save")}</button>
        </div>
      </form>
      `,
      (body) => {
        body.querySelector("#cancel-modal").onclick = closeModal;
        wirePasswordEyes(body);
        const roleSel = body.querySelector("#user-role-sel");
        const permsSec = body.querySelector("#user-perms-section");
        const customRoleInput = body.querySelector("#user-custom-role-val");
        const indivFlags = body.querySelector("#user-individual-flags");
        const roleArchOv = body.querySelector("#user-role-arch-override");
        const camsLabel = body.querySelector("#user-cams-label");
        const ttlSel = body.querySelector("#user-ttl-sel");

        const userArchCb = body.querySelector("#user-allow-arch");
        const userDlCb = body.querySelector("#user-allow-arch-dl");
        const userDlCard = body.querySelector("#user-dl-card");

        const syncUserArchUi = () => {
          userDlCb.disabled = !userArchCb.checked;
          if (!userArchCb.checked) userDlCb.checked = false;
          userDlCard.style.opacity = userArchCb.checked ? "1" : "0.45";
        };
        userArchCb.onchange = syncUserArchUi;
        syncUserArchUi();

        let savedIndivTtl = u && u.session_ttl_minutes !== undefined && u.session_ttl_minutes !== null ? String(u.session_ttl_minutes) : "10080";
        let savedRoleTtlOv = u && u.session_ttl_override !== null && u.session_ttl_override !== undefined ? String(u.session_ttl_override) : "role";
        let prevHasRoleMode = Boolean(customRoleInput.value && roleSel.value !== "admin");

        const renderUserTtlOptions = (useRoleMode, roleObj) => {
          if (useRoleMode && roleObj) {
            const roleLabel = `${window.CctvI18n.t("Как в роли", "Inherit from role")} (${formatTtlLabel(roleObj.session_ttl_minutes)})`;
            ttlSel.innerHTML =
              `<option value="role">${esc(roleLabel)}</option>` +
              SESSION_TTL_OPTIONS.map(([m, lbl]) => `<option value="${m}">${lbl}</option>`).join("");
            ttlSel.value = savedRoleTtlOv;
          } else {
            ttlSel.innerHTML = buildTtlOptionsHtml(Number(savedIndivTtl));
            ttlSel.value = savedIndivTtl;
          }
        };

        ttlSel.addEventListener("change", () => {
          const isRoleMode = Boolean(customRoleInput.value && roleSel.value !== "admin");
          if (isRoleMode) savedRoleTtlOv = ttlSel.value;
          else savedIndivTtl = ttlSel.value;
        });

        const syncUserRoleVisibility = () => {
          const isAdminRole = roleSel.value === "admin";
          const picked = Boolean(customRoleInput.value);
          const isRoleMode = !isAdminRole && picked;
          const roleObj = isRoleMode ? state.adminRoles.find((r) => String(r.id) === String(customRoleInput.value)) : null;
          permsSec.classList.toggle("hidden", isAdminRole);
          indivFlags.classList.toggle("hidden", picked);
          roleArchOv.classList.toggle("hidden", !picked);
          camsLabel.textContent = picked
            ? window.CctvI18n.t("Дополнительные камеры (сверх выбранной роли)", "Additional cameras (beyond those in the selected role)")
            : window.CctvI18n.t("Камеры: Просмотр, Архив и Скачивание", "Cameras: View, Archive and Download");
          if (prevHasRoleMode !== isRoleMode || isRoleMode) {
            renderUserTtlOptions(isRoleMode, roleObj);
            prevHasRoleMode = isRoleMode;
          }
        };

        // Initialize TTL options on modal open
        {
          const initRoleObj = prevHasRoleMode ? state.adminRoles.find((r) => String(r.id) === String(customRoleInput.value)) : null;
          renderUserTtlOptions(prevHasRoleMode, initRoleObj);
        }

        body.querySelectorAll("#user-role-picker .role-pick-card").forEach((card) => {
          card.onclick = () => {
            body.querySelectorAll("#user-role-picker .role-pick-card").forEach((c) => c.classList.remove("selected"));
            card.classList.add("selected");
            customRoleInput.value = card.dataset.roleId || "";
            syncUserRoleVisibility();
          };
        });

        body.querySelectorAll("#user-arch-ov-pills .seg-pill").forEach((pill) => {
          pill.onclick = () => {
            body.querySelectorAll("#user-arch-ov-pills .seg-pill").forEach((p) => p.classList.remove("active"));
            pill.classList.add("active");
            pill.querySelector("input").checked = true;
          };
        });

        roleSel.onchange = syncUserRoleVisibility;

        wireChecklistGroupButtons(
          body,
          () => {
            if (!customRoleInput.value && !userArchCb.checked) {
              userArchCb.checked = true;
              syncUserArchUi();
            }
          },
          () => {
            if (!customRoleInput.value && (!userArchCb.checked || !userDlCb.checked)) {
              userArchCb.checked = true;
              syncUserArchUi();
              userDlCb.checked = true;
            }
          }
        );

        body.querySelector("#user-form").onsubmit = async (e) => {
          e.preventDefault();
          const fd = new FormData(e.target);
          const camIds = Array.from(body.querySelectorAll(".cam-view-cb:checked")).map((cb) => Number(cb.value));
          const archIds = Array.from(body.querySelectorAll(".cam-arch-cb:checked")).map((cb) => Number(cb.value));
          const dlIds = Array.from(body.querySelectorAll(".cam-dl-cb:checked")).map((cb) => Number(cb.value));
          const pass = String(fd.get("password") || "");
          const passConfirm = String(fd.get("password_confirm") || "");
          if ((!u || pass || passConfirm) && pass !== passConfirm) {
            alert(window.CctvI18n.t("Пароли не совпадают", "Passwords do not match"));
            return;
          }
          const customRoleVal = customRoleInput.value;
          const ovVal = fd.get("arch_ov") || "role";
          const archiveOverride = customRoleVal && ovVal !== "role" ? Number(ovVal) : null;
          const isRoleMode = fd.get("role") !== "admin" && Boolean(customRoleVal);
          const ttlRaw = ttlSel.value;
          const sessionTtlOverride = isRoleMode && ttlRaw !== "role" ? Number(ttlRaw) : null;
          const sessionTtlMinutes = isRoleMode ? Number(savedIndivTtl) : Number(ttlRaw);

          try {
            if (u) {
              const payload = {
                first_name: fd.get("first_name") || "",
                last_name: fd.get("last_name") || "",
                role: fd.get("role"),
                custom_role_id: customRoleVal ? Number(customRoleVal) : null,
                clear_custom_role: !customRoleVal,
                is_active: fd.get("is_active") === "on",
                allow_hd: fd.get("allow_hd") === "on",
                rename_mode: fd.get("rename_mode") || "none",
                allow_archive: userArchCb.checked,
                allow_archive_download: userArchCb.checked && userDlCb.checked,
                allow_audit_log: fd.get("allow_audit_log") === "on",
                allow_server_stats: fd.get("allow_server_stats") === "on",
                archive_override: archiveOverride,
                clear_archive_override: archiveOverride === null,
                session_ttl_minutes: sessionTtlMinutes,
                session_ttl_override: sessionTtlOverride,
                clear_session_ttl_override: sessionTtlOverride === null,
                camera_ids: camIds,
                archive_camera_ids: archIds,
                download_camera_ids: dlIds,
              };
              if (pass) payload.password = pass;
              await api(`/api/admin/users/${u.id}`, { method: "PUT", body: JSON.stringify(payload) });
              showToast(window.CctvI18n.t("Пользователь обновлён", "User updated"));
            } else {
              await api("/api/admin/users", {
                method: "POST",
                body: JSON.stringify({
                  username: fd.get("username"),
                  first_name: fd.get("first_name") || "",
                  last_name: fd.get("last_name") || "",
                  password: pass,
                  role: fd.get("role"),
                  custom_role_id: customRoleVal ? Number(customRoleVal) : null,
                  is_active: fd.get("is_active") === "on",
                  allow_hd: fd.get("allow_hd") === "on",
                  rename_mode: fd.get("rename_mode") || "none",
                  allow_archive: userArchCb.checked,
                  allow_archive_download: userArchCb.checked && userDlCb.checked,
                  allow_audit_log: fd.get("allow_audit_log") === "on",
                  allow_server_stats: fd.get("allow_server_stats") === "on",
                  archive_override: archiveOverride,
                  session_ttl_minutes: sessionTtlMinutes,
                  session_ttl_override: sessionTtlOverride,
                  camera_ids: camIds,
                  archive_camera_ids: archIds,
                  download_camera_ids: dlIds,
                }),
              });
              showToast(window.CctvI18n.t("Пользователь создан", "User created"));
            }
            closeModal();
            loadAdminData();
          } catch (err) {
            alert(window.CctvI18n.error(err.message));
          }
        };
      },
      { wide: true }
    );
  }

  bootstrap();
})();
