<div align="center">
  <img src="app/static/icon-192.png" alt="CCTV Web Logo" width="110" height="110" />
  <h1>CCTV Web</h1>
  <p><strong>Лёгкий и защищённый веб-сервер видеонаблюдения (VMS) для объединения регистраторов и IP-камер в одном окне браузера</strong></p>

  <p>
    <a href="https://github.com/Sergey125/cctv_web/releases"><img src="https://img.shields.io/badge/version-1.3.5-3b82f6?style=flat-square" alt="Version 1.3.5" /></a>
    <a href="https://github.com/Sergey125/cctv_web/pkgs/container/cctv_web"><img src="https://img.shields.io/badge/GHCR-docker%20image-2496ed?style=flat-square&logo=docker&logoColor=white" alt="Docker Image" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-22c55e?style=flat-square&logo=opensourceinitiative&logoColor=white" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/HTTPS%2FWSS-TLS%201.2%2F1.3-16a34a?style=flat-square" alt="HTTPS/WSS TLS" />
    <img src="https://img.shields.io/badge/FastAPI-Python%203.12-009688?style=flat-square&logo=fastapi&logoColor=white" alt="FastAPI" />
    <img src="https://img.shields.io/badge/streaming-go2rtc%20MSE-111827?style=flat-square" alt="go2rtc" />
  </p>
</div>

---

## О проекте

**CCTV Web** — бесплатный self-hosted веб-сервер видеонаблюдения (**VMS / NVR-клиент**) на **FastAPI**, **go2rtc** и **Docker**. Он объединяет видеорегистраторы разных производителей (**Tantos / Qualvision**, **«Линия» / DevLine**, **AltCam / Longse**, **Hikvision / HiWatch**, **Dahua / RVi**, **XM / XMEye**, **Uniview** и др.) и отдельные RTSP IP-камеры в единый современный веб-интерфейс (включая мобильную версию в стиле **Frigate NVR**) с ролями, контролем активных устройств, прямым просмотром и выгрузкой архива, лентой событий от регистратора и встроенным шифрованием **HTTPS/WSS** — без плагинов ActiveX/Internet Explorer, без лицензий за каналы и без записи видео на диск сервера.

### Карта разделов (Sitemap)

* [Скриншоты интерфейса](#скриншоты-интерфейса) — Мониторинг, Архив, Лента событий, Роли и права, Безопасность и аудит
* [Отличия от аналогов](#чем-cctv-web-отличается-от-аналогов) — сравнение с Frigate, ZoneMinder, go2rtc и платными VMS
* [Поддерживаемые регистраторы и камеры](#поддерживаемые-регистраторы-и-камеры-19-встроенных-пресетов) — Tantos, AltCam, Линия, Hikvision, Dahua и др.
* [Основные возможности](#основные-возможности) — Live с оптимизацией «как в игре», Архив и События в стиле Frigate, Экспорт без фрагментов, RBAC, Безопасность
* [Системные требования](#системные-требования) — CPU, RAM, диск, сеть и браузеры
* [Способы развёртывания](#способы-развёртывания) — Dockge, Portainer, Docker Compose, встроенный HTTPS/TLS и Nginx
* [Перенос настроек (Зашифрованный бэкап)](#перенос-настроек-зашифрованный-бэкап) • [Обновление](#обновление-вручную) • [English Overview](#english-overview) • [Веб-страница и `sitemap.xml`](https://sergey125.github.io/cctv_web/)

### Скриншоты интерфейса

> *На скриншотах показан реальный интерфейс CCTV Web v1.3.5 с синтетическими демонстрационными кадрами.*

**Живой мониторинг (сетка 2×2, дерево регистраторов, SD/HD, сохранённые виды):**

![CCTV Web — Мониторинг 2x2](docs/screenshot-live.png)

**Прямой просмотр архива в стиле Frigate (календарь, вертикальная шкала времени, автопропуск пустоты, выгрузка по датам):**

![CCTV Web — Архив](docs/screenshot-archive.png)

**Лента событий от регистратора с превью-кадрами (движение / тревога / смарт — без серверного ИИ):**

![CCTV Web — Лента событий](docs/screenshot-events.png)

**Роли и матрица прав доступа (3 галочки «Просмотр», «Архив», «Скачивание» на каждую камеру + роль «Служба безопасности (Аудит)»):**

![CCTV Web — Роли и права доступа](docs/screenshot-roles.png)

**Панель безопасности, онлайн-активность пользователей и журнал аудита:**

![CCTV Web — Безопасность и журнал аудита](docs/screenshot-security.png)

### Чем CCTV Web отличается от аналогов

Многие объекты уже имеют установленные регистраторы разных марок (Tantos, AltCam, «Линия», Hikvision, Dahua), которым раньше требовался **Internet Explorer + ActiveX** или разные клиентские программы. **CCTV Web** решает эту задачу без дублирования архива на сервер:

| Решение | Запись на диск сервера | Прямой архив и события с NVR | Встроенный HTTPS/WSS | Роли, аудит и права по камерам | Нагрузка на сервер |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **CCTV Web** | **Нет (0 байт)** | **Да (нативно)** | **Да (TLS 1.2/1.3 из коробки)** | **Да (Просмотр / Архив / Скачивание / Аудит)** | **Минимальная (~60 МБ RAM в простое)** |
| **Frigate** | Да (нужны ТБ) | Нет | Через прокси | Базовые | Высокая (CPU/GPU/Coral) |
| **ZoneMinder / Shinobi** | Да (нужны ТБ) | Нет | Через прокси | Да | Средняя / Высокая |
| **go2rtc** | Нет | Нет | Опционально | Нет (это движок) | Минимальная |
| **Платные VMS** | Да / лицензии | Только свой бренд | Частично | Да | Средняя / Высокая |

### Поддерживаемые регистраторы и камеры (19 встроенных пресетов)

| Бренд / Платформа | Основной поток (HD) | Субпоток (SD) | Автопоиск каналов | Прямой архив и события |
| :--- | :---: | :---: | :---: | :---: |
| **Tantos** (Qualvision / QV RTSP) | `/mode=real&idc={ch}&ids=1` | `/mode=real&idc={ch}&ids=2` | Да | **Да** (TCP `:34567` → MP4 + клипы) |
| **AltCam** (Longse) | `/{ch}0` | `/11`, `/22`, `/32` (H.264) или `/{ch}1` | Да | **Да** (API + WS → MP4 + движение/тревога/смарт) |
| **Линия / DevLine** (порт `9784`) | `ffmpeg:rtsp://.../main#video=copy` | `ffmpeg:rtsp://.../sub#video=copy` | Да (+ имена из API) | **Да** (RPC + SD/HD MP4 + нативные превью) |
| **Hikvision / HiWatch / Ezviz** | `/Streaming/Channels/{ch}01` | `/Streaming/Channels/{ch}02` | Да | **Да** (ISAPI + RTSP + события) |
| **Dahua / RVi / IMOU** | `/cam/realmonitor?channel={ch}&subtype=0` | `...&subtype=1` | Да | **Да** (CGI + RTSP + события) |
| **Uniview (UNV) / Space Technology** | `/unicast/c{ch}/s0/live` | `/unicast/c{ch}/s1/live` | Да | Автопроверка ONVIF |
| **XM / Xiongmai / XMEye, TVT / Raysharp** | Встроенные пресеты | Встроенные пресеты | Да | Автопроверка |
| **TRASSIR, Reolink, TP-Link, Axis, Wisenet, Tiandy, Novicam** | Встроенные пресеты | Встроенные пресеты | Да | Автопроверка ONVIF |
| **Отдельные IP-камеры / Custom** | Любая RTSP/HTTP-ссылка | Опционально | Вручную + группы | Автопроверка |

---

## Основные возможности

* **Прямой просмотр архива и лента событий в стиле Frigate (без записи на сервер — 0 байт на HDD/SSD):**
  * нативная поддержка **Tantos / Qualvision (`:34567`, все каналы)**, **AltCam / Longse (HTTP + WS)**, **«Линия / DevLine» (RPC + SD/HD MP4)**, **Hikvision (ISAPI)** и **Dahua (CGI)**;
  * переключатель **«Хронология | События»** с фильтрами событий самого регистратора (**Движение / Тревога / Смарт**), кэшированием превью-кадров на диске (без серверного ИИ) и кнопками быстрого перехода `◀ / ▶`;
  * **автопропуск пустых участков** без записи, защита от зависания «Буферизация...» (watchdog 5.5 с + перескок разрывов PTS), вертикальная шкала (`24ч / 6ч / 2ч`), календарь, скорость `0.5× – 4×`, снимки JPG и зум в полном экране;
  * **удаление записей заблокировано для всех** — записи на регистраторе остаются в полной сохранности.
* **Гибкое скачивание архива (текущая камера и пакетная выгрузка по камерам/датам):**
  * свободный период «С — По» + быстрые пресеты (`+1/+5/+15/+30 мин`, `+1 час`, `Весь день`, `Сегодня`, `Вчера`, `3 дня`, `7 дней`);
  * режим **без фрагментов** (склейка в один цельный `.mp4` без перекодирования через `ffmpeg -c copy -movflags +faststart`), по 1 файлу на день либо нарезкой по `5 / 10 / 15 / 30 мин` (ZIP при нескольких файлах);
  * универсальный выбор **качества видео** (**Исходное / HD**, **720p**, **SD / 480p**, **360p**) на любых регистраторах.
* **Живой мониторинг, мобильная версия в стиле Frigate и оптимизация под 20–50+ пользователей:**
  * гибкая сетка `1×1` — `6×6` с точечным обновлением ячеек, переключением `SD` ↔ `HD` в полном экране без переподключения соседних камер, штампом даты/времени в углу по регистратору/камерам, группами, `drag-and-drop`, сохранёнными **«Видами»** и **«Каруселью / Туром»**;
  * **мобильная версия в стиле Frigate NVR:** нижняя панель навигации (`Камеры` / `Архив` / `Настройки`), лента камер `16:9` (1 или 2 колонки), свайпы, `pinch-to-zoom`, мобильный архив с `ManagedMediaSource` для iPhone Safari и мобильная админка;
  * **мгновенный возврат после сворачивания браузера** (потоки держатся тёплыми с обрезкой буфера `> 10с`), универсальное **«Обновить каналы»** с живой проверкой `RTSP 200 OK` и безопасным удалением пропавших каналов, а также высоконагруженный движок (до **600 одновременных WebSocket-потоков**, событийный кэш прав и снимков, глобальный наблюдатель сессий `< 0.1 с`);
  * **круговые индикаторы нагрузки самого CCTV Web** (ЦП %, ОЗУ, сеть ↓/↑ из `cgroup` + `/proc/net/dev`) прямо в шапке с назначаемым правом `allow_server_stats`.
* **Роли, активные устройства, аудит и матрица прав доступа (RBAC):**
  * 4 готовые роли из коробки (**Наблюдатель (SD)**, **Охрана (HD + Архив)**, **Руководитель (Полный + MP4)**, **Служба безопасности (Аудит)**) и 5 быстрых профилей в 1 клик;
  * **3 галочки на каждую камеру («Просмотр», «Архив», «Скачивание»)** + групповые переключатели на регистратор и на все камеры;
  * назначаемое право **«Журнал безопасности (Аудит)»** — даёт пользователю доступ «только чтение» к статусу защиты, онлайну пользователей, активным устройствам и журналу событий без админ-прав;
  * **контроль активных устройств и сессий:** видно все входы пользователя (устройство, браузер, ОС, IP-адрес, статус Онлайн, число активных потоков, время входа) с возможностью **выйти именно на конкретном устройстве** (его потоки и сессия закрываются мгновенно `< 0.1 с`, остальные устройства продолжают работать), плюс кнопка **«Выгнать»** со всех устройств сразу, индивидуальное время жизни сессии, защита общей сетки, переименование камер (*запрещено / личное / общее*), двуязычный интерфейс **RU / EN** и встроенная проверка обновлений.
* **Максимальная безопасность из коробки (v1.3.5):**
  * **всё общение клиент ↔ сервер зашифровано по HTTPS + WSS (TLS 1.2/1.3)** с автогенерацией ECDSA P-256 сертификата (двойной режим на порту `:8080` + выделенный порт `:8443`, `307`-редирект с HTTP и блокировка открытых HTTP POST/WS);
  * `Secure` + `HttpOnly` + `SameSite=Lax` + HMAC-SHA256 cookie с уникальным `jti`, `HSTS`, `Content-Security-Policy` (`script-src 'self'`), `X-Frame-Options: DENY`, защита от CSRF, CSWSH (`Origin`), chunked-обхода лимита тела (`413`) и DNS/числового SSRF, скрытые `/docs` и `Server`, блокировка `exec:` в `go2rtc`;
  * пароли пользователей — `PBKDF2-HMAC-SHA256` (120 000 итераций), секреты регистраторов — `Fernet` AES+HMAC, бэкапы с выбором защиты паролем (PBKDF2 + Fernet) и прогресс-баром восстановления;
  * **журнал безопасности** (входы, ошибки, блокировки перебора, выходы с устройств, скачивания архива, бэкапы, изменения прав) и запуск контейнера **без прав `root`** (`uid=1000`, `CapEff=0`, `no-new-privileges: true`, `cap_drop: ALL`).

---

## Системные требования

CCTV Web **не перекодирует H.264** (режим `-c:v copy` через `go2rtc` и `ffmpeg`) и **не записывает архив на диск сервера**. В простое `cctv-web` потребляет ~60 МБ RAM и < 0.5% CPU, `cctv-go2rtc` — ~15 МБ RAM и 0% CPU.

| Параметр | Минимум (до 10 камер) | Рекомендуется (10–30 камер) | Крупный объект (30–64 камеры) |
| :--- | :--- | :--- | :--- |
| **Процессор (CPU)** | 1–2 ядра (x86-64 / ARM64) | 2–4 ядра | 4+ ядра |
| **Оперативная память (RAM)** | 512 МБ | 1–2 ГБ | 2–4 ГБ |
| **Диск (HDD / SSD)** | ~1 ГБ (образы ~450 МБ + SQLite) | 2–4 ГБ | 5+ ГБ |
| **Сеть** | 100 Мбит/с LAN | 1 Гбит/с LAN | 1 Гбит/с LAN |
| **ОС и ПО** | Linux / Windows / macOS с **Docker** и **Docker Compose v2** | Ubuntu / Debian / Alpine + Docker | Linux + Docker |
| **Браузер клиента** | Chrome / Edge / Яндекс Браузер / Safari / Firefox с поддержкой MSE (H.264) | Актуальный Chromium / Яндекс Браузер | Актуальный Chromium / Яндекс Браузер |

> **Примечание по H.265 (HEVC) и компактной выгрузке (720p/480p/360p):** при перекодировании на лету потребуется ~1–2 ядра CPU на один активный поток. Для обычного H.264 нагрузка на CPU близка к нулю.

---

## Способы развёртывания

> **Архитектура Docker-образа:** доступны `linux/amd64` (x86-64) и `linux/arm64` (в т.ч. 64-битная Raspberry Pi OS на Raspberry Pi 4/5). 32-битные образы (`armhf` / `arm/v7`) не публикуются.

### Способ 1. Dockge или Portainer (Web editor — за 1 минуту)
Достаточно вставить один `compose.yaml` (локальные файлы и `git clone` не нужны):
* **Dockge:** `+ Compose` → имя `cctv-web` → вставьте конфиг ниже → **Deploy**.
* **Portainer:** `Stacks` → `+ Add stack` → имя `cctv-web` → `Web editor` → вставьте конфиг ниже → **Deploy the stack**.

```yaml
services:
  go2rtc:
    image: alexxit/go2rtc:latest
    container_name: cctv-go2rtc
    restart: unless-stopped
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
    volumes:
      - go2rtc_data:/config
    entrypoint:
      - /bin/sh
      - -c
      - |
        [ -f /config/go2rtc.yaml ] || printf 'api:\n  listen: ":1984"\nrtsp:\n  listen: ":8554"\nstreams:\n  _placeholder: ""\n' > /config/go2rtc.yaml
        exec go2rtc -config /config/go2rtc.yaml
    networks:
      - cctv_net

  web:
    image: ghcr.io/sergey125/cctv_web:latest
    pull_policy: always
    container_name: cctv-web
    restart: unless-stopped
    security_opt:
      - no-new-privileges:true
    cap_drop:
      - ALL
    cap_add:
      - CHOWN
      - SETUID
      - SETGID
      - DAC_OVERRIDE
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
    depends_on:
      - go2rtc
    ports:
      - "${APP_HTTPS_PORT:-8443}:8443"
      - "${APP_PORT:-8080}:8080"
    environment:
      - GO2RTC_URL=http://go2rtc:1984
      - DB_PATH=/data/cctv.db
      - HTTPS_ENABLED=${HTTPS_ENABLED:-1}
      - HTTPS_PORT=8443
      - HTTPS_PUBLIC_PORT=${APP_HTTPS_PORT:-8443}
      - ALLOW_INSECURE_HTTP=${ALLOW_INSECURE_HTTP:-0}
      # Опционально: IP/домены для авто-сертификата TLS (например 192.168.1.50,cctv.local)
      - TLS_EXTRA_HOSTS=${TLS_EXTRA_HOSTS:-}
      - SECRET_KEY=${SECRET_KEY:-}
    volumes:
      - cctv_data:/data
    networks:
      - cctv_net

volumes:
  cctv_data:
  go2rtc_data:

networks:
  cctv_net:
    driver: bridge
```

### Способ 2. Portainer напрямую из GitHub (Repository)
1. Откройте **Portainer → Stacks → `+ Add stack`** → **Name:** `cctv-web`.
2. Выберите **Build method → Repository**:
   * **Repository URL:** `https://github.com/Sergey125/cctv_web`
   * **Repository reference:** `refs/heads/main`
   * **Compose path:** `compose.yaml`
3. Нажмите **Deploy the stack**.

### Способ 3. Linux через терминал (Docker Compose, без `git clone`)
```bash
mkdir -p "$HOME/cctv-web" && cd "$HOME/cctv-web"
curl -fsSLo compose.yaml https://raw.githubusercontent.com/Sergey125/cctv_web/main/compose.yaml
docker compose up -d
```

### Способ 4. Локальная сборка из исходников
```bash
git clone https://github.com/Sergey125/cctv_web.git cctv-web
cd cctv-web
docker compose pull go2rtc
docker build -t ghcr.io/sergey125/cctv_web:latest ./app
docker compose up -d --pull never
```

### Способ 5. Свой TLS-сертификат или Reverse Proxy (Nginx / Caddy)
* **Свой сертификат (Let's Encrypt / корпоративный CA) без прокси:** поместите `cert.pem` и `key.pem` в том `/data/tls/` (или укажите `TLS_CERT_FILE` / `TLS_KEY_FILE`) и перезапустите `cctv-web`.
* **За Nginx Reverse Proxy (терминация HTTPS на Nginx):** передавайте `X-Forwarded-Proto $scheme`, `X-Real-IP $remote_addr` и заголовки WebSocket на `http://127.0.0.1:8080`:

```nginx
server {
    listen 443 ssl http2;
    server_name cctv.example.com;

    ssl_certificate     /etc/letsencrypt/live/cctv.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/cctv.example.com/privkey.pem;

    location / {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 86400;
    }
}
```

### Первый вход
Откройте **`https://<IP-сервера>:8443`** (либо `http://<IP-сервера>:8080` — сработает автоматический `307`-редирект на HTTPS; при старом `compose.yaml` с одним портом `8080:8080` HTTPS работает прямо на **`https://<IP-сервера>:8080`**):
* При первом заходе браузер один раз попросит подтвердить локальный самоподписанный сертификат ECDSA P-256.
* **Чистая установка:** придумайте логин, ФИО и пароль администратора (минимум 6 символов) — `SECRET_KEY` сгенерируется автоматически в volume `cctv_data`.
* **Перенос со старого сервера:** нажмите прямо на экране первого запуска **«Восстановить из файла бэкапа (.json)»**.

---

## Перенос настроек (Зашифрованный бэкап)

1. На старом сервере откройте **Настройки → Выгрузить настройки** и задайте пароль шифрования (минимум 6 символов).
2. Все пароли регистраторов и RTSP-ссылки шифруются через **PBKDF2-HMAC-SHA256 (120 000 итераций) + Fernet**, а ключ **никогда не сохраняется внутри файла** — файл безопасно хранить на флешке или в облаке.
3. На новом сервере загрузите файл при первом запуске или через **Настройки → Загрузить настройки** и введите пароль бэкапа.
4. **Переносится полностью:** регистраторы, камеры и группы, роли (включая права на архив, скачивание и аудит), пользователи (ФИО, пароли, права, время сессий), личные названия камер, текущая сетка и все сохранённые «Виды».

---

## Обновление (вручную)

При каждом релизе GitHub Actions автоматически собирает и тестирует multi-arch образ `ghcr.io/sergey125/cctv_web:latest` (`amd64` + `arm64`). База данных, TLS-сертификаты и ключ хранятся в volume `cctv_data` и сохраняются при обновлении. О выходе новой версии администратор также видит уведомление прямо в **Настройках**.

* **Dockge:** откройте стек `cctv-web` → нажмите **Update**.
* **Portainer:** `Stacks` → `cctv-web` → `Editor` → **Update the stack** (включите **Re-pull image and redeploy**).
* **Терминал:** `docker compose pull && docker compose up -d`.

---

## English Overview

**CCTV Web** is a lightweight, hardened, self-hosted web VMS (Video Management System) built with **FastAPI**, **go2rtc**, and **Docker** that unifies IP cameras and NVRs from multiple vendors into a single modern browser interface — no ActiveX/IE plugins, no per-channel licenses, **zero server-side video storage**, and **enforced HTTPS/WSS encryption out of the box**.

* **Direct NVR Archive & Recorder Events (Frigate-style UI):** calendar, interactive `24h / 6h / 2h` vertical timeline, **Timeline | Events** tab driven natively by recorder events (**Motion / Alarm / Smart**) with disk-cached thumbnails (no server AI overhead), automatic empty-gap skipping, buffering stall watchdog, speed (`0.5×–4×`), and lossless **single-file MP4 or batch multi-camera ZIP/MP4 export** with selectable video quality (**Original/HD, 720p, SD/480p, 360p**) for **Tantos / Qualvision (`:34567`)**, **AltCam / Longse**, **DevLine / Линия**, **Hikvision (ISAPI)**, and **Dahua (CGI)**.
* **Frigate-Style Mobile UI & High-Concurrency Live Streaming:** `1×1`–`6×6` desktop grid, Frigate-style mobile feed (`16:9` cards, bottom tabs, swipe + pinch-to-zoom focus viewer, iOS Safari `ManagedMediaSource`), zero-reconnect fullscreen `SD/HD` toggle, per-recorder/camera corner date/time OSD, universal live `RTSP 200 OK` channel sync, container CPU/RAM/network gauges, and high-concurrency backend supporting up to **600 concurrent live WebSocket streams**.
* **Hardened Security & Per-Device Session Control (v1.3.5):** built-in **HTTPS + WSS (TLS 1.2/1.3)** with auto-generated ECDSA P-256 certificates (dual-mode on `:8080` + dedicated `:8443`, automatic `307` HTTP→HTTPS redirect, blocked plaintext POST/WS), strict CSP (`script-src 'self'`), HSTS, `Secure`/`HttpOnly`/`SameSite=Lax` cookies with unique `jti`, CSRF/CSWSH & DNS/numeric SSRF guards, chunked `413` body-limit protection, non-root container (`uid=1000`, `CapEff=0`), **Security Audit Log**, **Active Devices & Per-Device Remote Logout** (see browser, OS, IP, online state, and live stream count per device and revoke any single device in `< 0.1s`), and a read-only **Security Officer (Audit)** RBAC role.
* **Granular RBAC & Bilingual UI:** per-camera **View / Archive / Download** checkboxes, online user presence & last-login tracking, per-user session TTL override, camera groups, and **Russian / English** interface switcher.

### Quick start (Docker Compose)

Install Docker and Docker Compose v2 (`linux/amd64` and `linux/arm64` supported; 64-bit OS required on Raspberry Pi 4/5):

```bash
mkdir -p "$HOME/cctv-web" && cd "$HOME/cctv-web"
curl -fsSLo compose.yaml https://raw.githubusercontent.com/Sergey125/cctv_web/main/compose.yaml
docker compose up -d
```

Open **`https://<server-ip>:8443`** (or `http://<server-ip>:8080`, which redirects `307` to HTTPS; legacy single-port `8080:8080` stacks serve native HTTPS/WSS directly on `https://<server-ip>:8080`).

### First sign-in & encrypted backups

- **Fresh installation:** Create an administrator account (minimum 6-character password). `SECRET_KEY` and the local ECDSA TLS certificate are generated automatically inside the `cctv_data` volume.
- **Backup & Restore:** Export settings via **Settings → Export settings** using an encryption password (key is derived via PBKDF2-SHA256 and never stored in the JSON file). Restore from the first-run screen or **Settings → Import settings**.
- **Updating:** Run `docker compose pull && docker compose up -d` (or click **Update** in Dockge / **Re-pull image and redeploy** in Portainer). The `cctv_data` volume preserves your database, users, roles, layouts, and TLS certificates.
