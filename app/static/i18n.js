/* Language selection is local to this browser. Russian remains the default. */
(() => {
  const storageKey = "cctv_language";
  let language = "ru";
  try {
    if (localStorage.getItem(storageKey) === "en") language = "en";
  } catch {
    // Browser storage can be disabled. Keep the default locale.
  }
  const staticEnglish = {
  "CCTV Web — Мониторинг": "CCTV Web — Monitoring",
  "Первичная настройка": "Initial setup",
  "Создайте учётную запись администратора для первого входа": "Create an administrator account to sign in for the first time",
  "Логин администратора": "Administrator username",
  "Имя (опционально)": "First name (optional)",
  "Иван": "John",
  "Фамилия (опционально)": "Last name (optional)",
  "Иванов": "Smith",
  "Пароль (минимум 6 символов)": "Password (at least 6 characters)",
  "Повторите пароль": "Repeat password",
  "Показать пароль": "Show password",
  "Создать администратора и войти": "Create administrator and sign in",
  "или": "or",
  "Восстановить из файла бэкапа (.json)": "Restore from backup file (.json)",
  "Единый просмотр регистраторов и камер": "One interface for recorders and cameras",
  "Логин": "Username",
  "Пароль": "Password",
  "Войти": "Sign in",
  "Нагрузка на сервер (нажмите для подробностей)": "Server load (click for details)",
  "ЦП": "CPU",
  "ОЗУ": "RAM",
  "Мониторинг": "Monitoring",
  "Архив": "Archive",
  "Настройки": "Settings",
  "Язык интерфейса": "Interface language",
  "Личные настройки": "Personal settings",
  "Язык интерфейса и безопасность вашей учётной записи": "Interface language and account security",
  "Пароль учётной записи": "Account password",
  "Сменить пароль": "Change password",
  "Сессии и устройства": "Sessions & devices",
  "💻 Активные устройства": "💻 Active devices",
  "🌿 Авто": "🌿 Auto",
  "⚡ Живой": "⚡ Live",
  "📉 Эконом 1к/с": "📉 Eco 1fps",
  "Версия сервера:": "Server version:",
  "Проверить обновления": "Check for updates",
  "Выйти": "Sign out",
  "Фильтр по регистратору": "Filter by recorder",
  "Все регистраторы": "All recorders",
  "Запустить все (SD)": "Start all (SD)",
  "Запустить все (HD)": "Start all (HD)",
  "Переключить SD ↔ HD": "Switch SD ↔ HD",
  "Остановить все потоки": "Stop all streams",
  "Сетка:": "Grid:",
  "Предыдущая страница": "Previous page",
  "Стр. 1 / 1": "Page 1 / 1",
  "Следующая страница": "Next page",
  "Автопереключение страниц (Карусель / Тур)": "Auto-advance pages (Carousel / Tour)",
  "Тур": "Tour",
  "Интервал карусели": "Carousel interval",
  "10с": "10s",
  "20с": "20s",
  "30с": "30s",
  "60с": "60s",
  "Сохранённые виды (раскладки)": "Saved views (layouts)",
  "— Виды —": "— Views —",
  "Сохранить текущую раскладку как вид": "Save the current layout as a view",
  "Удалить выбранный вид": "Delete selected view",
  "Активно: 0": "Active: 0",
  "Очистить все ячейки": "Clear all cells",
  "Очистить": "Clear",
  "☰ Камеры": "☰ Cameras",
  "Камеры архива": "Archive cameras",
  "Прямой просмотр с регистратора": "Direct playback from recorder",
  "⬇ Выгрузить по датам": "⬇ Export by dates",
  "Скачать архив по выбранным камерам и датам (ZIP / MP4)": "Download archive by selected cameras and dates (ZIP / MP4)",
  "Выберите камеру слева": "Select a camera on the left",
  "Выберите камеру с поддержкой архива": "Select an archive-capable camera",
  "Сбросить зум (1×)": "Reset zoom (1×)",
  "Назад 30 сек": "Back 30 sec",
  "⏮ -30с": "⏮ -30s",
  "Назад 10 сек": "Back 10 sec",
  "⏪ -10с": "⏪ -10s",
  "Пауза / Воспроизведение": "Pause / Play",
  "Вперёд 10 сек": "Forward 10 sec",
  "+10с ⏩": "+10s ⏩",
  "Вперёд 30 сек": "Forward 30 sec",
  "+30с ⏭": "+30s ⏭",
  "Скорость воспроизведения": "Playback speed",
  "Выбор потока архива (SD / HD), если поддерживается регистратором": "Select archive stream (SD / HD), if supported by the recorder",
  "Звук": "Audio",
  "Снимок кадра (JPG)": "Take snapshot (JPG)",
  "Скачать фрагмент архива в MP4": "Download archive clip as MP4",
  "Скачать фрагмент или архив по датам": "Download clip or archive by dates",
  "⬇ Скачать MP4": "⬇ Download MP4",
  "Полный экран (зум колесом мыши)": "Full screen (scroll to zoom)",
  "Предыдущий месяц": "Previous month",
  "Следующий месяц": "Next month",
  "Пн": "Mon",
  "Вт": "Tue",
  "Ср": "Wed",
  "Чт": "Thu",
  "Пт": "Fri",
  "Сб": "Sat",
  "Вс": "Sun",
  "Масштаб шкалы времени": "Timeline zoom",
  "24ч": "24h",
  "6ч": "6h",
  "2ч": "2h",
  "Перейти к точному времени": "Jump to specific time",
  "К последней записи дня": "Jump to the last recording of the day",
  "Последн.": "Latest",
  "Запись": "Recording",
  "Движение": "Motion",
  "Движение / Тревога": "Motion / Alarm",
  "Хронология": "Timeline",
  "События": "Events",
  "Все": "All",
  "Все события регистратора": "All recorder events",
  "⚡ Движ.": "⚡ Motion",
  "🔔 Тревога": "🔔 Alarm",
  "Тревога": "Alarm",
  "🎯 Смарт": "🎯 Smart",
  "Смарт-события регистратора": "Recorder smart events",
  "↻ Все": "↻ All",
  "Загрузить превью всех событий дня": "Load previews for all events of the day",
  "Загрузка превью...": "Loading previews...",
  "Остановить загрузку": "Stop loading",
  "Предыдущее событие движения": "Previous motion event",
  "Следующее событие движения": "Next motion event",
  "Регистраторы": "Recorders",
  "Камеры": "Cameras",
  "Роли": "Roles",
  "Пользователи и права": "Users and permissions",
  "Безопасность": "Security",
  "Безопасность и журнал событий": "Security & Audit Log",
  "Безопасность и журнал событий (только просмотр)": "Security & Audit Log (read-only)",
  "Онлайн-активность пользователей": "Online user activity",
  "Обновить статус защиты и журнал": "Refresh security posture and audit log",
  "Журнал безопасности (последние события)": "Security audit log (recent events)",
  "Время": "Time",
  "Пользователь": "User",
  "Событие": "Event",
  "Объект": "Target",
  "Детали": "Details",
  "Скачать резервную копию всех настроек (JSON)": "Download full settings backup (JSON)",
  "Выгрузить настройки": "Export settings",
  "Восстановить настройки из JSON-файла": "Restore settings from a JSON file",
  "Загрузить настройки": "Import settings",
  "Синхронизировать go2rtc": "Sync go2rtc",
  "Регистраторы (NVR / DVR)": "Recorders (NVR / DVR)",
  "Поиск в сети": "Find on network",
  "+ Добавить регистратор": "+ Add recorder",
  "Укажите логин, пароль и тип протокола регистратора, затем нажмите": "Enter the recorder username, password and protocol, then click",
  "«Автопоиск каналов»": "“Discover channels”",
  "«Вручную (1..N)»": "“Manual (1..N)”",
  "Камеры / Каналы": "Cameras / Channels",
  "🕒 Дата и время на камерах": "🕒 Date & time on cameras",
  "Выбрать камеры, поверх которых выводится дата и время в углу": "Select cameras that display date and time in the corner",
  "+ Добавить камеру вручную": "+ Add camera manually",
  "Переключить SD/HD": "Switch SD/HD",
  "Выйти из полного экрана": "Exit full screen",
  "Поиск камеры": "Search camera",
  "Поиск камеры...": "Search camera...",
  "1 или 2 колонки": "1 or 2 columns",
  "Пауза / Старт всех камер": "Pause / Start all cameras",
  "Открыть календарь": "Toggle calendar",
  "🕒 Архив": "🕒 Archive",
  "Назад": "Back",
  "Полный экран": "Full screen",
  "Переподключить": "Reconnect",
  "Пауза / Продолжить": "Pause / Resume",
  "← Свайп для смены камеры →": "← Swipe to switch camera →",
  "Регистратор": "Recorder",
  "Общее название": "Shared name",
  "Личные названия": "Personal names",
  "Канал": "Channel",
  "Статус": "Status",
  "Действия": "Actions",
  "+ Создать роль": "+ Create role",
  "Создайте роль с нужными камерами и правами, затем назначайте её пользователям. При изменении роли права обновятся у всех пользователей с этой ролью.": "Create a role with the desired cameras and permissions, then assign it to users. Editing a role updates access for all users assigned to it.",
  "Пользователи и права доступа": "Users and access permissions",
  "↻ Обновить": "↻ Refresh",
  "Обновить список и статусы онлайн": "Refresh list and online status",
  "+ Добавить пользователя": "+ Add user",
  "Имя и фамилия": "Full name",
  "Роль": "Role",
  "Активность": "Activity",
  "Доступные камеры": "Accessible cameras"
};
  const t = (ru, en) => language === "en" ? en : ru;
  const errorEnglish = {
  "Первичная настройка уже выполнена": "Initial setup has already been completed",
  "Неверный логин или пароль": "Invalid username or password",
  "Пользователь отключён": "This user is disabled",
  "Текущий пароль указан неверно": "The current password is incorrect",
  "Нет доступа к камере": "You do not have access to this camera",
  "У вас нет прав на переименование камер": "You do not have permission to rename cameras",
  "Камера не найдена": "Camera not found",
  "Название не может быть пустым": "The name cannot be empty",
  "Не удалось получить кадр с камеры": "Could not capture a frame from the camera",
  "go2rtc недоступен": "go2rtc is unavailable",
  "У вас нет прав на просмотр архива этой камеры": "You do not have permission to view this camera’s archive",
  "У вас нет прав на скачивание записей из архива": "You do not have permission to download archive recordings",
  "Архив доступен только для камер, привязанных к регистратору": "Archives are available only for cameras linked to a recorder",
  "Регистратор не найден": "Recorder not found",
  "Этот регистратор не поддерживает просмотр архива": "This recorder does not support archive playback",
  "Неверный формат подсети. Пример: 192.168.1.0/24 или 192.168.1.1-254": "Invalid subnet format. Example: 192.168.1.0/24 or 192.168.1.1-254",
  "Регистратор отклонил логин/пароль (401 Unauthorized). Проверьте учётные данные регистратора.": "The recorder rejected the credentials (401 Unauthorized). Check the recorder’s username and password.",
  "Активные каналы не найдены. Попробуйте выбрать другой шаблон RTSP в настройках регистратора.": "No active channels found. Try a different RTSP template in the recorder settings.",
  "Роль с таким названием уже существует": "A role with this name already exists",
  "Роль не найдена": "Role not found",
  "Пользователь с таким логином уже существует": "A user with this username already exists",
  "Пользователь не найден": "User not found",
  "Нельзя отключить самого себя": "You cannot disable your own account",
  "Нельзя снять права admin с самого себя": "You cannot remove your own administrator permissions",
  "Нельзя удалить самого себя": "You cannot delete your own account",
  "В файле настроек должен быть хотя бы один активный администратор": "The settings file must contain at least one active administrator",
  "Этот бэкап защищён паролем — введите пароль": "This backup is password-protected. Enter its password.",
  "Неверный пароль от файла бэкапа": "Incorrect backup password",
  "Требуется авторизация": "Authentication required",
  "Недостаточно прав (нужна роль admin)": "Insufficient permissions (administrator role required)",
  "Некорректный год или месяц": "Invalid year or month",
  "Некорректная дата (формат YYYY-MM-DD)": "Invalid date (use YYYY-MM-DD)",
  "Некорректное время начала (YYYY-MM-DDTHH:MM:SS)": "Invalid start time (use YYYY-MM-DDTHH:MM:SS)",
  "Слишком много неудачных попыток входа. Попробуйте через несколько минут.": "Too many failed sign-in attempts. Please try again in a few minutes.",
  "Линия HTTP API (порт 9786) отклонил логин/пароль (401 Unauthorized).": "DevLine HTTP API (port 9786) rejected credentials (401 Unauthorized).",
  "Линия HTTP API не вернул список имён камер": "DevLine HTTP API did not return a camera name list",
  "Некорректная дата или время периода": "Invalid date or time range",
  "Время окончания должно быть позже времени начала": "End time must be after start time",
  "Максимальный период одной выгрузки — 14 дней": "Maximum export range is 14 days",
  "У вас уже запущено 2 выгрузки архива. Дождитесь завершения или отмените текущую.": "You already have 2 active archive exports. Wait for them to finish or cancel one.",
  "Задача экспорта не найдена или истекла": "Export job not found or expired",
  "Нет доступа к этой выгрузке": "You do not have access to this export",
  "Файл экспорта ещё не готов": "The export file is not ready yet",
  "За выбранный период записей на указанных камерах не найдено": "No recordings found for the selected cameras and date range",
  "Не удалось скачать ни одного видеофрагмента за выбранный период": "Could not download any video clips for the selected period",
  "Миниатюра события не найдена": "Event thumbnail not found",
  "Межсайтовый запрос запрещён (CSRF)": "Cross-site request blocked (CSRF)",
  "Требуется защищённое HTTPS-соединение. Передача данных в открытом виде запрещена.": "Secure HTTPS connection is required. Plaintext transmission is disabled.",
  "Задайте пароль минимум из 6 символов — выгрузка настроек без шифрования отключена": "Enter a password of at least 6 characters — unencrypted settings export is disabled",
  "Пароль должен содержать минимум 6 символов": "Password must be at least 6 characters",
  "Некорректный IP-адрес или имя хоста регистратора": "Invalid recorder IP address or hostname",
  "Укажите корректную RTSP/HTTP ссылку на поток": "Enter a valid RTSP/HTTP stream URL",
  "Недопустимый формат ссылки на поток": "Invalid stream URL format",
  "Разрешены только потоки rtsp://, rtsps://, rtmp://, http://, https:// (или ffmpeg:rtsp://)": "Only rtsp://, rtsps://, rtmp://, http://, https:// (or ffmpeg:rtsp://) streams are allowed",
  "Недопустимые параметры в ffmpeg-ссылке": "Disallowed options in ffmpeg URL",
  "Недостаточно прав для просмотра журнала безопасности": "Insufficient permissions to view the security audit log",
  "Недостаточно прав для просмотра нагрузки сервера": "Insufficient permissions to view server load metrics"
};
  const error = value => language === "en" && Object.hasOwn(errorEnglish, value)
    ? errorEnglish[value] : value;
  window.CctvI18n = Object.freeze({language, t, error});
  document.documentElement.lang = language;

  // This runs before application scripts, so it only sees the static UI,
  // never user-entered names or data fetched from the server.
  if (language === "en") {
    const translate = value => value.replace(/\S.*\S|\S/s, text =>
      Object.hasOwn(staticEnglish, text) ? staticEnglish[text] : text);
    const walker = document.createTreeWalker(document.documentElement, NodeFilter.SHOW_TEXT, {
      acceptNode: node => node.parentElement.closest("script, style")
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    });
    let node;
    while ((node = walker.nextNode())) node.nodeValue = translate(node.nodeValue);
    for (const element of document.querySelectorAll("[title], [placeholder], [aria-label], [alt]")) {
      for (const attr of ["title", "placeholder", "aria-label", "alt"]) {
        if (element.hasAttribute(attr)) element.setAttribute(attr, translate(element.getAttribute(attr)));
      }
    }
  }

  const applyLanguageChange = (next, onRollback) => {
    if ((next !== "ru" && next !== "en") || next === language) return;
    try {
      localStorage.setItem(storageKey, next);
    } catch {
      if (onRollback) onRollback();
      window.alert(t("Браузер не разрешает сохранить язык.", "The browser would not save the selected language."));
      return;
    }
    try {
      window.dispatchEvent(new CustomEvent("cctv:before-language-reload"));
    } catch {}
    window.location.reload();
  };

  for (const group of document.querySelectorAll("[data-cctv-lang-switch]")) {
    group.setAttribute("aria-label", t("Язык интерфейса", "Interface language"));
    group.title = t("Смена языка перезагрузит страницу", "Changing language reloads the page");
    for (const btn of group.querySelectorAll("[data-lang]")) {
      const active = btn.dataset.lang === language;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
      btn.addEventListener("click", () => applyLanguageChange(btn.dataset.lang));
    }
  }

  for (const select of document.querySelectorAll("[data-cctv-language]")) {
    select.value = language;
    select.setAttribute("aria-label", t("Язык интерфейса", "Interface language"));
    select.title = t("Смена языка перезагрузит страницу", "Changing language reloads the page");
    select.addEventListener("change", () =>
      applyLanguageChange(select.value, () => {
        select.value = language;
      })
    );
  }
})();
