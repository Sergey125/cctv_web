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
      .replace(/"/g, "&quot;");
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

  function stopVideo() {
    arch.playSessionId += 1;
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
    if (sec === null || sec === undefined) {
      if (el) el.textContent = `${fmtDisplayDate(arch.selectedDate)} --:--:--`;
      return;
    }
    const hms = secToHMS(sec);
    if (el) el.textContent = `${fmtDisplayDate(arch.selectedDate)} ${hms}`;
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
          item.addEventListener("click", () => selectCamera(cam.id));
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
      const el = document.createElement("div");
      el.className = `arch-tl-seg ${seg.type === "motion" ? "motion" : "continuous"}`;
      el.style.top = `${yTop}px`;
      el.style.height = `${h}px`;
      bars.appendChild(el);
      if (seg.type !== "motion") totalRecSec += seg.end - seg.start;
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

    // Quality selector (SD / HD) only when recorder supports both archive streams and user has HD permission
    const qGroup = $("#arch-quality-group");
    const supportsDualStream = cam.archive_driver === "devline";
    const showQuality = supportsDualStream && canHd();
    if (qGroup) qGroup.classList.toggle("hidden", !showQuality);
    if (!supportsDualStream) {
      arch.quality = "main";
    } else if (!canHd()) {
      arch.quality = "sub";
    }
    $$("#arch-quality-group button").forEach((b) =>
      b.classList.toggle("active", b.dataset.quality === arch.quality)
    );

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
      const lastSeg = arch.segments[arch.segments.length - 1];
      const startSec = Math.max(lastSeg.start, lastSeg.end - 120);
      scrollTimelineToSec(startSec);
      playFromSecond(startSec);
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
      updateClockDisplay(null);
      setOverlay(window.CctvI18n.t(`Записей за ${fmtDisplayDate(initDate)} нет`, `No recordings for ${fmtDisplayDate(initDate)}`));
    }
  }

  async function selectDate(isoDate) {
    arch.selectedDate = isoDate;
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
    arch.segments = [];
    renderTimeline();
    setOverlay(window.CctvI18n.t("Загрузка таймлайна...", "Loading timeline..."));

    try {
      const res = await api(`/api/archive/${reqCamId}/timeline?date=${isoDate}`);
      if (arch.selectedCamId !== reqCamId || arch.selectedDate !== isoDate) return;
      arch.segments = (res && res.segments) || [];
      renderTimeline();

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
      playFromSecond(startSec);
    } catch (err) {
      setOverlay(window.CctvI18n.t("Ошибка загрузки таймлайна: ", "Could not load timeline: ") + window.CctvI18n.error(err.message));
    }
  }

  function findSegmentAtOrAfter(sec) {
    if (!arch.segments.length) return null;
    for (const s of arch.segments) {
      if (sec >= s.start && sec < s.end) return { sec, seg: s };
    }
    // Find nearest next segment, or previous if beyond end
    for (const s of arch.segments) {
      if (s.start >= sec) return { sec: s.start, seg: s };
    }
    const last = arch.segments[arch.segments.length - 1];
    return { sec: Math.max(last.start, last.end - 30), seg: last };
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
    const hasAudio = findBytes(buf, [0x6d, 0x70, 0x34, 0x61]) !== -1; // "mp4a"
    if (hasAudio) {
      const withAudio = `video/mp4; codecs="${vCodec}, mp4a.40.2"`;
      if (window.MediaSource && MediaSource.isTypeSupported(withAudio)) return withAudio;
    }
    const videoOnly = `video/mp4; codecs="${vCodec}"`;
    if (window.MediaSource && MediaSource.isTypeSupported(videoOnly)) return videoOnly;
    return 'video/mp4; codecs="avc1.4d002a"';
  }

  function concatUint8(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  async function playFromSecond(sec, autoSnap = false) {
    const cam = getSelectedCam();
    const video = $("#archive-video");
    if (!cam || !video) return;

    let targetSec = Math.max(0, Math.min(86390, Math.floor(sec)));
    if (autoSnap && arch.segments.length > 0) {
      const found = findSegmentAtOrAfter(targetSec);
      if (found) targetSec = found.sec;
    }

    stopVideo();
    const sessionId = arch.playSessionId;
    const ctrl = new AbortController();
    arch.abortCtrl = ctrl;

    arch.playStartSec = targetSec;
    arch.mediaBaseOffset = 0;
    arch.currentSec = targetSec;
    updateClockDisplay(targetSec);

    const startParam = `${arch.selectedDate}T${secToHMS(targetSec)}`;
    const q = canHd() ? arch.quality : "sub";
    const url = `/api/archive/${cam.id}/stream?start=${encodeURIComponent(startParam)}&duration=${arch.segmentDuration}&quality=${q}&_=${Date.now()}`;

    setOverlay(`${window.CctvI18n.t("Загрузка записи с", "Loading recording from")} ${secToHMS(targetSec)}...`);

    // Fallback to direct <video src> only if MediaSource is unavailable
    if (!window.MediaSource) {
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
      let initBuf = new Uint8Array(0);
      let streamDone = false;

      // Read initial bytes until we have the moov/avcC or hvcC header (or stream ends)
      const hasCodecBox = (b) =>
        findBytes(b, [0x61, 0x76, 0x63, 0x43]) !== -1 || findBytes(b, [0x68, 0x76, 0x63, 0x43]) !== -1;
      while (initBuf.length < 512 || (!hasCodecBox(initBuf) && initBuf.length < 65536)) {
        const { value, done } = await reader.read();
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
        setOverlay(`${window.CctvI18n.t("На", "At")} ${secToHMS(targetSec)} ${window.CctvI18n.t("записи нет — выберите синий участок на шкале", "there is no recording. Select a blue area on the timeline.")}`);
        return;
      }

      const mime = detectMp4Mime(initBuf);
      const ms = new MediaSource();
      const objUrl = URL.createObjectURL(ms);
      arch.objectUrl = objUrl;
      video.src = objUrl;

      await new Promise((resolve, reject) => {
        ms.addEventListener("sourceopen", resolve, { once: true });
        ms.addEventListener("error", reject, { once: true });
      });
      if (sessionId !== arch.playSessionId || ms.readyState !== "open") return;

      const sb = ms.addSourceBuffer(mime);
      sb.addEventListener("error", () => {
        if (sessionId === arch.playSessionId) {
          setOverlay(window.CctvI18n.t("Ошибка декодирования видеопотока в браузере", "Could not decode the video stream in this browser"));
        }
      });
      const queue = [initBuf];
      let startedPlayback = false;
      let readerFinished = streamDone;

      const tryFinish = () => {
        if (readerFinished && queue.length === 0 && !sb.updating && ms.readyState === "open") {
          try { ms.endOfStream(); } catch {}
        }
      };

      const pumpQueue = () => {
        if (sessionId !== arch.playSessionId || ms.readyState !== "open" || sb.updating) return;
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
              const removeEnd = Math.max(sb.buffered.start(0), video.currentTime - 15);
              if (removeEnd > sb.buffered.start(0) + 1) {
                queue.unshift(next);
                try { sb.remove(sb.buffered.start(0), removeEnd); } catch {}
              }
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
            if (ct >= gapStart - 0.25 && ct < gapEnd && gapEnd - gapStart <= 15) {
              video.currentTime = gapEnd + 0.02;
              if (video.paused === false) video.play().catch(() => {});
              return true;
            }
          }
        } catch {}
        return false;
      };

      sb.addEventListener("updateend", () => {
        if (sessionId !== arch.playSessionId) return;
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
              setTimeout(() => {
                if (sessionId !== arch.playSessionId) return;
                const q = video.getVideoPlaybackQuality ? video.getVideoPlaybackQuality() : null;
                const noFrames = video.videoWidth === 0 || (q && q.totalVideoFrames === 0 && video.readyState < 3);
                if (noFrames && video.readyState < 3) {
                  try { ctrl.abort(); } catch {}
                  if (arch.objectUrl) {
                    try { URL.revokeObjectURL(arch.objectUrl); } catch {}
                    arch.objectUrl = null;
                  }
                  video.src = url;
                  video.playbackRate = arch.speed;
                  video.load();
                  video.play().catch(() => {
                    video.muted = true;
                    video.play().catch(() => {});
                  });
                }
              }, 4000);
            }
          } else if (jumpOverBufferGap()) {
            // Skipped across PTS gap between adjacent NVR clips
          } else if (!sb.updating && video.currentTime - bStart > 60) {
            // Drop already-watched media to keep memory low
            try { sb.remove(bStart, video.currentTime - 30); return; } catch {}
          }
        }
        pumpQueue();
      });

      pumpQueue();

      while (!readerFinished) {
        const { value, done } = await reader.read();
        if (sessionId !== arch.playSessionId) {
          try { reader.cancel(); } catch {}
          return;
        }
        if (value && value.length) {
          // Backpressure: some NVRs (Tantos) push archive much faster than realtime.
          // Stop reading while the queue is large OR we already have > 40s buffered ahead,
          // so TCP backpressure throttles ffmpeg/NVR and MSE never hits QuotaExceeded.
          const aheadSec = () => {
            try {
              if (!sb.buffered.length) return 0;
              return sb.buffered.end(sb.buffered.length - 1) - video.currentTime;
            } catch { return 0; }
          };
          while (
            sessionId === arch.playSessionId &&
            (queue.length > 64 || (startedPlayback && aheadSec() > 40))
          ) {
            await new Promise((r) => setTimeout(r, 150));
          }
          if (sessionId !== arch.playSessionId) return;
          queue.push(value);
          pumpQueue();
        }
        if (done) {
          readerFinished = true;
          tryFinish();
        }
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (sessionId === arch.playSessionId) {
        setOverlay(window.CctvI18n.t("Ошибка воспроизведения архива: ", "Archive playback failed: ") + (err ? window.CctvI18n.error(err.message) : ""));
      }
    }
  }

  function seekRelative(deltaSec) {
    if (arch.currentSec === null) return;
    const video = $("#archive-video");
    const targetSec = Math.max(0, Math.min(86390, Math.floor(arch.currentSec + deltaSec)));

    // Instant in-buffer seek if inside currently loaded MP4 chunk!
    if (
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
    playFromSecond(targetSec, false);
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

  function camSupportsArchiveQuality(cam) {
    return Boolean(cam && cam.archive_driver === "devline");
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
    const camById = new Map(dlCams.map((c) => [c.id, c]));

    let pollTimer = null;
    let modalAlive = true;
    const stopPolling = () => {
      modalAlive = false;
      if (pollTimer) {
        clearTimeout(pollTimer);
        pollTimer = null;
      }
    };

    const clipQualityHtml =
      cam && camSupportsArchiveQuality(cam) && canHd()
        ? `<label>${window.CctvI18n.t("Качество", "Quality")}
             <select name="quality">
               <option value="main" selected>${window.CctvI18n.t("HD (основной поток)", "HD (main stream)")}</option>
               <option value="sub">${window.CctvI18n.t("SD (субпоток)", "SD (substream)")}</option>
             </select>
           </label>`
        : cam && camSupportsArchiveQuality(cam)
        ? `<label>${window.CctvI18n.t("Качество", "Quality")}
             <input type="text" value="${window.CctvI18n.t("SD (по правам доступа)", "SD (per permissions)")}" disabled />
           </label>`
        : `<label>${window.CctvI18n.t("Качество", "Quality")}
             <input type="text" value="${window.CctvI18n.t("Исходное качество регистратора (MP4)", "Original recorder quality (MP4)")}" disabled />
           </label>`;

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
          <label id="batch-quality-wrap">${window.CctvI18n.t("Качество (если доступно)", "Quality (if available)")}
            <select name="quality" id="batch-quality-sel">
              <option value="main" selected>${window.CctvI18n.t("HD (основной поток)", "HD (main stream)")}</option>
              <option value="sub">${window.CctvI18n.t("SD (меньше размер)", "SD (smaller size)")}</option>
            </select>
            <input type="text" id="batch-quality-fixed" class="hidden" disabled />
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
            const modeSpec = parseDownloadMode(String(fd.get("mode") || "per_camera"));
            const q = canHd() ? String(fd.get("quality") || "main") : "sub";

            // Fast direct MP4 download when single-file mode on same day <= 30 min
            if (modeSpec.merge_mode !== "chunks" && dFrom === dTo && durSec >= 5 && durSec <= 1800) {
              const url = `/api/archive/${cam.id}/download?start=${encodeURIComponent(`${dFrom}T${tFrom}`)}&duration=${durSec}&quality=${q}`;
              triggerBrowserDownload(url);
              closeModal();
              toast(window.CctvI18n.t("Скачивание MP4 началось...", "MP4 download started..."));
              return;
            }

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
        const batchQFixed = body.querySelector("#batch-quality-fixed");

        const syncBatchCamSelection = () => {
          const checkedIds = Array.from(body.querySelectorAll(".batch-cam-cb:checked")).map((cb) => Number(cb.value));
          if (cntEl) cntEl.textContent = String(checkedIds.length);
          const anySupportsQ = checkedIds.some((id) => camSupportsArchiveQuality(camById.get(id)));
          if (anySupportsQ && canHd()) {
            batchQSel.classList.remove("hidden");
            batchQSel.disabled = false;
            batchQFixed.classList.add("hidden");
          } else {
            batchQSel.classList.add("hidden");
            batchQSel.disabled = true;
            batchQFixed.classList.remove("hidden");
            batchQFixed.value = anySupportsQ
              ? window.CctvI18n.t("SD (по правам доступа)", "SD (per permissions)")
              : window.CctvI18n.t("Исходное качество регистратора", "Original recorder quality");
          }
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
          const q = canHd() && !batchQSel.disabled ? String(batchQSel.value || "main") : (canHd() ? "main" : "sub");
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

    let waitTimer = null;
    const clearWaitTimer = () => {
      if (waitTimer) {
        clearTimeout(waitTimer);
        waitTimer = null;
      }
    };
    video.addEventListener("playing", () => {
      clearWaitTimer();
      setOverlay(null);
      video.playbackRate = arch.speed;
      updatePlayBtn();
    });
    video.addEventListener("pause", updatePlayBtn);
    video.addEventListener("waiting", () => {
      clearWaitTimer();
      if (arch.playStartSec !== null && video.buffered && video.buffered.length > 0) {
        const ct = video.currentTime;
        for (let i = 0; i < video.buffered.length - 1; i++) {
          const gapStart = video.buffered.end(i);
          const gapEnd = video.buffered.start(i + 1);
          if (ct >= gapStart - 0.3 && ct < gapEnd && gapEnd - gapStart <= 15) {
            video.currentTime = gapEnd + 0.02;
            video.play().catch(() => {});
            return;
          }
        }
      }
      if (arch.playStartSec !== null && video.readyState < 3) {
        waitTimer = setTimeout(() => {
          if (arch.playStartSec !== null && video.readyState < 3) {
            setOverlay(window.CctvI18n.t("Буферизация...", "Buffering..."));
          }
        }, 450);
      }
    });
    video.addEventListener("canplay", () => {
      clearWaitTimer();
      setOverlay(null);
    });
    video.addEventListener("error", () => {
      clearWaitTimer();
      if (arch.playStartSec !== null) {
        setOverlay(window.CctvI18n.t("Не удалось загрузить видео на выбранное время — попробуйте другой участок таймлайна", "Could not load video at the selected time. Try a different section of the timeline."));
      }
    });
    video.addEventListener("timeupdate", () => {
      if (arch.playStartSec === null || Number.isNaN(video.currentTime)) return;
      if (!video.paused && video.readyState >= 3) {
        clearWaitTimer();
        setOverlay(null);
      }
      const elapsed = Math.max(0, video.currentTime - (arch.mediaBaseOffset || 0));
      arch.currentSec = Math.min(86399, arch.playStartSec + elapsed);
      updateClockDisplay(arch.currentSec);
    });
    video.addEventListener("ended", () => {
      if (arch.playStartSec === null) return;
      const elapsed = Math.max(10, (video.currentTime || arch.segmentDuration) - (arch.mediaBaseOffset || 0));
      const nextSec = Math.floor(arch.playStartSec + elapsed);
      if (nextSec < 86380) {
        const nextSeg = findSegmentAtOrAfter(nextSec);
        if (nextSeg && nextSeg.sec > arch.playStartSec + 2) {
          playFromSecond(nextSeg.sec, false);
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

    // Quality selector (SD / HD)
    $$("#arch-quality-group button").forEach((btn) => {
      btn.onclick = () => {
        const nextQ = btn.dataset.quality === "main" ? "main" : "sub";
        if (nextQ === "main" && !canHd()) return;
        if (arch.quality === nextQ) return;
        arch.quality = nextQ;
        $$("#arch-quality-group button").forEach((b) =>
          b.classList.toggle("active", b.dataset.quality === arch.quality)
        );
        if (arch.currentSec !== null) playFromSecond(arch.currentSec, false);
      };
    });

    // Mute toggle
    video.muted = true;
    $("#arch-btn-mute").onclick = () => {
      video.muted = !video.muted;
      $("#arch-btn-mute").textContent = video.muted ? "🔇" : "🔊";
    };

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
    const isFs = () => document.fullscreenElement === videoWrap;
    $("#arch-btn-fs").onclick = () => {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else if (videoWrap.requestFullscreen) videoWrap.requestFullscreen().catch(() => {});
    };
    videoWrap.addEventListener("dblclick", () => $("#arch-btn-fs").click());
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
        playFromSecond(s, false);
      }
    });
    $("#arch-btn-latest").onclick = () => {
      if (!arch.segments.length) return;
      const last = arch.segments[arch.segments.length - 1];
      const s = Math.max(last.start, last.end - 60);
      scrollTimelineToSec(s);
      playFromSecond(s, false);
    };

    // Interactive Vertical Timeline Scrubbing (hover + click + drag)
    const track = $("#arch-timeline-track");
    const hoverEl = $("#arch-tl-hover");
    const hoverTag = $("#arch-tl-hover-tag");

    const secFromMouseEvent = (e) => {
      const rect = track.getBoundingClientRect();
      const y = e.clientY - rect.top;
      return { y: Math.max(0, Math.min(rect.height, y)), sec: yToSec(y, rect.height) };
    };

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
        playFromSecond(arch.currentSec, true);
      }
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
