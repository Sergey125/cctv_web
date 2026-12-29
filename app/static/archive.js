(() => {
  const MONTH_NAMES = [
    window.CctvI18n.t("Январь", "January"), window.CctvI18n.t("Февраль", "February"), window.CctvI18n.t("Март", "March"), window.CctvI18n.t("Апрель", "April"), window.CctvI18n.t("Май", "May"), window.CctvI18n.t("Июнь", "June"),
    window.CctvI18n.t("Июль", "July"), window.CctvI18n.t("Август", "August"), window.CctvI18n.t("Сентябрь", "September"), window.CctvI18n.t("Октябрь", "October"), window.CctvI18n.t("Ноябрь", "November"), window.CctvI18n.t("Декабрь", "December"),
  ];

  const pad = (n) => String(Math.floor(n)).padStart(2, "0");

  function fmtDateISO(d) {
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  function fmtDisplayDate(dateStr) {
    const [y, m, d] = String(dateStr || "").split("-");
    if (!y || !m || !d) return window.CctvI18n.t("--.--.----", "--/--/----");
    return window.CctvI18n.t(`${d}.${m}.${y}`, `${d}/${m}/${y}`);
  }

  function secToHMS(sec) {
    sec = Math.max(0, Math.min(86399, Math.floor(sec)));
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    return `${pad(h)}:${pad(m)}:${pad(s)}`;
  }

  function hmsToSec(str) {
    const parts = String(str || "").split(":").map(Number);
    if (parts.length < 2 || parts.some(Number.isNaN)) return null;
    const h = parts[0] || 0;
    const m = parts[1] || 0;
    const s = parts[2] || 0;
    return Math.max(0, Math.min(86399, h * 3600 + m * 60 + s));
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  const arch = {
    user: null,
    cameras: [],
    selectedCamId: null,
    calYear: new Date().getFullYear(),
    calMonth: new Date().getMonth() + 1, // 1..12
    selectedDate: fmtDateISO(new Date()),
    daysCache: new Map(), // "camId:YYYY-M" -> Set<number>
    segments: [], // [{start, end, type}]
    zoom: 1, // 1 (24h), 4 (6h), 12 (2h)
    quality: "sub",
    speed: 1,
    segmentDuration: 300, // 5 min per stream chunk
    playStartSec: null, // seconds from midnight where current <video> stream begins
    mediaBaseOffset: 0, // buffered.start(0) offset (e.g. 0.5s on DevLine fMP4)
    currentSec: null,
    playSessionId: 0,
    abortCtrl: null,
    objectUrl: null,
    streamReaderDone: false,
    waitTimer: null,
    stallTimer: null,
    progressWatchdog: null,
    lastWatchdogCt: -1,
    lastWatchdogAt: 0,
    _tryRecoverBufferingStall: null,
    mseFallbackTimer: null,
    stallRetries: 0,
    lastProgressCt: -1,
    bgPauseTimer: null,
    bgResumeSec: null,
    bgResumeWasPlaying: false,
    draggingTl: false,
    // Digital zoom in fullscreen
    dz: 1,
    panX: 0,
    panY: 0,
    panning: false,
    panStartX: 0,
    panStartY: 0,
    activeExportJobId: null,
    autoDownloadedJobs: new Set(),
    // Frigate-style Events Rail (native recorder events + cached thumbnails)
    railTab: "timeline",
    events: [],
    eventsLoadedKey: "",
    eventsFilter: "all",
    eventsAbortCtrl: null,
    eventsRunToken: 0,
    eventsAnalyzing: false,
    activeEventKey: "",
    helpers: null,
    initialized: false,
  };

  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));

  function toast(msg) {
    if (arch.helpers && arch.helpers.showToast) arch.helpers.showToast(msg);
  }

  async function api(url, opts) {
    if (arch.helpers && arch.helpers.api) return arch.helpers.api(url, opts);
    const res = await fetch(url, { credentials: "same-origin", ...opts });
    const data = await res.json().catch(() => null);
    if (!res.ok) throw new Error((data && data.detail) || `HTTP ${res.status}`);
    return data;
  }

  function canHd() {
    return Boolean(arch.user && (arch.user.role === "admin" || arch.user.allow_hd));
  }

  function isArchiveCapable(cam) {
    return Boolean(cam && (cam.archive_support === "full" || cam.archive_support === "partial"));
  }

  function canDownloadCamera(cam) {
    if (!arch.user || !isArchiveCapable(cam)) return false;
    if (arch.user.role === "admin") return true;
    return Boolean(arch.user.allow_archive_download && cam.can_archive_download);
  }

  function getDownloadableCameras() {
    return (arch.cameras || []).filter((c) => canDownloadCamera(c));
  }

  function canDownloadAny() {
    return getDownloadableCameras().length > 0;
  }

  function syncExportButtons() {
    const anyDl = canDownloadAny();
    const batchBtn = $("#arch-btn-batch-export");
    if (batchBtn) batchBtn.classList.toggle("hidden", !anyDl);
    const dlBtn = $("#arch-btn-download");
    if (dlBtn) {
      const cam = getSelectedCam();
      dlBtn.classList.toggle("hidden", !(canDownloadCamera(cam) || anyDl));
    }
  }

  function getSelectedCam() {
    return arch.cameras.find((c) => c.id === arch.selectedCamId) || null;
  }

  function setOverlay(msg) {
    const el = $("#archive-overlay");
    if (!el) return;
    if (!msg) {
      el.classList.add("hidden");
    } else {
      el.textContent = msg;
      el.classList.remove("hidden");
    }
  }

  function clearPlaybackTimers() {
    if (arch.waitTimer) {
      clearTimeout(arch.waitTimer);
      arch.waitTimer = null;
    }
    if (arch.stallTimer) {
      clearTimeout(arch.stallTimer);
      arch.stallTimer = null;
    }
    if (arch.mseFallbackTimer) {
      clearTimeout(arch.mseFallbackTimer);
      arch.mseFallbackTimer = null;
    }
    if (arch.progressWatchdog) {
      clearInterval(arch.progressWatchdog);
      arch.progressWatchdog = null;
    }
  }

  function clearBgArchiveTimer() {
    if (arch.bgPauseTimer) {
      clearTimeout(arch.bgPauseTimer);
      arch.bgPauseTimer = null;
    }
  }

  function stopVideo(preserveBgState = false) {
    arch.playSessionId += 1;
    clearPlaybackTimers();
    if (!preserveBgState) {
      clearBgArchiveTimer();
      arch.bgResumeSec = null;
      arch.bgResumeWasPlaying = false;
    }
    if (arch.abortCtrl) {
      try { arch.abortCtrl.abort(); } catch {}
      arch.abortCtrl = null;
    }
    const video = $("#archive-video");
    if (video) {
      video.pause();
      video.removeAttribute("src");
      video.load();
    }
    if (arch.objectUrl) {
      try { URL.revokeObjectURL(arch.objectUrl); } catch {}
      arch.objectUrl = null;
    }
    arch.playStartSec = null;
    arch.mediaBaseOffset = 0;
    arch.streamReaderDone = false;
    arch.lastProgressCt = -1;
    updatePlayBtn();
  }

  function updatePlayBtn() {
    const video = $("#archive-video");
    const btn = $("#arch-btn-play");
    if (!btn || !video) return;
    btn.textContent = video.paused ? "▶" : "⏸";
  }

  function updateClockDisplay(sec) {
    const el = $("#archive-current-ts");
    const jump = $("#arch-jump-time");
    const osd = $("#archive-osd-clock");
    const cam = getSelectedCam();
    const showOsd = Boolean(cam && cam.show_clock);
    if (sec === null || sec === undefined) {
      if (el) el.textContent = `${fmtDisplayDate(arch.selectedDate)} --:--:--`;
      if (osd) osd.classList.add("hidden");
      return;
    }
    const hms = secToHMS(sec);
    const fullStr = `${fmtDisplayDate(arch.selectedDate)} ${hms}`;
    if (el) el.textContent = fullStr;
    const calMobLbl = $("#arch-mobile-cal-label");
    if (calMobLbl && arch.selectedDate) {
      const parts = String(arch.selectedDate).split("-");
      if (parts.length === 3) calMobLbl.textContent = `${parts[2]}.${parts[1]}`;
    }
    if (osd) {
      const vid = $("#archive-video");
      const hasVideo = Boolean(vid && vid.videoWidth > 0 && vid.readyState >= 2);
      if (showOsd && hasVideo) {
        const wasHidden = osd.classList.contains("hidden");
        osd.classList.remove("hidden");
        if (wasHidden || arch._lastOsdStamp !== fullStr) {
          arch._lastOsdStamp = fullStr;
          if (window.CctvOsd && typeof window.CctvOsd.update === "function") {
            window.CctvOsd.update(osd, fullStr, true);
          } else {
            osd.textContent = fullStr;
          }
        }
      } else {
        arch._lastOsdStamp = null;
        osd.classList.add("hidden");
      }
    }
    if (jump && document.activeElement !== jump) {
      jump.value = hms;
    }
    updatePlayheadPosition(sec);
  }

  // ---------- Sidebar Camera List ----------
  function renderArchiveSidebar() {
    syncExportButtons();
    const listEl = $("#archive-cam-list");
    if (!listEl) return;
    listEl.innerHTML = "";

    // Show cameras user has archive permission for
    const permitted = arch.cameras.filter((c) => arch.user && (arch.user.role === "admin" || c.can_archive));
    if (permitted.length === 0) {
      listEl.innerHTML = `<div class="muted small-text" style="padding:12px">${window.CctvI18n.t("Нет камер с правом просмотра архива.", "No cameras with permission to view archives.")}</div>`;
      return;
    }

    const rankSupport = (s) => (s === "full" ? 2 : s === "partial" ? 1 : 0);
    const groups = new Map();
    for (const cam of permitted) {
      const key = cam.recorder_name || window.CctvI18n.t("Отдельные камеры", "Standalone cameras");
      const camSup = cam.archive_support || "none";
      if (!groups.has(key)) {
        groups.set(key, {
          name: key,
          support: camSup,
          note: cam.archive_note || "",
          cams: [],
        });
      } else {
        const g = groups.get(key);
        if (rankSupport(camSup) > rankSupport(g.support)) {
          g.support = camSup;
          g.note = cam.archive_note || g.note;
        }
      }
      groups.get(key).cams.push(cam);
    }

    for (const grp of groups.values()) {
      const node = document.createElement("div");
      node.className = "sidebar-tree-group";

      const badgeHtml =
        grp.support === "full"
          ? `<span class="badge green" style="font-size:10px;padding:1px 6px" title="${esc(grp.note)}">${window.CctvI18n.t("Архив", "Archive")}</span>`
          : grp.support === "partial"
          ? `<span class="badge amber" style="font-size:10px;padding:1px 6px" title="${esc(grp.note)}">${window.CctvI18n.t("Частично", "Partial")}</span>`
          : `<span class="badge gray" style="font-size:10px;padding:1px 6px" title="${esc(grp.note || window.CctvI18n.t("Не поддерживается", "Not supported"))}">${window.CctvI18n.t("Нет", "No")}</span>`;

      const hdr = document.createElement("div");
      hdr.className = "sidebar-tree-header";
      hdr.title = grp.note || grp.name;
      hdr.innerHTML = `
        <span class="tree-name">${esc(grp.name)}</span>
        ${badgeHtml}
      `;
      node.appendChild(hdr);

      const children = document.createElement("div");
      children.className = "sidebar-tree-children";

      for (const cam of grp.cams) {
        const supported = cam.archive_support === "full" || cam.archive_support === "partial";
        const item = document.createElement("div");
        item.className = `arch-cam-item ${cam.id === arch.selectedCamId ? "active" : ""} ${!supported ? "unsupported" : ""}`;
        item.title = supported ? `${cam.recorder_name} — ${cam.name}` : cam.archive_note || window.CctvI18n.t("Регистратор не поддерживает архив", "Recorder does not support archives");
        item.innerHTML = `
          <span class="status-dot ${supported ? (cam.id === arch.selectedCamId ? "online" : "") : ""}"></span>
          <span class="cam-item-name">${esc(cam.name)}</span>
        `;
        if (supported) {
          item.addEventListener("click", () => {
            selectCamera(cam.id);
            if (window.innerWidth <= 760) {
              const sb = $("#archive-cam-sidebar");
              const bd = $("#mobile-sidebar-backdrop");
              if (sb) sb.classList.remove("mobile-open");
              if (bd) bd.classList.add("hidden");
            }
          });
        } else {
          item.addEventListener("click", () => toast(cam.archive_note || window.CctvI18n.t("Этот регистратор не поддерживает просмотр архива", "This recorder does not support archive playback")));
        }
        children.appendChild(item);
      }

      node.appendChild(children);
      listEl.appendChild(node);
    }
  }

  // ---------- Calendar ----------
  async function loadCalendarDays(camId, year, month) {
    const key = `${camId}:${year}-${month}`;
    if (arch.daysCache.has(key)) {
      renderCalendar();
      return arch.daysCache.get(key);
    }
    try {
      const res = await api(`/api/archive/${camId}/days?year=${year}&month=${month}`);
      const set = new Set((res && res.days) || []);
      arch.daysCache.set(key, set);
      renderCalendar();
      return set;
    } catch (err) {
      toast(window.CctvI18n.error(err.message));
      renderCalendar();
      return new Set();
    }
  }

  function renderCalendar() {
    const lbl = $("#arch-cal-month-label");
    const grid = $("#arch-cal-grid");
    if (!lbl || !grid) return;

    lbl.textContent = `${MONTH_NAMES[arch.calMonth - 1]} ${arch.calYear}`;
    grid.innerHTML = "";

    const key = `${arch.selectedCamId}:${arch.calYear}-${arch.calMonth}`;
    const recDays = arch.daysCache.get(key) || new Set();

    const firstDow = (new Date(arch.calYear, arch.calMonth - 1, 1).getDay() + 6) % 7; // Mon=0..Sun=6
    const daysInMonth = new Date(arch.calYear, arch.calMonth, 0).getDate();
    const todayIso = fmtDateISO(new Date());

    for (let i = 0; i < firstDow; i++) {
      const blank = document.createElement("span");
      grid.appendChild(blank);
    }

    for (let d = 1; d <= daysInMonth; d++) {
      const iso = `${arch.calYear}-${pad(arch.calMonth)}-${pad(d)}`;
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "arch-cal-day";
      if (recDays.has(d)) btn.classList.add("has-rec");
      if (iso === arch.selectedDate) btn.classList.add("selected");
      if (iso === todayIso) btn.classList.add("today");
      btn.textContent = String(d);
      btn.onclick = () => selectDate(iso);
      grid.appendChild(btn);
    }
  }

  // ---------- Frigate Vertical Timeline (23:59 at top -> 00:00 at bottom) ----------
  function trackHeightPx() {
    const scrollEl = $("#arch-timeline-scroll");
    const base = Math.max(480, scrollEl ? scrollEl.clientHeight : 600);
    // 24h -> ~960px (40px/hr), 6h -> ~2880px (120px/hr), 2h -> ~5760px (240px/hr)
    if (arch.zoom === 1) return Math.max(base, 960);
    if (arch.zoom === 4) return 2880;
    return 5760;
  }

  function secToY(sec, totalH) {
    const clamped = Math.max(0, Math.min(86400, sec));
    // Frigate order: newest (86400 = 24:00) at top (y=0), oldest (0 = 00:00) at bottom (y=totalH)
    return ((86400 - clamped) / 86400) * totalH;
  }

  function yToSec(y, totalH) {
    const ratio = Math.max(0, Math.min(1, y / totalH));
    return Math.round((1 - ratio) * 86399);
  }

  function renderTimeline() {
    const track = $("#arch-timeline-track");
    const ruler = $("#arch-tl-ruler");
    const bars = $("#arch-tl-bars");
    const summary = $("#arch-seg-summary");
    if (!track || !ruler || !bars) return;

    const totalH = trackHeightPx();
    track.style.height = `${totalH}px`;
    ruler.innerHTML = "";
    bars.innerHTML = "";

    // Tick interval based on zoom
    const stepMin = arch.zoom === 1 ? 60 : arch.zoom === 4 ? 15 : 5;
    for (let m = 0; m <= 1440; m += stepMin) {
      const sec = m * 60;
      const y = secToY(sec, totalH);
      const tick = document.createElement("div");
      const isMajor = m % 60 === 0;
      tick.className = `arch-tl-tick ${isMajor ? "major" : ""}`;
      tick.style.top = `${y}px`;
      if (m < 1440) {
        tick.textContent = `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
      }
      ruler.appendChild(tick);
    }

    // Render segments
    let totalRecSec = 0;
    for (const seg of arch.segments) {
      const yTop = secToY(seg.end, totalH);
      const yBot = secToY(seg.start, totalH);
      const h = Math.max(2, yBot - yTop);
      const isEv = seg.type === "motion" || seg.type === "alarm" || seg.type === "smart";
      const el = document.createElement("div");
      el.className = `arch-tl-seg ${isEv ? "motion" : "continuous"}`;
      el.style.top = `${yTop}px`;
      el.style.height = `${h}px`;
      bars.appendChild(el);
      if (!isEv) totalRecSec += seg.end - seg.start;
    }

    if (summary) {
      if (arch.segments.length === 0) {
        summary.textContent = window.CctvI18n.t("Нет записей", "No recordings");
      } else {
        const hrs = (totalRecSec / 3600).toFixed(1);
        summary.textContent = `${arch.segments.length} ${window.CctvI18n.t("фрагм.", "clips")}${totalRecSec > 0 ? ` · ~${hrs}${window.CctvI18n.t("ч", "h")}` : ""}`;
      }
    }

    if (arch.currentSec !== null) {
      updatePlayheadPosition(arch.currentSec);
    }
  }

  function updatePlayheadPosition(sec) {
    const track = $("#arch-timeline-track");
    const ph = $("#arch-tl-playhead");
    const tag = $("#arch-tl-playhead-tag");
    if (!track || !ph || !tag) return;
    if (sec === null || sec === undefined) {
      ph.classList.add("hidden");
      return;
    }
    const totalH = track.clientHeight || trackHeightPx();
    const y = secToY(sec, totalH);
    ph.style.top = `${y}px`;
    tag.textContent = secToHMS(sec);
    ph.classList.remove("hidden");
  }

  function scrollTimelineToSec(sec) {
    const scrollEl = $("#arch-timeline-scroll");
    const track = $("#arch-timeline-track");
    if (!scrollEl || !track || sec === null) return;
    const totalH = track.clientHeight || trackHeightPx();
    const y = secToY(sec, totalH);
    scrollEl.scrollTop = Math.max(0, y - scrollEl.clientHeight * 0.35);
  }

  // ---------- Load Camera / Date / Play ----------
  async function selectCamera(camId) {
    const cam = arch.cameras.find((c) => c.id === camId);
    if (!cam) return;
    arch.selectedCamId = cam.id;
    stopVideo();
    stopEventsAnalysis();
    arch.events = [];
    arch.eventsLoadedKey = "";
    arch.activeEventKey = "";
    if (arch.railTab === "events") {
      const listEl = $("#arch-ev-list");
      if (listEl) {
        listEl.innerHTML = `<div class="muted small-text" style="padding:16px;text-align:center">${window.CctvI18n.t("Загрузка событий...", "Loading events...")}</div>`;
      }
    }
    renderArchiveSidebar();

    $("#archive-cam-title").textContent = `${cam.recorder_name} — ${cam.name}`;
    const badge = $("#archive-cam-badge");
    badge.classList.remove("hidden", "green", "amber", "gray");
    if (cam.archive_support === "full") {
      badge.classList.add("green");
      badge.textContent =
        cam.archive_driver === "devline"
          ? window.CctvI18n.t("Линия MP4", "DevLine MP4")
          : cam.archive_driver === "altcam_longse"
          ? "AltCam H.264"
          : cam.archive_driver === "tantos_qv"
          ? "Tantos H.264"
          : cam.archive_driver.toUpperCase();
    } else {
      badge.classList.add("amber");
      badge.textContent = window.CctvI18n.t("Частично", "Partial");
    }

    // Quality selector (SD / HD) available on ALL archive cameras when user has HD permission
    // (DevLine defaults to native 0%-CPU SD substream; single-track NVRs default to lossless HD copy)
    const qGroup = $("#arch-quality-group");
    const fsQBtn = $("#arch-fs-q-btn");
    const showQuality = canHd();
    if (qGroup) qGroup.classList.toggle("hidden", !showQuality);
    if (fsQBtn) fsQBtn.classList.toggle("hidden", !showQuality);
    if (!canHd()) {
      arch.quality = "sub";
    } else if (cam.archive_driver === "devline") {
      if (arch.quality !== "main" && arch.quality !== "sub") arch.quality = "sub";
    } else {
      arch.quality = "main";
    }
    $$("#arch-quality-group button").forEach((b) =>
      b.classList.toggle("active", b.dataset.quality === arch.quality)
    );
    if (fsQBtn) {
      fsQBtn.textContent = arch.quality === "sub" ? "SD" : "HD";
      fsQBtn.classList.toggle("is-hd", arch.quality === "main");
    }

    // Download button gated by per-camera download permission (or any downloadable camera for batch export)
    syncExportButtons();

    setOverlay(window.CctvI18n.t("Загрузка архива...", "Loading archive..."));
    const initDate = arch.selectedDate;
    // Fetch calendar days and today's timeline IN PARALLEL so playback starts immediately
    const [days, initTl] = await Promise.all([
      loadCalendarDays(cam.id, arch.calYear, arch.calMonth),
      api(`/api/archive/${cam.id}/timeline?date=${initDate}`).catch(() => null),
    ]);
    if (arch.selectedCamId !== cam.id) return;

    const initSegs = (initTl && initTl.segments) || [];
    if (initSegs.length > 0) {
      arch.segments = initSegs;
      renderTimeline();
      onTimelineUpdatedForEvents();
      const lastSeg = arch.segments[arch.segments.length - 1];
      const startSec = Math.max(lastSeg.start, lastSeg.end - 120);
      scrollTimelineToSec(startSec);
      playFromSecond(startSec, "nearest");
      return;
    }

    // If selected date has no recordings, jump to the latest recorded day in this month
    const curD = Number(arch.selectedDate.split("-")[2]);
    const sameMonth =
      Number(arch.selectedDate.split("-")[0]) === arch.calYear &&
      Number(arch.selectedDate.split("-")[1]) === arch.calMonth;
    if ((!sameMonth || !days.has(curD)) && days.size > 0) {
      const latestDay = Math.max(...Array.from(days));
      arch.selectedDate = `${arch.calYear}-${pad(arch.calMonth)}-${pad(latestDay)}`;
      renderCalendar();
      await selectDate(arch.selectedDate);
    } else {
      arch.segments = [];
      arch.currentSec = null;
      renderTimeline();
      onTimelineUpdatedForEvents();
      updateClockDisplay(null);
      setOverlay(window.CctvI18n.t(`Записей за ${fmtDisplayDate(initDate)} нет`, `No recordings for ${fmtDisplayDate(initDate)}`));
    }
  }

  async function selectDate(isoDate) {
    arch.selectedDate = isoDate;
    const calMobLbl = $("#arch-mobile-cal-label");
    if (calMobLbl && isoDate) {
      const parts = String(isoDate).split("-");
      if (parts.length === 3) calMobLbl.textContent = `${parts[2]}.${parts[1]}`;
    }
    const calCard = document.querySelector(".arch-calendar-card");
    if (calCard && window.innerWidth <= 760) calCard.classList.remove("mob-cal-open");
    const [y, m] = isoDate.split("-").map(Number);
    if (y !== arch.calYear || m !== arch.calMonth) {
      arch.calYear = y;
      arch.calMonth = m;
      if (arch.selectedCamId) await loadCalendarDays(arch.selectedCamId, y, m);
    } else {
      renderCalendar();
    }

    if (!arch.selectedCamId) return;
    const reqCamId = arch.selectedCamId;
    stopVideo();
    stopEventsAnalysis();
    arch.segments = [];
    arch.events = [];
    arch.eventsLoadedKey = "";
    renderTimeline();
    updateEventsTabBadge();
    setOverlay(window.CctvI18n.t("Загрузка таймлайна...", "Loading timeline..."));

    try {
      const res = await api(`/api/archive/${reqCamId}/timeline?date=${isoDate}`);
      if (arch.selectedCamId !== reqCamId || arch.selectedDate !== isoDate) return;
      arch.segments = (res && res.segments) || [];
      renderTimeline();
      onTimelineUpdatedForEvents();

      if (arch.segments.length === 0) {
        arch.currentSec = null;
        updateClockDisplay(null);
        setOverlay(window.CctvI18n.t(`Записей за ${fmtDisplayDate(isoDate)} нет`, `No recordings for ${fmtDisplayDate(isoDate)}`));
        return;
      }

      // Jump to latest recording minus 2 minutes (Frigate UX)
      const lastSeg = arch.segments[arch.segments.length - 1];
      const startSec = Math.max(lastSeg.start, lastSeg.end - 120);
      scrollTimelineToSec(startSec);
      playFromSecond(startSec, "nearest");
    } catch (err) {
      setOverlay(window.CctvI18n.t("Ошибка загрузки таймлайна: ", "Could not load timeline: ") + window.CctvI18n.error(err.message));
    }
  }

  function getMergedRecordedIntervals() {
    if (!arch.segments || arch.segments.length === 0) return [];
    const sorted = arch.segments
      .map((s) => ({ start: Math.max(0, Number(s.start) || 0), end: Math.min(86400, Number(s.end) || 0) }))
      .filter((s) => s.end > s.start)
      .sort((a, b) => a.start - b.start);
    const merged = [];
    for (const s of sorted) {
      if (merged.length && s.start <= merged[merged.length - 1].end + 3) {
        merged[merged.length - 1].end = Math.max(merged[merged.length - 1].end, s.end);
      } else {
        merged.push({ start: s.start, end: s.end });
      }
    }
    return merged;
  }

  // Resolve a target second against recorded intervals:
  // mode = "forward" (skip empty gap ahead, endOfDay if none ahead)
  // mode = "backward" (skip empty gap backward to previous segment)
  // mode = "nearest" (prefer skipping forward first; only fall back to latest if past end of day)
  function resolveRecordedSecond(sec, mode = "forward") {
    const intervals = getMergedRecordedIntervals();
    if (!intervals.length) return { sec, jumped: false, endOfDay: false };
    for (const iv of intervals) {
      if (sec >= iv.start && sec < iv.end - 1) {
        return { sec, jumped: false, endOfDay: false, interval: iv };
      }
    }
    if (mode === "backward") {
      for (let i = intervals.length - 1; i >= 0; i--) {
        if (intervals[i].end <= sec) {
          return { sec: Math.max(intervals[i].start, intervals[i].end - 10), jumped: true, endOfDay: false, interval: intervals[i] };
        }
      }
      return { sec: intervals[0].start, jumped: true, endOfDay: false, interval: intervals[0] };
    }
    for (const iv of intervals) {
      if (iv.start >= sec) {
        return { sec: iv.start, jumped: true, endOfDay: false, interval: iv };
      }
    }
    if (mode === "nearest") {
      const last = intervals[intervals.length - 1];
      return { sec: Math.max(last.start, last.end - 30), jumped: true, endOfDay: false, interval: last };
    }
    return { sec: null, jumped: false, endOfDay: true };
  }

  function findIntervalContaining(sec) {
    const intervals = getMergedRecordedIntervals();
    for (const iv of intervals) {
      if (sec >= iv.start - 1 && sec <= iv.end + 1) return iv;
    }
    return null;
  }

  function findBytes(haystack, needle) {
    outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) {
        if (haystack[i + j] !== needle[j]) continue outer;
      }
      return i;
    }
    return -1;
  }

  function detectMp4Mime(buf) {
    const hex2 = (b) => b.toString(16).padStart(2, "0");
    let vCodec = "avc1.4d002a";
    const avccIdx = findBytes(buf, [0x61, 0x76, 0x63, 0x43]); // "avcC"
    const hvccIdx = avccIdx === -1 ? findBytes(buf, [0x68, 0x76, 0x63, 0x43]) : -1; // "hvcC"
    if (avccIdx !== -1 && avccIdx + 8 < buf.length) {
      const p = buf[avccIdx + 5];
      const c = buf[avccIdx + 6];
      const l = buf[avccIdx + 7];
      vCodec = `avc1.${hex2(p)}${hex2(c)}${hex2(l)}`;
    } else if (hvccIdx !== -1) {
      vCodec = "hvc1.1.6.L153.B0";
    }
    const MS = window.MediaSource || window.ManagedMediaSource;
    const hasAudio = findBytes(buf, [0x6d, 0x70, 0x34, 0x61]) !== -1; // "mp4a"
    if (hasAudio) {
      const withAudio = `video/mp4; codecs="${vCodec}, mp4a.40.2"`;
      if (MS && MS.isTypeSupported(withAudio)) return withAudio;
    }
    const videoOnly = `video/mp4; codecs="${vCodec}"`;
    if (MS && MS.isTypeSupported(videoOnly)) return videoOnly;
    return 'video/mp4; codecs="avc1.4d002a"';
  }

  function concatUint8(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  async function playFromSecond(sec, snapMode = "forward", emptyHops = 0) {
    const cam = getSelectedCam();
    const video = $("#archive-video");
    if (!cam || !video) return;

    let targetSec = Math.max(0, Math.min(86390, Math.floor(sec)));
    const mode = snapMode === true ? "nearest" : snapMode;
    if (mode && arch.segments.length > 0) {
      const resolved = resolveRecordedSecond(targetSec, mode);
      if (resolved.endOfDay) {
        stopVideo();
        arch.currentSec = targetSec;
        updateClockDisplay(targetSec);
        setOverlay(`${window.CctvI18n.t("После", "After")} ${secToHMS(targetSec)} ${window.CctvI18n.t("записей за этот день больше нет", "there are no more recordings for this day")}`);
        return;
      }
      if (resolved.jumped && resolved.sec !== null) {
        targetSec = resolved.sec;
        scrollTimelineToSec(targetSec);
        toast(`⏭ ${window.CctvI18n.t("Пропущена пустота →", "Skipped empty gap →")} ${secToHMS(targetSec)}`);
      }
    }

    stopVideo();
    const sessionId = arch.playSessionId;
    const ctrl = new AbortController();
    arch.abortCtrl = ctrl;

    arch.playStartSec = targetSec;
    arch.mediaBaseOffset = 0;
    arch.currentSec = targetSec;
    arch.streamReaderDone = false;
    arch.lastProgressCt = -1;
    if (emptyHops === 0) arch.stallRetries = 0;
    updateClockDisplay(targetSec);

    // Limit requested clip duration to the current recorded interval (+8s margin) so the NVR
    // doesn't scan across long empty gaps or over-read unneeded footage
    let reqDuration = arch.segmentDuration;
    if (arch.segments.length > 0) {
      const curIv = findIntervalContaining(targetSec);
      if (curIv && curIv.end > targetSec) {
        reqDuration = Math.max(30, Math.min(arch.segmentDuration, Math.ceil(curIv.end - targetSec) + 8));
      }
    }

    const startParam = `${arch.selectedDate}T${secToHMS(targetSec)}`;
    const q = canHd() ? arch.quality : "sub";
    const url = `/api/archive/${cam.id}/stream?start=${encodeURIComponent(startParam)}&duration=${reqDuration}&quality=${q}&_=${Date.now()}`;

    setOverlay(`${window.CctvI18n.t("Загрузка записи с", "Loading recording from")} ${secToHMS(targetSec)}...`);

    // Fallback to direct <video src> only if both MediaSource and iOS ManagedMediaSource are unavailable
    const MS = window.MediaSource || window.ManagedMediaSource;
    if (!MS) {
      video.src = url;
      video.playbackRate = arch.speed;
      video.load();
      video.play().catch(() => {});
      return;
    }

    try {
      const resp = await fetch(url, { credentials: "same-origin", signal: ctrl.signal });
      if (sessionId !== arch.playSessionId) return;
      if (!resp.ok || !resp.body) {
        setOverlay(`${window.CctvI18n.t("Ошибка загрузки записи (HTTP", "Could not load recording (HTTP")} ${resp.status})`);
        return;
      }

      const reader = resp.body.getReader();
      const readWithTimeout = (ms) =>
        new Promise((resolve, reject) => {
          const t = setTimeout(() => {
            try { ctrl.abort(); } catch {}
            const e = new Error("Stream read timeout");
            e.name = "StreamTimeoutError";
            reject(e);
          }, ms);
          reader.read().then(
            (res) => { clearTimeout(t); resolve(res); },
            (err) => { clearTimeout(t); reject(err); }
          );
        });
      let initBuf = new Uint8Array(0);
      let streamDone = false;

      // Read initial bytes until we have the moov/avcC or hvcC header (or stream ends)
      const hasCodecBox = (b) =>
        findBytes(b, [0x61, 0x76, 0x63, 0x43]) !== -1 || findBytes(b, [0x68, 0x76, 0x63, 0x43]) !== -1;
      while (initBuf.length < 512 || (!hasCodecBox(initBuf) && initBuf.length < 65536)) {
        const { value, done } = await readWithTimeout(15000);
        if (sessionId !== arch.playSessionId) {
          try { reader.cancel(); } catch {}
          return;
        }
        if (value && value.length) initBuf = concatUint8(initBuf, value);
        if (done) {
          streamDone = true;
          break;
        }
      }

      if (initBuf.length === 0) {
        if (emptyHops < 3 && arch.segments.length > 0) {
          const nextRes = resolveRecordedSecond(targetSec + 5, "forward");
          if (nextRes && nextRes.sec !== null && nextRes.sec > targetSec + 1) {
            playFromSecond(nextRes.sec, false, emptyHops + 1);
            return;
          }
        }
        setOverlay(`${window.CctvI18n.t("На", "At")} ${secToHMS(targetSec)} ${window.CctvI18n.t("записи нет — выберите синий участок на шкале", "there is no recording. Select a blue area on the timeline.")}`);
        return;
      }

      const mime = detectMp4Mime(initBuf);
      const ms = new MS();
      if (MS === window.ManagedMediaSource) {
        video.disableRemotePlayback = true;
      }
      const objUrl = URL.createObjectURL(ms);
      arch.objectUrl = objUrl;
      video.src = objUrl;

      await new Promise((resolve, reject) => {
        ms.addEventListener("sourceopen", resolve, { once: true });
        ms.addEventListener("error", reject, { once: true });
      });
      if (sessionId !== arch.playSessionId || ms.readyState !== "open") return;

      const sb = ms.addSourceBuffer(mime);
      const queue = [initBuf];
      let startedPlayback = false;
      let readerFinished = streamDone;
      arch.streamReaderDone = streamDone;
      let fellBackToNative = false;

      const fallbackToNativeVideo = () => {
        if (fellBackToNative || sessionId !== arch.playSessionId) return;
        fellBackToNative = true;
        try { ctrl.abort(); } catch {}
        if (arch.objectUrl) {
          try { URL.revokeObjectURL(arch.objectUrl); } catch {}
          arch.objectUrl = null;
        }
        arch.streamReaderDone = false;
        video.src = url;
        video.playbackRate = arch.speed;
        video.load();
        video.play().catch(() => {
          video.muted = true;
          const mb = $("#arch-btn-mute");
          if (mb) mb.textContent = "🔇";
          video.play().catch(() => {});
        });
      };

      sb.addEventListener("error", () => {
        if (sessionId === arch.playSessionId) {
          fallbackToNativeVideo();
        }
      });

      const tryFinish = () => {
        if (readerFinished && queue.length === 0 && !sb.updating && ms.readyState === "open") {
          try { ms.endOfStream(); } catch {}
        }
      };

      const pumpQueue = () => {
        if (fellBackToNative || sessionId !== arch.playSessionId || ms.readyState !== "open" || sb.updating) return;
        if (queue.length > 0) {
          // Batch queued chunks into one appendBuffer call (faster & fewer MSE stalls)
          let next;
          if (queue.length === 1) {
            next = queue.shift();
          } else {
            let total = 0;
            for (const c of queue) total += c.byteLength;
            next = new Uint8Array(total);
            let off = 0;
            while (queue.length) {
              const c = queue.shift();
              next.set(c, off);
              off += c.byteLength;
            }
          }
          try {
            sb.appendBuffer(next);
          } catch (err) {
            if (err && err.name === "QuotaExceededError" && sb.buffered.length > 0) {
              // Trim old buffer behind currentTime
              const removeEnd = Math.max(sb.buffered.start(0), video.currentTime - 10);
              if (removeEnd > sb.buffered.start(0) + 1) {
                queue.unshift(next);
                try { sb.remove(sb.buffered.start(0), removeEnd); } catch {}
              }
            } else if (!startedPlayback || sb.buffered.length === 0) {
              // Codec/container rejected before playback started -> switch cleanly to native demuxer
              fallbackToNativeVideo();
            } else if (readerFinished) {
              // Trailing metadata box (e.g. mfra) rejected at end of stream -> finish cleanly
              queue.length = 0;
              tryFinish();
            }
          }
        } else {
          tryFinish();
        }
      };

      const jumpOverBufferGap = () => {
        try {
          const b = sb.buffered;
          if (!b || b.length === 0) return false;
          const ct = video.currentTime;
          if (ct < b.start(0) - 0.05) {
            video.currentTime = b.start(0) + 0.02;
            return true;
          }
          for (let i = 0; i < b.length - 1; i++) {
            const gapStart = b.end(i);
            const gapEnd = b.start(i + 1);
            if (ct >= gapStart - 0.3 && ct < gapEnd) {
              video.currentTime = gapEnd + 0.02;
              if (video.paused === false) video.play().catch(() => {});
              return true;
            }
          }
        } catch {}
        return false;
      };

      sb.addEventListener("updateend", () => {
        if (fellBackToNative || sessionId !== arch.playSessionId) return;
        if (sb.buffered.length > 0) {
          const bStart = sb.buffered.start(0);
          if (!startedPlayback) {
            arch.mediaBaseOffset = bStart;
            if (video.currentTime < bStart) {
              video.currentTime = bStart + 0.01;
            }
            startedPlayback = true;
            video.playbackRate = arch.speed;
            video.play().catch(() => {
              // Retry muted if browser autoplay policy blocked unmuted playback
              video.muted = true;
              const mb = $("#arch-btn-mute");
              if (mb) mb.textContent = "🔇";
              video.play().catch(() => {});
            });
            // Keep overlay until an actual video frame renders; if MSE stalls with 0 decoded frames,
            // fall back automatically to native <video src> demuxer.
            if (video.readyState >= 2 && video.videoWidth > 0) {
              setOverlay(null);
            } else {
              arch.mseFallbackTimer = setTimeout(() => {
                arch.mseFallbackTimer = null;
                if (sessionId !== arch.playSessionId) return;
                const q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
                const noFrames = video.videoWidth === 0 || (q && q.totalVideoFrames === 0 && video.readyState < 3);
                if (noFrames && video.readyState < 3) {
                  fallbackToNativeVideo();
                }
              }, 3500);
            }
          } else if (jumpOverBufferGap()) {
            // Skipped across PTS gap between adjacent NVR clips
          } else if (!sb.updating && video.currentTime - bStart > 35) {
            // Drop already-watched media aggressively to keep browser memory lean
            try { sb.remove(bStart, video.currentTime - 15); return; } catch {}
          }
        }
        pumpQueue();
      });

      pumpQueue();

      while (!readerFinished && !fellBackToNative) {
        const { value, done } = await readWithTimeout(20000);
        if (sessionId !== arch.playSessionId || fellBackToNative) {
          try { reader.cancel(); } catch {}
          return;
        }
        if (value && value.length) {
          // Backpressure: cap ahead buffer to ~18s (game-like on-demand streaming) so we don't
          // waste RAM, ffmpeg CPU, or NVR bandwidth buffering far ahead of the playhead.
          const aheadSec = () => {
            try {
              if (!sb.buffered.length) return 0;
              return sb.buffered.end(sb.buffered.length - 1) - video.currentTime;
            } catch { return 0; }
          };
          while (
            sessionId === arch.playSessionId &&
            !fellBackToNative &&
            (queue.length > 48 || (startedPlayback && aheadSec() > 18))
          ) {
            await new Promise((r) => setTimeout(r, 150));
          }
          if (sessionId !== arch.playSessionId || fellBackToNative) return;
          queue.push(value);
          pumpQueue();
        }
        if (done) {
          readerFinished = true;
          arch.streamReaderDone = true;
          tryFinish();
        }
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (err && err.name === "StreamTimeoutError") {
        if (sessionId === arch.playSessionId && typeof arch._tryRecoverBufferingStall === "function") {
          arch._tryRecoverBufferingStall();
        }
        return;
      }
      if (sessionId === arch.playSessionId) {
        setOverlay(window.CctvI18n.t("Ошибка воспроизведения архива: ", "Archive playback failed: ") + (err ? window.CctvI18n.error(err.message) : ""));
      }
    }
  }

  function seekRelative(deltaSec) {
    if (arch.currentSec === null) return;
    const video = $("#archive-video");
    const targetSec = Math.max(0, Math.min(86390, Math.floor(arch.currentSec + deltaSec)));
    const snapDir = deltaSec < 0 ? "backward" : "forward";

    // Only do instant in-buffer seek if targetSec is actually inside a recorded interval (don't seek into empty gap)
    const targetInsideRec = arch.segments.length === 0 || Boolean(findIntervalContaining(targetSec));
    if (
      targetInsideRec &&
      video &&
      arch.playStartSec !== null &&
      video.buffered &&
      video.buffered.length > 0
    ) {
      const rel = targetSec - arch.playStartSec + (arch.mediaBaseOffset || 0);
      const bStart = video.buffered.start(0);
      const bEnd = video.buffered.end(video.buffered.length - 1);
      if (rel >= bStart && rel <= bEnd - 0.5) {
        video.currentTime = rel;
        arch.currentSec = targetSec;
        updateClockDisplay(targetSec);
        return;
      }
    }
    playFromSecond(targetSec, snapDir);
  }

  // ---------- Frigate-Style Recorder Events Feed & Thumbnail Cache ----------
  const EV_TYPE_META = {
    smart: { icon: "🎯", ru: "Смарт", en: "Smart", cls: "cat-smart" },
    alarm: { icon: "🔔", ru: "Тревога", en: "Alarm", cls: "cat-alarm" },
    motion: { icon: "⚡", ru: "Движение", en: "Motion", cls: "cat-motion" },
    recording: { icon: "🎬", ru: "Запись", en: "Recording", cls: "cat-recording" },
  };

  function fmtEventDuration(sec) {
    const s = Math.max(1, Math.round(sec));
    if (s >= 60) {
      const m = Math.floor(s / 60);
      const rem = s % 60;
      return rem > 0 ? `${m}${window.CctvI18n.t("м", "m")} ${rem}${window.CctvI18n.t("с", "s")}` : `${m}${window.CctvI18n.t("м", "m")}`;
    }
    return `${s}${window.CctvI18n.t("с", "s")}`;
  }

  function fmtEventRelative(dateIso, startSec) {
    const [y, m, d] = String(dateIso || "").split("-").map(Number);
    if (!y || !m || !d) return "";
    const evDate = new Date(y, m - 1, d, Math.floor(startSec / 3600), Math.floor((startSec % 3600) / 60), startSec % 60);
    const diffSec = Math.floor((Date.now() - evDate.getTime()) / 1000);
    if (diffSec >= 0 && diffSec < 60) return window.CctvI18n.t("только что", "just now");
    if (diffSec >= 60 && diffSec < 3600) return `${Math.floor(diffSec / 60)} ${window.CctvI18n.t("мин назад", "m ago")}`;
    if (diffSec >= 3600 && diffSec < 86400 && dateIso === fmtDateISO(new Date())) {
      return `${Math.floor(diffSec / 3600)} ${window.CctvI18n.t("ч назад", "h ago")}`;
    }
    return window.CctvI18n.t(`${pad(d)}.${pad(m)}`, `${pad(d)}/${pad(m)}`);
  }

  function stopEventsAnalysis() {
    arch.eventsRunToken += 1;
    arch.eventsAnalyzing = false;
    if (arch.eventsAbortCtrl) {
      try { arch.eventsAbortCtrl.abort(); } catch {}
      arch.eventsAbortCtrl = null;
    }
    const prog = $("#arch-ev-progress");
    if (prog) prog.classList.add("hidden");
  }

  function estimateEventsCountFromSegments() {
    if (arch.events && arch.events.length > 0 && arch.eventsLoadedKey === `${arch.selectedCamId}:${arch.selectedDate}`) {
      return arch.events.length;
    }
    const nativeEv = (arch.segments || []).filter((s) => s.type === "motion" || s.type === "alarm" || s.type === "smart");
    const src = nativeEv.length ? nativeEv : (arch.segments || []).filter((s) => (s.end - s.start) <= 600);
    return src.length;
  }

  function updateEventsTabBadge() {
    const badge = $("#arch-events-count");
    const navBtns = $("#arch-ev-nav-btns");
    const cnt = estimateEventsCountFromSegments();
    if (badge) {
      badge.textContent = String(cnt);
      badge.classList.toggle("hidden", cnt === 0);
    }
    if (navBtns) {
      navBtns.classList.toggle("hidden", cnt === 0);
    }
  }

  function onTimelineUpdatedForEvents() {
    arch.events = [];
    arch.eventsLoadedKey = "";
    stopEventsAnalysis();
    updateEventsTabBadge();
    if (arch.railTab === "events") {
      loadDayEvents(12);
    }
  }

  function switchRailTab(tab) {
    arch.railTab = tab === "events" ? "events" : "timeline";
    $$("#arch-rail-tabs .arch-rail-tab").forEach((b) =>
      b.classList.toggle("active", b.dataset.railTab === arch.railTab)
    );
    const tlPanel = $("#arch-rail-timeline");
    const evPanel = $("#arch-rail-events");
    if (tlPanel) tlPanel.classList.toggle("hidden", arch.railTab !== "timeline");
    if (evPanel) evPanel.classList.toggle("hidden", arch.railTab !== "events");

    if (arch.railTab === "events") {
      const key = `${arch.selectedCamId}:${arch.selectedDate}`;
      if (arch.selectedCamId && arch.eventsLoadedKey !== key) {
        loadDayEvents(12);
      } else {
        renderEventsPanel();
      }
    } else {
      stopEventsAnalysis();
      if (arch.currentSec !== null) scrollTimelineToSec(arch.currentSec);
    }
  }

  function syncEventFilterButtons() {
    const counts = { all: arch.events.length, motion: 0, alarm: 0, smart: 0 };
    for (const ev of arch.events) {
      const tp = ev.type || ev.top_category || "motion";
      if (Object.prototype.hasOwnProperty.call(counts, tp)) counts[tp] += 1;
    }
    if (arch.eventsFilter !== "all" && (counts[arch.eventsFilter] || 0) === 0) {
      arch.eventsFilter = "all";
    }
    $$("#arch-ev-filters .arch-ev-fbtn").forEach((btn) => {
      const f = btn.dataset.evFilter || "all";
      const hide = f !== "all" && (counts[f] || 0) === 0;
      btn.classList.toggle("hidden", hide);
      btn.classList.toggle("active", f === arch.eventsFilter);
    });
  }

  function buildEventCardInnerHtml(ev) {
    const evType = ev.type || ev.top_category || "motion";
    const meta = EV_TYPE_META[evType] || EV_TYPE_META.motion;
    const hm = `${pad(Math.floor(ev.start / 3600))}:${pad(Math.floor((ev.start % 3600) / 60))}`;
    const durText = fmtEventDuration(ev.end - ev.start);
    const relText = fmtEventRelative(arch.selectedDate, ev.start);
    const typeLabel = window.CctvI18n.t(meta.ru, meta.en);
    const thumbHtml = ev.thumb_url
      ? `<img class="arch-ev-img" src="${esc(ev.thumb_url)}" loading="lazy" alt="" />`
      : `<div class="arch-ev-placeholder">${ev.failed ? window.CctvI18n.t("Кадр недоступен", "Frame unavailable") : window.CctvI18n.t("Загрузка кадра...", "Loading frame...")}</div>`;
    return `
      <div class="arch-ev-thumb-wrap ${!ev.analyzed ? "loading" : ""}">
        ${thumbHtml}
        <span class="arch-ev-dur-pill">${esc(durText)}</span>
      </div>
      <div class="arch-ev-foot">
        <div class="arch-ev-foot-left">
          <span class="arch-ev-dot ${meta.cls}"></span>
          <span class="arch-ev-icon ${meta.cls}" title="${esc(typeLabel)}">${meta.icon}</span>
          <span class="arch-ev-time">${hm}</span>
          <span class="arch-ev-labels">${esc(typeLabel)}</span>
        </div>
        <span class="arch-ev-rel">${esc(relText)}</span>
      </div>
    `;
  }

  function patchEventCardInPlace(ev) {
    const listEl = $("#arch-ev-list");
    if (!listEl) return false;
    const evKey = `${ev.start}_${ev.end}`;
    const card = listEl.querySelector(`.arch-ev-card[data-ev-key="${evKey}"]`);
    if (!card) return false;
    card.innerHTML = buildEventCardInnerHtml(ev);
    return true;
  }

  function renderEventsPanel() {
    const listEl = $("#arch-ev-list");
    if (!listEl) return;
    updateEventsTabBadge();
    syncEventFilterButtons();

    if (!arch.selectedCamId) {
      listEl.innerHTML = `<div class="muted small-text" style="padding:14px;text-align:center">${window.CctvI18n.t("Выберите камеру слева", "Select a camera on the left")}</div>`;
      return;
    }

    if (arch.events.length === 0) {
      listEl.innerHTML = `<div class="muted small-text" style="padding:16px;text-align:center">${window.CctvI18n.t("Событий от регистратора за выбранный день нет", "No recorder events for the selected day")}</div>`;
      return;
    }

    const filtered = arch.events.filter((ev) => {
      if (arch.eventsFilter === "all") return true;
      const evType = ev.type || ev.top_category || "motion";
      return evType === arch.eventsFilter;
    });

    if (filtered.length === 0) {
      listEl.innerHTML = `<div class="muted small-text" style="padding:18px;text-align:center">${window.CctvI18n.t("Событий такого типа от регистратора за этот день нет.", "No recorder events of this type for this day.")}</div>`;
      return;
    }

    listEl.innerHTML = "";
    const frag = document.createDocumentFragment();
    for (const ev of filtered) {
      const evKey = `${ev.start}_${ev.end}`;
      const card = document.createElement("div");
      card.className = `arch-ev-card ${evKey === arch.activeEventKey ? "active" : ""}`;
      card.dataset.evKey = evKey;
      card.innerHTML = buildEventCardInnerHtml(ev);

      card.onclick = () => {
        arch.activeEventKey = evKey;
        $$("#arch-ev-list .arch-ev-card").forEach((c) => c.classList.toggle("active", c === card));
        // Clamp 2s pre-roll inside recorded footage so we never seek into an empty gap before clip start
        const iv = findIntervalContaining(ev.start);
        const targetStart = iv ? Math.max(iv.start, ev.start - 2) : ev.start;
        scrollTimelineToSec(targetStart);
        playFromSecond(targetStart, false);
        if (!ev.analyzed) {
          analyzeSpecificEvents([ev]);
        }
      };
      frag.appendChild(card);
    }
    listEl.appendChild(frag);
  }

  async function analyzeSpecificEvents(evSubset) {
    const camId = arch.selectedCamId;
    const dateIso = arch.selectedDate;
    if (!camId || !dateIso || !evSubset.length) return;
    try {
      const res = await api(`/api/archive/${camId}/events/analyze`, {
        method: "POST",
        body: JSON.stringify({
          date: dateIso,
          events: evSubset.map((e) => ({ start: e.start, end: e.end, type: e.type || "motion" })),
        }),
      });
      if (arch.selectedCamId !== camId || arch.selectedDate !== dateIso) return;
      const byKey = new Map(((res && res.events) || []).map((x) => [`${x.start}_${x.end}`, x]));
      for (let i = 0; i < arch.events.length; i++) {
        const k = `${arch.events[i].start}_${arch.events[i].end}`;
        if (byKey.has(k)) {
          arch.events[i] = byKey.get(k);
          patchEventCardInPlace(arch.events[i]);
        }
      }
    } catch {}
  }

  async function analyzeEventsBatch(maxToAnalyze = 12) {
    const camId = arch.selectedCamId;
    const dateIso = arch.selectedDate;
    if (!camId || !dateIso) return;

    const pending = arch.events.filter((e) => !e.analyzed);
    if (pending.length === 0) return;

    stopEventsAnalysis();
    const myToken = arch.eventsRunToken;
    const ctrl = new AbortController();
    arch.eventsAbortCtrl = ctrl;
    arch.eventsAnalyzing = true;

    const todo = pending.slice(0, maxToAnalyze);
    const total = todo.length;
    const progWrap = $("#arch-ev-progress");
    const progText = $("#arch-ev-progress-text");
    if (progWrap) progWrap.classList.remove("hidden");

    let done = 0;
    const batchSize = 2;
    try {
      for (let i = 0; i < todo.length; i += batchSize) {
        if (myToken !== arch.eventsRunToken || arch.selectedCamId !== camId || arch.selectedDate !== dateIso) return;
        const slice = todo.slice(i, i + batchSize);
        if (progText) {
          progText.textContent = `${window.CctvI18n.t("Загрузка превью:", "Loading previews:")} ${done} / ${total}...`;
        }
        const resp = await fetch(`/api/archive/${camId}/events/analyze`, {
          method: "POST",
          credentials: "same-origin",
          signal: ctrl.signal,
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            date: dateIso,
            events: slice.map((e) => ({ start: e.start, end: e.end, type: e.type || "motion" })),
          }),
        });
        if (myToken !== arch.eventsRunToken || arch.selectedCamId !== camId || arch.selectedDate !== dateIso) return;
        if (resp.ok) {
          const data = await resp.json().catch(() => null);
          const byKey = new Map(((data && data.events) || []).map((x) => [`${x.start}_${x.end}`, x]));
          for (let j = 0; j < arch.events.length; j++) {
            const k = `${arch.events[j].start}_${arch.events[j].end}`;
            if (byKey.has(k)) {
              arch.events[j] = byKey.get(k);
              patchEventCardInPlace(arch.events[j]);
            }
          }
        }
        done += slice.length;
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
    } finally {
      if (myToken === arch.eventsRunToken) {
        arch.eventsAnalyzing = false;
        arch.eventsAbortCtrl = null;
        if (progWrap) progWrap.classList.add("hidden");
      }
    }
  }

  async function loadDayEvents(autoScanCount = 12) {
    const camId = arch.selectedCamId;
    const dateIso = arch.selectedDate;
    if (!camId || !dateIso) return;
    const key = `${camId}:${dateIso}`;
    const listEl = $("#arch-ev-list");
    if (listEl) {
      listEl.innerHTML = `<div class="muted small-text" style="padding:16px;text-align:center">${window.CctvI18n.t("Загрузка событий...", "Loading events...")}</div>`;
    }
    try {
      const res = await api(`/api/archive/${camId}/events?date=${dateIso}`);
      if (arch.selectedCamId !== camId || arch.selectedDate !== dateIso) return;
      arch.events = (res && res.events) || [];
      arch.eventsLoadedKey = key;
      renderEventsPanel();
      if (arch.events.some((e) => !e.analyzed) && autoScanCount > 0) {
        analyzeEventsBatch(autoScanCount);
      }
    } catch (err) {
      if (listEl) {
        listEl.innerHTML = `<div class="muted small-text" style="padding:16px;text-align:center">${esc(window.CctvI18n.error(err.message))}</div>`;
      }
    }
  }

  function jumpToAdjacentEvent(dir) {
    const nativeEv = (arch.segments || []).filter((s) => s.type === "motion" || s.type === "alarm" || s.type === "smart");
    const src = nativeEv.length ? nativeEv : (arch.segments || []);
    if (!src.length) return;
    const cur = arch.currentSec !== null ? arch.currentSec : 0;
    const ordered = [...src].sort((a, b) => a.start - b.start);
    if (dir > 0) {
      const next = ordered.find((s) => s.start > cur + 3);
      if (next) {
        const iv = findIntervalContaining(next.start);
        const startAt = iv ? Math.max(iv.start, next.start - 2) : next.start;
        scrollTimelineToSec(startAt);
        playFromSecond(startAt, false);
      } else {
        toast(window.CctvI18n.t("Это последнее событие за день", "This is the last event of the day"));
      }
    } else {
      for (let i = ordered.length - 1; i >= 0; i--) {
        if (ordered[i].start < cur - 5) {
          const iv = findIntervalContaining(ordered[i].start);
          const startAt = iv ? Math.max(iv.start, ordered[i].start - 2) : ordered[i].start;
          scrollTimelineToSec(startAt);
          playFromSecond(startAt, false);
          return;
        }
      }
      toast(window.CctvI18n.t("Это первое событие за день", "This is the first event of the day"));
    }
  }

  // ---------- Download & Multi-Camera Date-Range Export Modal ----------
  function fmtBytesHuman(bytes) {
    const b = Number(bytes) || 0;
    if (b >= 1024 * 1024 * 1024) return `${(b / (1024 * 1024 * 1024)).toFixed(2)} ${window.CctvI18n.t("ГБ", "GB")}`;
    if (b >= 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(1)} ${window.CctvI18n.t("МБ", "MB")}`;
    if (b >= 1024) return `${Math.round(b / 1024)} ${window.CctvI18n.t("КБ", "KB")}`;
    return `${b} ${window.CctvI18n.t("Б", "B")}`;
  }

  function shiftDateIso(baseIso, deltaDays) {
    const [y, m, d] = String(baseIso || fmtDateISO(new Date())).split("-").map(Number);
    const dt = new Date(y, (m || 1) - 1, (d || 1) + deltaDays);
    return fmtDateISO(dt);
  }

  function addSecondsToDateTime(dateIso, timeStr, deltaSec) {
    const [y, m, d] = String(dateIso || fmtDateISO(new Date())).split("-").map(Number);
    const sec = hmsToSec(timeStr) || 0;
    const dt = new Date(y, (m || 1) - 1, d || 1, 0, 0, sec + deltaSec);
    return {
      date: fmtDateISO(dt),
      time: `${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())}`,
    };
  }

  function parseDateTimeMs(dateIso, timeStr) {
    const [y, m, d] = String(dateIso || "").split("-").map(Number);
    let t = String(timeStr || "00:00:00").trim();
    if (t.length === 5) t += ":00";
    const parts = t.split(":").map(Number);
    if (!y || !m || !d || parts.length < 3 || parts.some(Number.isNaN)) return NaN;
    return new Date(y, m - 1, d, parts[0], parts[1], parts[2]).getTime();
  }

  function buildQualitySelectHtml(idAttr = "") {
    const idPart = idAttr ? `id="${idAttr}"` : "";
    if (canHd()) {
      return `
        <select name="quality" ${idPart}>
          <option value="main" selected>${window.CctvI18n.t("Исходное / HD (без перекодирования)", "Original / HD (no re-encoding)")}</option>
          <option value="720p">${window.CctvI18n.t("720p (среднее, меньше размер)", "720p (balanced, smaller size)")}</option>
          <option value="sub">${window.CctvI18n.t("SD / 480p (компактное)", "SD / 480p (compact)")}</option>
          <option value="360p">${window.CctvI18n.t("360p (минимальный размер)", "360p (smallest size)")}</option>
        </select>
      `;
    }
    return `
      <select name="quality" ${idPart}>
        <option value="sub" selected>${window.CctvI18n.t("SD / 480p (компактное)", "SD / 480p (compact)")}</option>
        <option value="360p">${window.CctvI18n.t("360p (минимальный размер)", "360p (smallest size)")}</option>
      </select>
    `;
  }

  function parseDownloadMode(modeVal) {
    if (modeVal === "per_camera") return { merge_mode: "per_camera", chunk_minutes: 0 };
    if (modeVal === "per_day") return { merge_mode: "per_day", chunk_minutes: 0 };
    if (String(modeVal).startsWith("chunks_")) {
      const mins = Number(String(modeVal).split("_")[1]) || 15;
      return { merge_mode: "chunks", chunk_minutes: mins };
    }
    return { merge_mode: "per_day", chunk_minutes: 0 };
  }

  function triggerBrowserDownload(url) {
    const a = document.createElement("a");
    a.href = url;
    a.download = "";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  function buildBatchCameraListHtml(dlCams, preselectedIds) {
    const preSet = new Set(preselectedIds || []);
    const groups = new Map();
    for (const c of dlCams) {
      const key = c.recorder_name || window.CctvI18n.t("Отдельные камеры", "Standalone cameras");
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(c);
    }
    let html = "";
    for (const [grpName, cams] of groups.entries()) {
      html += `<div class="export-cam-group-title">${esc(grpName)}</div><div class="export-cam-grid">`;
      for (const c of cams) {
        html += `
          <label class="export-cam-opt" title="${esc(grpName)} — ${esc(c.name)}">
            <input type="checkbox" class="batch-cam-cb" value="${c.id}" ${preSet.has(c.id) ? "checked" : ""} />
            <span>${esc(c.name)}</span>
          </label>
        `;
      }
      html += `</div>`;
    }
    return html;
  }

  function openDownloadModal(initialTab = "clip") {
    const dlCams = getDownloadableCameras();
    if (dlCams.length === 0) return;
    const cam = getSelectedCam();
    const canClip = canDownloadCamera(cam);
    let currentTab = initialTab === "clip" && canClip ? "clip" : "batch";
    const startHms = secToHMS(arch.currentSec !== null ? arch.currentSec : 0);
    const defaultClipEnd = addSecondsToDateTime(arch.selectedDate, startHms, 300);
    const openModal = arch.helpers && arch.helpers.openModal;
    const closeModal = arch.helpers && arch.helpers.closeModal;
    if (!openModal) return;

    const preselected = canClip ? [cam.id] : [dlCams[0].id];
    const camChecklistHtml = buildBatchCameraListHtml(dlCams, preselected);

    let pollTimer = null;
    let modalAlive = true;
    const stopPolling = () => {
      modalAlive = false;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    };

    const clipQualityHtml = `
      <label>${window.CctvI18n.t("Качество видео", "Video quality")}
        ${buildQualitySelectHtml("clip-quality-sel")}
      </label>
    `;

    const clipPanelHtml = canClip
      ? `
      <form id="arch-dl-form">
        <div class="small-text muted" style="margin-bottom:8px">
          ${window.CctvI18n.t("Камера:", "Camera:")} <strong style="color:var(--text)">${esc(cam.recorder_name)} — ${esc(cam.name)}</strong>
        </div>
        <div class="export-presets">
          <button type="button" class="btn small clip-preset-btn" data-dur="60">+1 ${window.CctvI18n.t("мин", "min")}</button>
          <button type="button" class="btn small clip-preset-btn" data-dur="300">+5 ${window.CctvI18n.t("мин", "min")}</button>
          <button type="button" class="btn small clip-preset-btn" data-dur="900">+15 ${window.CctvI18n.t("мин", "min")}</button>
          <button type="button" class="btn small clip-preset-btn" data-dur="1800">+30 ${window.CctvI18n.t("мин", "min")}</button>
          <button type="button" class="btn small clip-preset-btn" data-dur="3600">+1 ${window.CctvI18n.t("час", "hr")}</button>
          <button type="button" class="btn small clip-preset-btn" data-dur="fullday">${window.CctvI18n.t("Весь день", "Full day")}</button>
        </div>
        <div class="form-row">
          <label>${window.CctvI18n.t("Дата начала", "Start date")}
            <input type="date" name="date_from" id="clip-date-from" value="${esc(arch.selectedDate)}" required />
          </label>
          <label>${window.CctvI18n.t("Время с", "From time")}
            <input type="time" name="time_from" id="clip-time-from" step="1" value="${esc(startHms)}" required />
          </label>
        </div>
        <div class="form-row">
          <label>${window.CctvI18n.t("Дата окончания", "End date")}
            <input type="date" name="date_to" id="clip-date-to" value="${esc(defaultClipEnd.date)}" required />
          </label>
          <label>${window.CctvI18n.t("Время по", "To time")}
            <input type="time" name="time_to" id="clip-time-to" step="1" value="${esc(defaultClipEnd.time)}" required />
          </label>
        </div>
        <div class="form-row">
          <label>${window.CctvI18n.t("Как скачивать", "Download mode")}
            <select name="mode">
              <option value="per_camera" selected>${window.CctvI18n.t("Одним файлом (без фрагментов)", "Single file (no splitting)")}</option>
              <option value="per_day">${window.CctvI18n.t("По 1 файлу на день (без фрагментов)", "1 file per day (no splitting)")}</option>
              <option value="chunks_5">${window.CctvI18n.t("Фрагментами по 5 минут", "Split every 5 minutes")}</option>
              <option value="chunks_10">${window.CctvI18n.t("Фрагментами по 10 минут", "Split every 10 minutes")}</option>
              <option value="chunks_15">${window.CctvI18n.t("Фрагментами по 15 минут", "Split every 15 minutes")}</option>
              <option value="chunks_30">${window.CctvI18n.t("Фрагментами по 30 минут", "Split every 30 minutes")}</option>
            </select>
          </label>
          ${clipQualityHtml}
        </div>
        <p class="muted small-text" style="margin-top:4px">
          ${window.CctvI18n.t("По умолчанию весь выбранный период скачивается одним цельным MP4-файлом без перекодирования. Записи на регистраторе не изменяются.", "By default the entire selected period downloads as one continuous MP4 file without re-encoding. Recordings on the recorder are never altered.")}
        </p>
        <div class="modal-actions">
          <button type="button" class="btn cancel-dl-btn">${window.CctvI18n.t("Отмена", "Cancel")}</button>
          <button type="submit" class="btn primary" id="clip-submit-btn">${window.CctvI18n.t("⬇ Скачать MP4", "⬇ Download MP4")}</button>
        </div>
      </form>`
      : `<p class="muted small-text">${window.CctvI18n.t("Для текущей камеры скачивание не назначено. Выберите доступные камеры на вкладке «По камерам и датам».", "Download is not assigned for the current camera. Choose available cameras in the “By cameras & dates” tab.")}</p>`;

    const batchPanelHtml = `
      <form id="arch-batch-form">
        <div class="export-cam-toolbar">
          <span class="small-text" style="font-weight:600">
            ${window.CctvI18n.t("Камеры для выгрузки", "Cameras to export")} (<span id="batch-cam-cnt">${preselected.length}</span> / ${dlCams.length})
          </span>
          <div style="display:flex;gap:5px;flex-wrap:wrap">
            <button type="button" class="btn small" id="batch-cams-all">${window.CctvI18n.t("Выбрать все", "Select all")}</button>
            ${canClip ? `<button type="button" class="btn small" id="batch-cams-cur">${window.CctvI18n.t("Только текущая", "Current only")}</button>` : ""}
            <button type="button" class="btn small" id="batch-cams-none">${window.CctvI18n.t("Снять все", "Clear")}</button>
          </div>
        </div>
        <div class="export-cam-list" id="batch-cam-list">${camChecklistHtml}</div>

        <div class="export-presets">
          <button type="button" class="btn small batch-preset-btn" data-preset="selected">${window.CctvI18n.t("Выбранный день", "Selected day")}</button>
          <button type="button" class="btn small batch-preset-btn" data-preset="today">${window.CctvI18n.t("Сегодня", "Today")}</button>
          <button type="button" class="btn small batch-preset-btn" data-preset="yesterday">${window.CctvI18n.t("Вчера", "Yesterday")}</button>
          <button type="button" class="btn small batch-preset-btn" data-preset="3d">${window.CctvI18n.t("3 дня", "3 days")}</button>
          <button type="button" class="btn small batch-preset-btn" data-preset="7d">${window.CctvI18n.t("7 дней", "7 days")}</button>
        </div>

        <div class="form-row">
          <label>${window.CctvI18n.t("Дата начала", "Start date")}
            <input type="date" name="date_from" id="batch-date-from" value="${esc(arch.selectedDate)}" required />
          </label>
          <label>${window.CctvI18n.t("Время с", "From time")}
            <input type="time" name="time_from" id="batch-time-from" step="1" value="00:00:00" required />
          </label>
        </div>
        <div class="form-row">
          <label>${window.CctvI18n.t("Дата окончания", "End date")}
            <input type="date" name="date_to" id="batch-date-to" value="${esc(arch.selectedDate)}" required />
          </label>
          <label>${window.CctvI18n.t("Время по", "To time")}
            <input type="time" name="time_to" id="batch-time-to" step="1" value="23:59:59" required />
          </label>
        </div>
        <div class="form-row">
          <label>${window.CctvI18n.t("Как скачивать", "Download mode")}
            <select name="mode">
              <option value="per_day" selected>${window.CctvI18n.t("Без фрагментов (1 файл на камеру за день)", "No splitting (1 file per camera per day)")}</option>
              <option value="per_camera">${window.CctvI18n.t("Одним файлом на камеру (весь период)", "1 file per camera (entire period)")}</option>
              <option value="chunks_5">${window.CctvI18n.t("Фрагментами по 5 минут", "Split every 5 minutes")}</option>
              <option value="chunks_10">${window.CctvI18n.t("Фрагментами по 10 минут", "Split every 10 minutes")}</option>
              <option value="chunks_15">${window.CctvI18n.t("Фрагментами по 15 минут", "Split every 15 minutes")}</option>
              <option value="chunks_30">${window.CctvI18n.t("Фрагментами по 30 минут", "Split every 30 minutes")}</option>
            </select>
          </label>
          <label id="batch-quality-wrap">${window.CctvI18n.t("Качество видео", "Video quality")}
            ${buildQualitySelectHtml("batch-quality-sel")}
          </label>
        </div>
        <p class="muted small-text" style="margin-top:4px">
          ${window.CctvI18n.t("Без фрагментов записи склеиваются в цельный MP4 без перекодирования (пустые часы пропускаются; при 1 файле скачивается сразу MP4, при нескольких — ZIP по папкам камер). Записи на регистраторе не изменяются.", "Without splitting, recordings merge losslessly into continuous MP4 files (empty gaps skipped; 1 file downloads directly as MP4, multiple files as a ZIP grouped by camera). Recordings on the recorder are never altered.")}
        </p>
        <div class="modal-actions">
          <button type="button" class="btn cancel-dl-btn">${window.CctvI18n.t("Отмена", "Cancel")}</button>
          <button type="submit" class="btn primary" id="batch-submit-btn">${window.CctvI18n.t("⬇ Сформировать архив", "⬇ Build archive")}</button>
        </div>
      </form>
    `;

    openModal(
      window.CctvI18n.t("Скачивание архива", "Archive download"),
      `
      <div class="export-tabs" id="export-tabs-bar">
        <button type="button" class="export-tab ${currentTab === "clip" ? "active" : ""}" data-tab="clip" ${canClip ? "" : "disabled"}>
          ${window.CctvI18n.t("🎬 Текущая камера (MP4)", "🎬 Current camera (MP4)")}
        </button>
        <button type="button" class="export-tab ${currentTab === "batch" ? "active" : ""}" data-tab="batch">
          ${window.CctvI18n.t("📦 По камерам и датам", "📦 By cameras & dates")}
        </button>
      </div>
      <div id="export-panel-clip" class="${currentTab === "clip" ? "" : "hidden"}">${clipPanelHtml}</div>
      <div id="export-panel-batch" class="${currentTab === "batch" ? "" : "hidden"}">${batchPanelHtml}</div>

      <div id="arch-batch-progress" class="hidden">
        <div class="export-progress-box">
          <div class="export-progress-head">
            <span id="exp-status-title">${window.CctvI18n.t("Подготовка выгрузки...", "Preparing export...")}</span>
            <span id="exp-pct" class="badge blue">0%</span>
          </div>
          <div class="export-progress-track">
            <div class="export-progress-fill" id="exp-bar"></div>
          </div>
          <div class="small-text" id="exp-detail" style="color:var(--text)"></div>
          <div class="export-progress-meta" id="exp-meta"></div>
          <div class="export-notice hidden" id="exp-notice"></div>
        </div>
        <div class="modal-actions" id="exp-actions"></div>
      </div>
      `,
      (body) => {
        body.querySelectorAll(".cancel-dl-btn").forEach((b) => (b.onclick = closeModal));

        const tabsBar = body.querySelector("#export-tabs-bar");
        const clipPanel = body.querySelector("#export-panel-clip");
        const batchPanel = body.querySelector("#export-panel-batch");
        const progressWrap = body.querySelector("#arch-batch-progress");

        const switchTab = (tab) => {
          currentTab = tab;
          body.querySelectorAll(".export-tab").forEach((b) =>
            b.classList.toggle("active", b.dataset.tab === tab)
          );
          clipPanel.classList.toggle("hidden", tab !== "clip");
          batchPanel.classList.toggle("hidden", tab !== "batch");
        };
        body.querySelectorAll(".export-tab").forEach((b) => {
          b.onclick = () => {
            if (!b.disabled) switchTab(b.dataset.tab);
          };
        });

        const showFormView = () => {
          if (pollTimer) {
            clearTimeout(pollTimer);
            pollTimer = null;
          }
          progressWrap.classList.add("hidden");
          tabsBar.classList.remove("hidden");
          switchTab(currentTab);
        };

        const renderJobState = (job) => {
          tabsBar.classList.add("hidden");
          clipPanel.classList.add("hidden");
          batchPanel.classList.add("hidden");
          progressWrap.classList.remove("hidden");

          const titleEl = body.querySelector("#exp-status-title");
          const pctEl = body.querySelector("#exp-pct");
          const barEl = body.querySelector("#exp-bar");
          const detailEl = body.querySelector("#exp-detail");
          const metaEl = body.querySelector("#exp-meta");
          const noticeEl = body.querySelector("#exp-notice");
          const actionsEl = body.querySelector("#exp-actions");

          noticeEl.classList.add("hidden");
          noticeEl.textContent = "";

          const total = Number(job.total_chunks) || 0;
          const done = Number(job.done_chunks) || 0;
          let pct = 0;
          if (job.status === "ready") pct = 100;
          else if (job.phase === "merging") pct = Math.min(99, Math.max(92, total > 0 ? Math.round((done / total) * 100) : 95));
          else if (job.phase === "downloading" && total > 0) pct = Math.min(98, Math.round((done / total) * 100));
          else if (job.phase === "scanning") pct = 8;

          barEl.style.width = `${pct}%`;
          pctEl.className = "badge " + (
            job.status === "ready" ? "green" :
            job.status === "running" ? "blue" :
            job.status === "empty" || job.status === "cancelled" ? "amber" : "red"
          );
          pctEl.textContent =
            job.status === "ready"
              ? window.CctvI18n.t("Готово", "Ready")
              : job.status === "running"
              ? `${pct}%`
              : job.status === "empty"
              ? window.CctvI18n.t("Нет записей", "No footage")
              : job.status === "cancelled"
              ? window.CctvI18n.t("Отменено", "Cancelled")
              : window.CctvI18n.t("Ошибка", "Error");

          if (job.status === "running") {
            if (job.phase === "scanning") {
              titleEl.textContent = window.CctvI18n.t("Поиск записей на регистраторах...", "Scanning recordings on recorders...");
              detailEl.textContent = [job.current_camera, job.current_date ? fmtDisplayDate(job.current_date) : ""]
                .filter(Boolean)
                .join(" · ");
            } else if (job.phase === "merging") {
              titleEl.textContent = window.CctvI18n.t("Склейка записей в единый MP4...", "Merging recordings into a single MP4...");
              detailEl.textContent = [job.current_camera, job.current_date ? fmtDisplayDate(job.current_date) : ""]
                .filter(Boolean)
                .join(" · ");
            } else {
              titleEl.textContent = window.CctvI18n.t("Выгрузка записей с регистратора...", "Exporting recordings from recorder...");
              detailEl.textContent = [
                job.current_camera,
                job.current_date ? fmtDisplayDate(job.current_date) : "",
                job.current_time || "",
              ]
                .filter(Boolean)
                .join(" · ");
            }
          } else if (job.status === "ready") {
            titleEl.textContent = window.CctvI18n.t("Архив готов к скачиванию", "Archive is ready to download");
            detailEl.textContent = job.filename || "";
            if (job.truncated) {
              noticeEl.textContent = window.CctvI18n.t(
                "Достигнут лимит размера одной выгрузки — архив сохранён частично. Разбейте период на меньшие интервалы.",
                "Export size limit reached — archive was saved partially. Split the date range into smaller intervals."
              );
              noticeEl.classList.remove("hidden");
            }
          } else {
            titleEl.textContent =
              job.status === "cancelled"
                ? window.CctvI18n.t("Выгрузка отменена", "Export cancelled")
                : job.status === "empty"
                ? window.CctvI18n.t("Записи не найдены", "No recordings found")
                : window.CctvI18n.t("Ошибка выгрузки архива", "Archive export failed");
            detailEl.textContent = "";
            if (job.error) {
              noticeEl.textContent = window.CctvI18n.error(job.error);
              noticeEl.classList.remove("hidden");
            }
          }

          metaEl.innerHTML = `
            <span>${window.CctvI18n.t("Этап:", "Progress:")} ${done} / ${total}</span>
            <span>${window.CctvI18n.t("Файлов:", "Files:")} ${job.files_count || 0}</span>
            <span>${window.CctvI18n.t("Размер:", "Size:")} ${fmtBytesHuman(job.bytes_written)}</span>
          `;

          if (job.status === "running") {
            actionsEl.innerHTML = `
              <button type="button" class="btn" id="exp-btn-hide">${window.CctvI18n.t("Свернуть", "Hide")}</button>
              <button type="button" class="btn danger" id="exp-btn-cancel">${window.CctvI18n.t("Отменить выгрузку", "Cancel export")}</button>
            `;
            actionsEl.querySelector("#exp-btn-hide").onclick = closeModal;
            actionsEl.querySelector("#exp-btn-cancel").onclick = async () => {
              try {
                await api(`/api/archive/export/jobs/${job.job_id}`, { method: "DELETE" });
              } catch {}
              arch.activeExportJobId = null;
              showFormView();
              toast(window.CctvI18n.t("Выгрузка архива отменена", "Archive export cancelled"));
            };
          } else if (job.status === "ready") {
            const dlUrl = `/api/archive/export/jobs/${encodeURIComponent(job.job_id)}/file`;
            actionsEl.innerHTML = `
              <button type="button" class="btn" id="exp-btn-new">${window.CctvI18n.t("Новая выгрузка", "New export")}</button>
              <a class="btn primary" href="${dlUrl}" download style="text-decoration:none">${window.CctvI18n.t("⬇ Скачать файл", "⬇ Download file")}</a>
            `;
            actionsEl.querySelector("#exp-btn-new").onclick = () => {
              arch.activeExportJobId = null;
              showFormView();
            };
            if (!arch.autoDownloadedJobs.has(job.job_id)) {
              arch.autoDownloadedJobs.add(job.job_id);
              triggerBrowserDownload(dlUrl);
              toast(window.CctvI18n.t("Скачивание архива началось...", "Archive download started..."));
            }
          } else {
            arch.activeExportJobId = null;
            actionsEl.innerHTML = `
              <button type="button" class="btn" id="exp-btn-retry">${window.CctvI18n.t("Изменить параметры", "Change parameters")}</button>
              <button type="button" class="btn primary" id="exp-btn-close">${window.CctvI18n.t("Закрыть", "Close")}</button>
            `;
            actionsEl.querySelector("#exp-btn-retry").onclick = showFormView;
            actionsEl.querySelector("#exp-btn-close").onclick = closeModal;
          }
        };

        const pollJob = async (jobId) => {
          if (!modalAlive) return;
          try {
            const status = await api(`/api/archive/export/jobs/${encodeURIComponent(jobId)}`);
            if (!modalAlive) return;
            renderJobState(status);
            if (status.status === "running") {
              pollTimer = setTimeout(() => pollJob(jobId), 1000);
            }
          } catch (err) {
            if (!modalAlive) return;
            arch.activeExportJobId = null;
            showFormView();
            toast(window.CctvI18n.error(err.message));
          }
        };

        const launchExportJob = async (payload, btnEl) => {
          if (btnEl) btnEl.disabled = true;
          try {
            const job = await api("/api/archive/export/jobs", {
              method: "POST",
              body: JSON.stringify(payload),
            });
            arch.activeExportJobId = job.job_id;
            renderJobState(job);
            if (job.status === "running") {
              pollTimer = setTimeout(() => pollJob(job.job_id), 900);
            }
          } catch (err) {
            alert(window.CctvI18n.error(err.message));
          } finally {
            if (btnEl) btnEl.disabled = false;
          }
        };

        // --- Tab 1: Current Camera (Period + Download Mode + Quality) ---
        const clipForm = body.querySelector("#arch-dl-form");
        if (clipForm && canClip) {
          const cDateFrom = body.querySelector("#clip-date-from");
          const cTimeFrom = body.querySelector("#clip-time-from");
          const cDateTo = body.querySelector("#clip-date-to");
          const cTimeTo = body.querySelector("#clip-time-to");

          body.querySelectorAll(".clip-preset-btn").forEach((btn) => {
            btn.onclick = () => {
              const dur = btn.dataset.dur;
              if (dur === "fullday") {
                cTimeFrom.value = "00:00:00";
                cDateTo.value = cDateFrom.value || arch.selectedDate;
                cTimeTo.value = "23:59:59";
              } else {
                const res = addSecondsToDateTime(cDateFrom.value || arch.selectedDate, cTimeFrom.value || "00:00:00", Number(dur) || 300);
                cDateTo.value = res.date;
                cTimeTo.value = res.time;
              }
            };
          });

          clipForm.onsubmit = async (e) => {
            e.preventDefault();
            const fd = new FormData(e.target);
            const dFrom = String(fd.get("date_from") || "");
            let tFrom = String(fd.get("time_from") || "00:00:00");
            const dTo = String(fd.get("date_to") || "");
            let tTo = String(fd.get("time_to") || "23:59:59");
            if (tFrom.length === 5) tFrom += ":00";
            if (tTo.length === 5) tTo += ":59";

            const msFrom = parseDateTimeMs(dFrom, tFrom);
            const msTo = parseDateTimeMs(dTo, tTo);
            if (Number.isNaN(msFrom) || Number.isNaN(msTo) || msTo <= msFrom) {
              alert(window.CctvI18n.t("Время окончания должно быть позже времени начала", "End time must be after start time"));
              return;
            }

            const durSec = Math.round((msTo - msFrom) / 1000);
            if (durSec < 5) {
              alert(window.CctvI18n.t("Минимальная длительность выгрузки — 5 секунд", "Minimum export duration is 5 seconds"));
              return;
            }
            const modeSpec = parseDownloadMode(String(fd.get("mode") || "per_camera"));
            const q = String(fd.get("quality") || (canHd() ? "main" : "sub"));

            await launchExportJob(
              {
                camera_ids: [cam.id],
                date_from: dFrom,
                time_from: tFrom,
                date_to: dTo,
                time_to: tTo,
                quality: q,
                chunk_minutes: modeSpec.chunk_minutes,
                merge_mode: modeSpec.merge_mode,
              },
              body.querySelector("#clip-submit-btn")
            );
          };
        }

        // --- Tab 2: Multi-Camera & Dates Export ---
        const batchForm = body.querySelector("#arch-batch-form");
        const cntEl = body.querySelector("#batch-cam-cnt");
        const dateFromEl = body.querySelector("#batch-date-from");
        const dateToEl = body.querySelector("#batch-date-to");
        const timeFromEl = body.querySelector("#batch-time-from");
        const timeToEl = body.querySelector("#batch-time-to");
        const batchQSel = body.querySelector("#batch-quality-sel");

        const syncBatchCamSelection = () => {
          const checkedIds = Array.from(body.querySelectorAll(".batch-cam-cb:checked")).map((cb) => Number(cb.value));
          if (cntEl) cntEl.textContent = String(checkedIds.length);
        };
        body.querySelectorAll(".batch-cam-cb").forEach((cb) => (cb.onchange = syncBatchCamSelection));
        syncBatchCamSelection();

        body.querySelector("#batch-cams-all").onclick = () => {
          body.querySelectorAll(".batch-cam-cb").forEach((cb) => (cb.checked = true));
          syncBatchCamSelection();
        };
        body.querySelector("#batch-cams-none").onclick = () => {
          body.querySelectorAll(".batch-cam-cb").forEach((cb) => (cb.checked = false));
          syncBatchCamSelection();
        };
        const curBtn = body.querySelector("#batch-cams-cur");
        if (curBtn && canClip) {
          curBtn.onclick = () => {
            body.querySelectorAll(".batch-cam-cb").forEach((cb) => (cb.checked = Number(cb.value) === cam.id));
            syncBatchCamSelection();
          };
        }

        body.querySelectorAll(".batch-preset-btn").forEach((btn) => {
          btn.onclick = () => {
            const today = fmtDateISO(new Date());
            const p = btn.dataset.preset;
            if (p === "selected") {
              dateFromEl.value = arch.selectedDate;
              dateToEl.value = arch.selectedDate;
            } else if (p === "today") {
              dateFromEl.value = today;
              dateToEl.value = today;
            } else if (p === "yesterday") {
              const yest = shiftDateIso(today, -1);
              dateFromEl.value = yest;
              dateToEl.value = yest;
            } else if (p === "3d") {
              dateFromEl.value = shiftDateIso(today, -2);
              dateToEl.value = today;
            } else if (p === "7d") {
              dateFromEl.value = shiftDateIso(today, -6);
              dateToEl.value = today;
            }
            timeFromEl.value = "00:00:00";
            timeToEl.value = "23:59:59";
          };
        });

        batchForm.onsubmit = async (e) => {
          e.preventDefault();
          const selectedIds = Array.from(body.querySelectorAll(".batch-cam-cb:checked")).map((cb) => Number(cb.value));
          if (selectedIds.length === 0) {
            alert(window.CctvI18n.t("Выберите хотя бы одну камеру", "Select at least one camera"));
            return;
          }
          const fd = new FormData(e.target);
          const modeSpec = parseDownloadMode(String(fd.get("mode") || "per_day"));
          const q = String(batchQSel ? batchQSel.value : (canHd() ? "main" : "sub"));
          await launchExportJob(
            {
              camera_ids: selectedIds,
              date_from: String(fd.get("date_from") || ""),
              time_from: String(fd.get("time_from") || "00:00:00"),
              date_to: String(fd.get("date_to") || ""),
              time_to: String(fd.get("time_to") || "23:59:59"),
              quality: q,
              chunk_minutes: modeSpec.chunk_minutes,
              merge_mode: modeSpec.merge_mode,
            },
            body.querySelector("#batch-submit-btn")
          );
        };

        // If a previous export job is still active or ready, resume displaying it
        if (arch.activeExportJobId) {
          const resumeId = arch.activeExportJobId;
          api(`/api/archive/export/jobs/${encodeURIComponent(resumeId)}`)
            .then((st) => {
              if (!modalAlive) return;
              if (st.status === "running" || st.status === "ready") {
                renderJobState(st);
                if (st.status === "running") {
                  pollTimer = setTimeout(() => pollJob(resumeId), 1000);
                }
              } else {
                arch.activeExportJobId = null;
              }
            })
            .catch(() => {
              arch.activeExportJobId = null;
            });
        }
      },
      { wide: true, onClose: stopPolling }
    );
  }

  // ---------- Wire Events Once ----------
  function initEvents() {
    if (arch.initialized) return;
    arch.initialized = true;

    const video = $("#archive-video");
    const videoWrap = $("#archive-video-wrap");
    const zoomResetBtn = $("#arch-btn-zoom-reset");

    const clearWaitTimer = () => {
      if (arch.waitTimer) {
        clearTimeout(arch.waitTimer);
        arch.waitTimer = null;
      }
      if (arch.stallTimer) {
        clearTimeout(arch.stallTimer);
        arch.stallTimer = null;
      }
    };

    const advanceAfterClipEnd = () => {
      if (arch.playStartSec === null) return false;
      const elapsed = Math.max(2, (video.currentTime || 0) - (arch.mediaBaseOffset || 0));
      const nextSec = Math.floor(arch.playStartSec + elapsed) + 1;
      if (nextSec < 86385) {
        const nextRes = resolveRecordedSecond(nextSec, "forward");
        if (nextRes && nextRes.sec !== null && nextRes.sec > arch.playStartSec + 1) {
          if (nextRes.jumped) {
            scrollTimelineToSec(nextRes.sec);
            toast(`⏭ ${window.CctvI18n.t("Пропущена пустота →", "Skipped empty gap →")} ${secToHMS(nextRes.sec)}`);
          }
          playFromSecond(nextRes.sec, false);
          return true;
        }
      }
      setOverlay(window.CctvI18n.t("Записи за этот день закончились", "End of recordings for this day"));
      return false;
    };

    const tryRecoverBufferingStall = () => {
      if (arch.playStartSec === null || video.paused || document.hidden) return;
      if (video.readyState >= 3 && video.videoWidth > 0 && video.currentTime > arch.lastProgressCt + 0.05) {
        setOverlay(null);
        return;
      }
      // 1. Jump over any buffered range gap regardless of size
      try {
        if (video.buffered && video.buffered.length > 0) {
          const ct = video.currentTime;
          for (let i = 0; i < video.buffered.length; i++) {
            const bSt = video.buffered.start(i);
            const bEn = video.buffered.end(i);
            if (bSt > ct + 0.05) {
              video.currentTime = bSt + 0.02;
              video.play().catch(() => {});
              return;
            }
            if (ct < bSt - 0.05 && bEn > bSt) {
              video.currentTime = bSt + 0.02;
              video.play().catch(() => {});
              return;
            }
          }
          // 2. If stream finished downloading and we reached end of buffer, advance to next segment
          const lastEnd = video.buffered.end(video.buffered.length - 1);
          if (arch.streamReaderDone && ct >= lastEnd - 1.5) {
            advanceAfterClipEnd();
            return;
          }
        }
      } catch {}

      // 3. Stream stalled mid-transfer (e.g. NVR hiccup / server restart): retry once, then advance or report clearly
      const curSec = Math.floor(arch.currentSec !== null ? arch.currentSec : arch.playStartSec);
      if (arch.stallRetries < 1) {
        arch.stallRetries += 1;
        const target = resolveRecordedSecond(curSec, "forward");
        if (target && target.sec !== null) {
          playFromSecond(target.sec, false, 1);
          return;
        }
      }
      const nextRes = resolveRecordedSecond(curSec + 5, "forward");
      if (nextRes && nextRes.sec !== null && nextRes.sec > curSec + 2 && nextRes.jumped) {
        arch.stallRetries = 0;
        scrollTimelineToSec(nextRes.sec);
        toast(`⏭ ${window.CctvI18n.t("Пропущен сбойный участок →", "Skipped stalled section →")} ${secToHMS(nextRes.sec)}`);
        playFromSecond(nextRes.sec, false, 1);
        return;
      }
      stopVideo();
      setOverlay(window.CctvI18n.t("Буферизация прервалась — нажмите ▶ или выберите другой участок таймлайна", "Buffering timed out — press ▶ or pick another section of the timeline"));
    };
    arch._tryRecoverBufferingStall = tryRecoverBufferingStall;

    const startProgressWatchdog = () => {
      if (arch.progressWatchdog) {
        clearInterval(arch.progressWatchdog);
        arch.progressWatchdog = null;
      }
      arch.lastWatchdogCt = Number.isFinite(video.currentTime) ? video.currentTime : -1;
      arch.lastWatchdogAt = Date.now();
      arch.progressWatchdog = setInterval(() => {
        if (arch.playStartSec === null || video.paused || document.hidden) return;
        const ct = Number.isFinite(video.currentTime) ? video.currentTime : 0;
        const now = Date.now();
        if (ct > arch.lastWatchdogCt + 0.05) {
          arch.lastWatchdogCt = ct;
          arch.lastWatchdogAt = now;
        } else if (now - arch.lastWatchdogAt > 7000) {
          arch.lastWatchdogAt = now;
          tryRecoverBufferingStall();
        }
      }, 3000);
    };

    const scheduleBufferingWatchdog = () => {
      clearWaitTimer();
      if (arch.playStartSec === null || video.paused || document.hidden) return;
      const mySession = arch.playSessionId;
      arch.waitTimer = setTimeout(() => {
        arch.waitTimer = null;
        if (mySession !== arch.playSessionId || arch.playStartSec === null || video.paused || document.hidden) return;
        if (video.readyState < 3 || video.videoWidth === 0) {
          setOverlay(window.CctvI18n.t("Буферизация...", "Buffering..."));
        }
      }, 450);
      arch.stallTimer = setTimeout(() => {
        arch.stallTimer = null;
        if (mySession !== arch.playSessionId || arch.playStartSec === null || video.paused || document.hidden) return;
        tryRecoverBufferingStall();
      }, 5500);
    };

    video.addEventListener("playing", () => {
      clearWaitTimer();
      setOverlay(null);
      video.playbackRate = arch.speed;
      updatePlayBtn();
      startProgressWatchdog();
    });
    video.addEventListener("loadeddata", () => {
      if (video.videoWidth > 0 && !video.paused) {
        clearWaitTimer();
        setOverlay(null);
      }
    });
    video.addEventListener("pause", () => {
      clearWaitTimer();
      if (arch.progressWatchdog) {
        clearInterval(arch.progressWatchdog);
        arch.progressWatchdog = null;
      }
      updatePlayBtn();
    });
    video.addEventListener("waiting", () => {
      if (arch.playStartSec !== null && video.buffered && video.buffered.length > 0) {
        const ct = video.currentTime;
        for (let i = 0; i < video.buffered.length - 1; i++) {
          const gapStart = video.buffered.end(i);
          const gapEnd = video.buffered.start(i + 1);
          if (ct >= gapStart - 0.3 && ct < gapEnd) {
            video.currentTime = gapEnd + 0.02;
            video.play().catch(() => {});
            return;
          }
        }
      }
      if (arch.playStartSec !== null && !video.paused && (video.readyState < 3 || video.videoWidth === 0)) {
        scheduleBufferingWatchdog();
      }
    });
    video.addEventListener("stalled", () => {
      if (arch.playStartSec !== null && !video.paused && !document.hidden && video.readyState < 3) {
        scheduleBufferingWatchdog();
      }
    });
    video.addEventListener("canplay", () => {
      clearWaitTimer();
      setOverlay(null);
    });
    video.addEventListener("error", () => {
      clearWaitTimer();
      if (arch.playStartSec !== null) {
        const cur = arch.currentSec !== null ? arch.currentSec : arch.playStartSec;
        const nextRes = resolveRecordedSecond(cur + 5, "forward");
        if (nextRes && nextRes.sec !== null && nextRes.sec > cur + 2 && nextRes.jumped) {
          playFromSecond(nextRes.sec, false, 1);
          return;
        }
        setOverlay(window.CctvI18n.t("Не удалось загрузить видео на выбранное время — попробуйте другой участок таймлайна", "Could not load video at the selected time. Try a different section of the timeline."));
      }
    });
    video.addEventListener("timeupdate", () => {
      if (arch.playStartSec === null || Number.isNaN(video.currentTime)) return;
      const progressed = video.currentTime > arch.lastProgressCt + 0.05;
      if (progressed) {
        arch.lastProgressCt = video.currentTime;
        if (video.currentTime - (arch.mediaBaseOffset || 0) > 1.5) {
          arch.stallRetries = 0;
        }
      }
      if (!video.paused && video.videoWidth > 0 && (video.readyState >= 3 || (video.readyState >= 2 && progressed))) {
        clearWaitTimer();
        setOverlay(null);
      }
      const elapsed = Math.max(0, video.currentTime - (arch.mediaBaseOffset || 0));
      arch.currentSec = Math.min(86399, arch.playStartSec + elapsed);
      updateClockDisplay(arch.currentSec);

      // Only auto-skip in timeupdate if both far past recorded interval AND video buffer is nearly drained
      // (avoids cutting off VFR clips early when wall clock slightly outpaces video PTS)
      if (!video.paused && arch.segments.length > 0 && elapsed > 4) {
        const curIv = findIntervalContaining(arch.currentSec);
        const recentIv = findIntervalContaining(arch.currentSec - 4);
        let aheadSec = 999;
        try {
          if (video.buffered && video.buffered.length > 0) {
            aheadSec = video.buffered.end(video.buffered.length - 1) - video.currentTime;
          }
        } catch {}
        if (!curIv && !recentIv && aheadSec < 1.0) {
          const nextRes = resolveRecordedSecond(arch.currentSec + 1, "forward");
          if (nextRes && nextRes.sec !== null && nextRes.sec > arch.currentSec + 3) {
            scrollTimelineToSec(nextRes.sec);
            toast(`⏭ ${window.CctvI18n.t("Пропущена пустота →", "Skipped empty gap →")} ${secToHMS(nextRes.sec)}`);
            playFromSecond(nextRes.sec, false);
          }
        }
      }
    });
    video.addEventListener("ended", () => {
      clearWaitTimer();
      advanceAfterClipEnd();
    });

    // Archive tab visibility: pause immediately when hidden; if hidden >20s, tear down
    // the backend archive stream/ffmpeg slot and resume cleanly from the exact second on return.
    document.addEventListener("visibilitychange", () => {
      const viewArch = $("#view-archive");
      const isArchiveVisible = Boolean(viewArch && !viewArch.classList.contains("hidden"));
      if (!isArchiveVisible) return;
      if (document.hidden) {
        stopEventsAnalysis();
        if (arch.playStartSec !== null) {
          const wasPlaying = !video.paused;
          arch.bgResumeWasPlaying = wasPlaying;
          arch.bgResumeSec = arch.currentSec !== null ? Math.floor(arch.currentSec) : arch.playStartSec;
          if (wasPlaying) video.pause();
          clearBgArchiveTimer();
          arch.bgPauseTimer = setTimeout(() => {
            arch.bgPauseTimer = null;
            if (!document.hidden) return;
            stopVideo(true);
          }, 20000);
        }
      } else {
        clearBgArchiveTimer();
        if (arch.bgResumeSec !== null) {
          const resumeSec = arch.bgResumeSec;
          const shouldPlay = arch.bgResumeWasPlaying;
          arch.bgResumeSec = null;
          arch.bgResumeWasPlaying = false;
          if (arch.playStartSec !== null && video.src) {
            if (shouldPlay) video.play().catch(() => {});
          } else if (shouldPlay && arch.selectedCamId) {
            playFromSecond(resumeSec, false);
          }
        }
      }
    });

    // Transport buttons
    $("#arch-btn-play").onclick = () => {
      if (!video.src) {
        if (arch.currentSec !== null) playFromSecond(arch.currentSec);
        return;
      }
      if (video.paused) video.play().catch(() => {});
      else video.pause();
    };
    $("#arch-btn-back30").onclick = () => seekRelative(-30);
    $("#arch-btn-back10").onclick = () => seekRelative(-10);
    $("#arch-btn-fwd10").onclick = () => seekRelative(10);
    $("#arch-btn-fwd30").onclick = () => seekRelative(30);

    // Speed buttons
    $$("#arch-speed-group button").forEach((btn) => {
      btn.onclick = () => {
        arch.speed = Number(btn.dataset.speed) || 1;
        $$("#arch-speed-group button").forEach((b) => b.classList.toggle("active", b === btn));
        video.playbackRate = arch.speed;
      };
    });

    // Quality selector (SD / HD) — shared between normal bar and fullscreen overlay bar
    const syncArchQualityUi = () => {
      $$("#arch-quality-group button").forEach((b) =>
        b.classList.toggle("active", b.dataset.quality === arch.quality)
      );
      const fsQ = $("#arch-fs-q-btn");
      if (fsQ) {
        fsQ.textContent = arch.quality === "sub" ? "SD" : "HD";
        fsQ.classList.toggle("is-hd", arch.quality === "main");
      }
    };
    const setArchiveQuality = (nextQ) => {
      const q = nextQ === "main" ? "main" : "sub";
      if (q === "main" && !canHd()) return;
      if (arch.quality === q) return;
      arch.quality = q;
      syncArchQualityUi();
      if (arch.currentSec !== null) playFromSecond(arch.currentSec, false);
    };
    $$("#arch-quality-group button").forEach((btn) => {
      btn.onclick = () => setArchiveQuality(btn.dataset.quality);
    });
    const fsQBtn = $("#arch-fs-q-btn");
    if (fsQBtn) {
      fsQBtn.onclick = (e) => {
        e.stopPropagation();
        setArchiveQuality(arch.quality === "sub" ? "main" : "sub");
      };
    }

    // Mute toggle
    video.muted = true;
    const toggleArchMute = () => {
      video.muted = !video.muted;
      const ic = video.muted ? "🔇" : "🔊";
      $("#arch-btn-mute").textContent = ic;
      const fm = $("#arch-fs-mute");
      if (fm) fm.textContent = ic;
    };
    $("#arch-btn-mute").onclick = toggleArchMute;
    const fsMuteBtn = $("#arch-fs-mute");
    if (fsMuteBtn) fsMuteBtn.onclick = (e) => { e.stopPropagation(); toggleArchMute(); };

    // Fullscreen overlay transport controls
    const fsBack10 = $("#arch-fs-back10");
    if (fsBack10) fsBack10.onclick = (e) => { e.stopPropagation(); seekRelative(-10); };
    const fsFwd10 = $("#arch-fs-fwd10");
    if (fsFwd10) fsFwd10.onclick = (e) => { e.stopPropagation(); seekRelative(10); };
    const fsPlayBtn = $("#arch-fs-play");
    if (fsPlayBtn) fsPlayBtn.onclick = (e) => { e.stopPropagation(); $("#arch-btn-play").click(); };
    const fsSnapBtn = $("#arch-fs-snap");
    if (fsSnapBtn) fsSnapBtn.onclick = (e) => { e.stopPropagation(); $("#arch-btn-snap").click(); };
    video.addEventListener("play", () => { if (fsPlayBtn) fsPlayBtn.textContent = "⏸"; });
    video.addEventListener("pause", () => { if (fsPlayBtn) fsPlayBtn.textContent = "▶"; });

    // Screenshot JPG
    $("#arch-btn-snap").onclick = () => {
      const cam = getSelectedCam();
      if (!cam || !video.videoWidth) {
        toast(window.CctvI18n.t("Нет активного кадра для снимка", "No active frame to capture"));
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
          const safe = String(cam.name).replace(/[^a-zA-Z0-9а-яА-ЯёЁ_-]+/g, "_");
          const ts = `${arch.selectedDate}_${secToHMS(arch.currentSec || 0).replace(/:/g, "-")}`;
          a.download = `${safe}_archive_${ts}.jpg`;
          a.click();
          setTimeout(() => URL.revokeObjectURL(url), 2000);
          toast(`${window.CctvI18n.t("Снимок архива сохранён (", "Archive snapshot saved (")}${secToHMS(arch.currentSec || 0)})`);
        },
        "image/jpeg",
        0.92
      );
    };

    // Download MP4 / Batch Export by cameras & dates
    $("#arch-btn-download").onclick = () =>
      openDownloadModal(canDownloadCamera(getSelectedCam()) ? "clip" : "batch");
    const batchExportBtn = $("#arch-btn-batch-export");
    if (batchExportBtn) {
      batchExportBtn.onclick = () => openDownloadModal("batch");
    }

    // Fullscreen + wheel zoom (1x-6x) & pan
    const applyZoom = () => {
      if (arch.dz <= 1.01) {
        arch.dz = 1;
        arch.panX = 0;
        arch.panY = 0;
        video.style.transform = "";
        videoWrap.classList.remove("zoomed");
        zoomResetBtn.classList.add("hidden");
      } else {
        const maxX = (videoWrap.clientWidth * (arch.dz - 1)) / (2 * arch.dz);
        const maxY = (videoWrap.clientHeight * (arch.dz - 1)) / (2 * arch.dz);
        arch.panX = Math.max(-maxX, Math.min(maxX, arch.panX));
        arch.panY = Math.max(-maxY, Math.min(maxY, arch.panY));
        video.style.transform = `scale(${arch.dz.toFixed(2)}) translate(${arch.panX.toFixed(1)}px, ${arch.panY.toFixed(1)}px)`;
        videoWrap.classList.add("zoomed");
        zoomResetBtn.textContent = `${arch.dz.toFixed(1)}×`;
        zoomResetBtn.classList.remove("hidden");
      }
    };
    const isFs = () =>
      document.fullscreenElement === videoWrap || videoWrap.classList.contains("is-pseudo-fs");
    let archFsTapTimer = null;
    const showArchFsBarBriefly = () => {
      videoWrap.classList.add("fs-controls-visible");
      if (archFsTapTimer) clearTimeout(archFsTapTimer);
      archFsTapTimer = setTimeout(() => {
        videoWrap.classList.remove("fs-controls-visible");
      }, 4200);
    };
    const toggleArchFs = () => {
      if (document.fullscreenElement === videoWrap) {
        document.exitFullscreen().catch(() => {});
      } else if (videoWrap.classList.contains("is-pseudo-fs")) {
        videoWrap.classList.remove("is-pseudo-fs", "fs-controls-visible");
        if (arch.dz !== 1) { arch.dz = 1; applyZoom(); }
      } else if (videoWrap.requestFullscreen) {
        videoWrap.requestFullscreen().then(() => {
          showArchFsBarBriefly();
        }).catch(() => {
          videoWrap.classList.add("is-pseudo-fs");
          showArchFsBarBriefly();
        });
      } else {
        videoWrap.classList.add("is-pseudo-fs");
        showArchFsBarBriefly();
      }
    };
    $("#arch-btn-fs").onclick = toggleArchFs;
    const fsExitBtn = $("#arch-fs-exit");
    if (fsExitBtn) fsExitBtn.onclick = (e) => { e.stopPropagation(); toggleArchFs(); };
    videoWrap.addEventListener("click", (e) => {
      if (!isFs()) return;
      if (e.target.closest(".arch-fs-bar") || e.target === zoomResetBtn) return;
      if (videoWrap.classList.contains("fs-controls-visible")) {
        videoWrap.classList.remove("fs-controls-visible");
        if (archFsTapTimer) clearTimeout(archFsTapTimer);
      } else {
        showArchFsBarBriefly();
      }
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && videoWrap.classList.contains("is-pseudo-fs")) {
        videoWrap.classList.remove("is-pseudo-fs", "fs-controls-visible");
        if (arch.dz !== 1) { arch.dz = 1; applyZoom(); }
      }
    });
    videoWrap.addEventListener("dblclick", (e) => {
      if (e.target.closest(".arch-fs-bar")) return;
      toggleArchFs();
    });
    videoWrap.addEventListener(
      "wheel",
      (e) => {
        if (!isFs()) return;
        e.preventDefault();
        arch.dz = Math.max(1, Math.min(6, arch.dz + (e.deltaY < 0 ? 0.35 : -0.35)));
        applyZoom();
      },
      { passive: false }
    );
    videoWrap.addEventListener("fullscreenchange", () => {
      if (!isFs() && arch.dz !== 1) {
        arch.dz = 1;
        applyZoom();
      }
    });
    videoWrap.addEventListener("mousedown", (e) => {
      if (arch.dz <= 1 || e.target === zoomResetBtn) return;
      arch.panning = true;
      arch.panStartX = e.clientX - arch.panX * arch.dz;
      arch.panStartY = e.clientY - arch.panY * arch.dz;
      e.preventDefault();
    });
    window.addEventListener("mousemove", (e) => {
      if (!arch.panning) return;
      arch.panX = (e.clientX - arch.panStartX) / arch.dz;
      arch.panY = (e.clientY - arch.panStartY) / arch.dz;
      applyZoom();
    });
    window.addEventListener("mouseup", () => {
      arch.panning = false;
    });
    zoomResetBtn.onclick = () => {
      arch.dz = 1;
      applyZoom();
    };

    // Calendar month navigation
    $("#arch-cal-prev").onclick = () => {
      arch.calMonth -= 1;
      if (arch.calMonth < 1) {
        arch.calMonth = 12;
        arch.calYear -= 1;
      }
      renderCalendar();
      if (arch.selectedCamId) loadCalendarDays(arch.selectedCamId, arch.calYear, arch.calMonth);
    };
    $("#arch-cal-next").onclick = () => {
      arch.calMonth += 1;
      if (arch.calMonth > 12) {
        arch.calMonth = 1;
        arch.calYear += 1;
      }
      renderCalendar();
      if (arch.selectedCamId) loadCalendarDays(arch.selectedCamId, arch.calYear, arch.calMonth);
    };

    // Timeline Zoom
    $$("#arch-zoom-group button").forEach((btn) => {
      btn.onclick = () => {
        arch.zoom = Number(btn.dataset.zoom) || 1;
        $$("#arch-zoom-group button").forEach((b) => b.classList.toggle("active", b === btn));
        renderTimeline();
        if (arch.currentSec !== null) scrollTimelineToSec(arch.currentSec);
      };
    });

    // Jump time input & Latest button
    $("#arch-jump-time").addEventListener("change", (e) => {
      const s = hmsToSec(e.target.value);
      if (s !== null && arch.selectedCamId) {
        scrollTimelineToSec(s);
        playFromSecond(s, "nearest");
      }
    });
    $("#arch-btn-latest").onclick = () => {
      if (!arch.segments.length) return;
      const last = arch.segments[arch.segments.length - 1];
      const s = Math.max(last.start, last.end - 60);
      scrollTimelineToSec(s);
      playFromSecond(s, "nearest");
    };

    // Rail tabs (Timeline / Recorder Events) & Event filters
    $$("#arch-rail-tabs .arch-rail-tab").forEach((btn) => {
      btn.onclick = () => switchRailTab(btn.dataset.railTab);
    });
    $$("#arch-ev-filters .arch-ev-fbtn").forEach((btn) => {
      btn.onclick = () => {
        arch.eventsFilter = btn.dataset.evFilter || "all";
        $$("#arch-ev-filters .arch-ev-fbtn").forEach((b) => b.classList.toggle("active", b === btn));
        renderEventsPanel();
      };
    });
    const scanAllBtn = $("#arch-ev-scan-all");
    if (scanAllBtn) {
      scanAllBtn.onclick = () => {
        if (arch.events.some((e) => !e.analyzed)) {
          analyzeEventsBatch(arch.events.length);
        } else {
          toast(window.CctvI18n.t("Все превью за этот день уже загружены", "All previews for this day are already loaded"));
        }
      };
    }
    const stopEvBtn = $("#arch-ev-stop");
    if (stopEvBtn) stopEvBtn.onclick = stopEventsAnalysis;

    const prevEvBtn = $("#arch-btn-prev-ev");
    const nextEvBtn = $("#arch-btn-next-ev");
    if (prevEvBtn) prevEvBtn.onclick = () => jumpToAdjacentEvent(-1);
    if (nextEvBtn) nextEvBtn.onclick = () => jumpToAdjacentEvent(1);

    // Progressive infinite-scroll analysis as user scrolls down Events feed
    const evListEl = $("#arch-ev-list");
    if (evListEl) {
      evListEl.addEventListener("scroll", () => {
        if (arch.eventsAnalyzing || arch.railTab !== "events") return;
        const nearBottom = evListEl.scrollTop + evListEl.clientHeight >= evListEl.scrollHeight - 240;
        if (nearBottom && arch.events.some((e) => !e.analyzed)) {
          analyzeEventsBatch(8);
        }
      });
    }

    // Mobile calendar drawer toggle (keeps video + timeline/events immediately visible on phones)
    const mobCalToggle = $("#arch-mobile-cal-toggle");
    if (mobCalToggle) {
      mobCalToggle.onclick = () => {
        const calCard = document.querySelector(".arch-calendar-card");
        if (calCard) calCard.classList.toggle("mob-cal-open");
      };
    }

    // Pinch-to-zoom (2 fingers) & touch pan on Archive video for mobile
    let archPinchDist0 = 0;
    let archPinchZoom0 = 1;
    let archTouchPan = false;
    let archTouchPanX = 0;
    let archTouchPanY = 0;
    videoWrap.addEventListener("touchstart", (e) => {
      if (e.target.closest(".arch-fs-bar") || e.target === zoomResetBtn) return;
      if (e.touches.length === 2) {
        archTouchPan = false;
        archPinchDist0 = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        archPinchZoom0 = arch.dz || 1;
      } else if (e.touches.length === 1 && arch.dz > 1.01) {
        archTouchPan = true;
        archTouchPanX = e.touches[0].clientX - arch.panX * arch.dz;
        archTouchPanY = e.touches[0].clientY - arch.panY * arch.dz;
      }
    }, { passive: true });
    videoWrap.addEventListener("touchmove", (e) => {
      if (e.touches.length === 2 && archPinchDist0 > 10) {
        e.preventDefault();
        const dist = Math.hypot(
          e.touches[0].clientX - e.touches[1].clientX,
          e.touches[0].clientY - e.touches[1].clientY
        );
        arch.dz = Math.max(1, Math.min(5, archPinchZoom0 * (dist / archPinchDist0)));
        applyZoom();
      } else if (archTouchPan && e.touches.length === 1 && arch.dz > 1.01) {
        e.preventDefault();
        arch.panX = (e.touches[0].clientX - archTouchPanX) / arch.dz;
        arch.panY = (e.touches[0].clientY - archTouchPanY) / arch.dz;
        applyZoom();
      }
    }, { passive: false });
    videoWrap.addEventListener("touchend", () => {
      archPinchDist0 = 0;
      archTouchPan = false;
    });

    // Interactive Vertical Timeline Scrubbing (mouse + touch)
    const track = $("#arch-timeline-track");
    const hoverEl = $("#arch-tl-hover");
    const hoverTag = $("#arch-tl-hover-tag");

    const secFromClientY = (clientY) => {
      const rect = track.getBoundingClientRect();
      const y = clientY - rect.top;
      return { y: Math.max(0, Math.min(rect.height, y)), sec: yToSec(y, rect.height) };
    };
    const secFromMouseEvent = (e) => secFromClientY(e.clientY);

    track.addEventListener("mousemove", (e) => {
      const { y, sec } = secFromMouseEvent(e);
      hoverEl.style.top = `${y}px`;
      hoverTag.textContent = secToHMS(sec);
      hoverEl.classList.remove("hidden");
      if (arch.draggingTl) {
        arch.currentSec = sec;
        updateClockDisplay(sec);
      }
    });
    track.addEventListener("mouseleave", () => {
      hoverEl.classList.add("hidden");
    });
    track.addEventListener("mousedown", (e) => {
      if (!arch.selectedCamId) return;
      arch.draggingTl = true;
      const { sec } = secFromMouseEvent(e);
      arch.currentSec = sec;
      updateClockDisplay(sec);
      e.preventDefault();
    });
    window.addEventListener("mouseup", (e) => {
      if (!arch.draggingTl) return;
      arch.draggingTl = false;
      if (arch.selectedCamId && arch.currentSec !== null) {
        playFromSecond(arch.currentSec, "nearest");
      }
    });

    // Touch tap/scrub on Archive timeline (distinct from vertical scroll)
    let tlTouchStartY = 0;
    let tlTouchMoved = false;
    track.addEventListener("touchstart", (e) => {
      if (!arch.selectedCamId || e.touches.length !== 1) return;
      tlTouchStartY = e.touches[0].clientY;
      tlTouchMoved = false;
    }, { passive: true });
    track.addEventListener("touchmove", (e) => {
      if (e.touches.length !== 1) return;
      if (Math.abs(e.touches[0].clientY - tlTouchStartY) > 10) tlTouchMoved = true;
    }, { passive: true });
    track.addEventListener("touchend", (e) => {
      if (!arch.selectedCamId || tlTouchMoved || !e.changedTouches || !e.changedTouches.length) return;
      const { sec } = secFromClientY(e.changedTouches[0].clientY);
      arch.currentSec = sec;
      updateClockDisplay(sec);
      playFromSecond(sec, "nearest");
    });
  }

  window.CCTVArchive = {
    init(helpers) {
      arch.helpers = helpers;
      initEvents();
    },
    async open({ user, cameras, cameraId = null }) {
      initEvents();
      arch.user = user;
      arch.cameras = cameras || [];
      renderArchiveSidebar();
      renderCalendar();

      // Choose target camera: requested cameraId, or previous selection, or first archive-capable camera
      let targetId = cameraId || arch.selectedCamId;
      const isValid = (id) => {
        const c = arch.cameras.find((x) => x.id === id);
        return (
          c &&
          (user.role === "admin" || c.can_archive) &&
          (c.archive_support === "full" || c.archive_support === "partial")
        );
      };
      if (!isValid(targetId)) {
        const firstOk = arch.cameras.find(
          (c) =>
            (user.role === "admin" || c.can_archive) &&
            (c.archive_support === "full" || c.archive_support === "partial")
        );
        targetId = firstOk ? firstOk.id : null;
      }

      if (targetId) {
        await selectCamera(targetId);
      } else {
        stopVideo();
        setOverlay(window.CctvI18n.t("Нет доступных камер с поддержкой архива", "No accessible archive-capable cameras"));
      }
    },
    stop() {
      stopVideo();
      stopEventsAnalysis();
    },
    // Programmatic helpers (used by diagnostics / automation)
    playAt(sec, quality) {
      if (quality === "main" || quality === "sub") arch.quality = canHd() ? quality : "sub";
      return playFromSecond(sec, true);
    },
    state() {
      const v = $("#archive-video");
      return {
        camId: arch.selectedCamId,
        date: arch.selectedDate,
        quality: arch.quality,
        segments: arch.segments.length,
        readyState: v ? v.readyState : -1,
        paused: v ? v.paused : null,
        currentTime: v ? v.currentTime : 0,
        width: v ? v.videoWidth : 0,
        height: v ? v.videoHeight : 0,
        overlay: ($("#archive-overlay") && !$("#archive-overlay").classList.contains("hidden"))
          ? $("#archive-overlay").textContent : null,
      };
    },
  };
})();
