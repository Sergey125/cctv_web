<div align="center">
  <img src="app/static/icon-192.png" alt="CCTV Web Logo" width="110" height="110" />
  <h1>CCTV Web</h1>
  <p><strong>Лёгкий веб-сервер видеонаблюдения (VMS) для объединения регистраторов и IP-камер в одном окне браузера</strong></p>

  <p>
    <a href="https://github.com/Sergey125/cctv_web/releases"><img src="https://img.shields.io/badge/version-1.2.2-3b82f6?style=flat-square" alt="Version 1.2.2" /></a>
    <a href="https://github.com/Sergey125/cctv_web/pkgs/container/cctv_web"><img src="https://img.shields.io/badge/GHCR-docker%20image-2496ed?style=flat-square&logo=docker&logoColor=white" alt="Docker Image" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-22c55e?style=flat-square&logo=opensourceinitiative&logoColor=white" alt="MIT License" /></a>
    <img src="https://img.shields.io/badge/FastAPI-Python%203.12-009688?style=flat-square&logo=fastapi&logoColor=white" alt="FastAPI" />
    <img src="https://img.shields.io/badge/streaming-go2rtc%20MSE-111827?style=flat-square" alt="go2rtc" />
  </p>
</div>

---

## О проекте

**CCTV Web** объединяет видеорегистраторы разных производителей и отдельные IP-камеры в единый современный веб-интерфейс с ролями, правами доступа и защищённой трансляцией видео — без плагинов ActiveX/Flash, без лицензий за каналы и без нагрузки на диск сервера.

### Карта разделов (Sitemap)

* [Скриншоты интерфейса](#скриншоты-интерфейса) — Мониторинг, Архив, Роли и права
* [Отличия от аналогов](#чем-cctv-web-отличается-от-аналогов) — сравнение с Frigate, ZoneMinder, go2rtc и платными VMS
* [Поддерживаемые регистраторы и камеры](#поддерживаемые-регистраторы-и-камеры-19-встроенных-пресетов) — Tantos, AltCam, Линия, Hikvision, Dahua и др.
* [Основные возможности](#основные-возможности) — Live, Архив в стиле Frigate, Автопоиск, RBAC, Безопасность
* [Системные требования](#системные-требования) — CPU, RAM, диск, сеть и браузеры
* [Способы развёртывания](#способы-развёртывания) — Dockge, Portainer, Docker Compose, Nginx HTTPS
* [Обновление (вручную)](#обновление-вручную) • [English Overview](#english-overview) • [English Quick Start](#quick-start-docker-compose) • [Веб-страница и `sitemap.xml`](https://sergey125.github.io/cctv_web/)

### Скриншоты интерфейса

> *На скриншотах показан реальный интерфейс CCTV Web с синтетическими демонстрационными кадрами.*

**Живой мониторинг (сетка 2×2, дерево регистраторов, SD/HD):**

![CCTV Web — Мониторинг 2x2](docs/screenshot-live.png)

**Прямой просмотр архива в стиле Frigate (календарь, вертикальная шкала времени, экспорт MP4):**

![CCTV Web — Архив](docs/screenshot-archive.png)

**Роли и матрица прав доступа (две галочки «Просмотр» и «Архив» на каждую камеру):**

![CCTV Web — Роли и права доступа](docs/screenshot-roles.png)

### Чем CCTV Web отличается от аналогов

Многие объекты уже имеют установленные регистраторы разных марок (Tantos, AltCam, «Линия», Hikvision, Dahua), которым раньше требовался **Internet Explorer + ActiveX** или разные клиентские программы. **CCTV Web** решает эту задачу без дублирования архива на сервер:

| Решение | Запись на диск сервера | Прямой архив с NVR (Tantos / AltCam / Линия) | Работа без IE / ActiveX | Роли и права по камерам | Нагрузка на сервер |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **CCTV Web** | **Нет (0 байт)** | **Да (нативно)** | **Да (любой браузер)** | **Да (Просмотр + Архив)** | **Минимальная (512 МБ RAM)** |
| **Frigate** | Да (нужны ТБ) | Нет | Да | Базовые | Высокая (CPU/GPU/Coral) |
| **ZoneMinder / Shinobi** | Да (нужны ТБ) | Нет | Да | Да | Средняя / Высокая |
| **go2rtc** | Нет | Нет | Да | Нет (это движок) | Минимальная |
| **Платные VMS** | Да / лицензии | Только свой бренд | Частично | Да | Средняя / Высокая |

### Поддерживаемые регистраторы и камеры (19 встроенных пресетов)

| Бренд / Платформа | Основной поток (HD) | Субпоток (SD) | Автопоиск каналов | Прямой архив |
| :--- | :---: | :---: | :---: | :---: |
| **Tantos** (Qualvision / QV RTSP) | `/mode=real&idc={ch}&ids=1` | `/mode=real&idc={ch}&ids=2` | Да | **Да** (TCP `:34567` → MP4) |
| **AltCam** (Longse) | `/{ch}0` | `/11`, `/22`, `/32` (H.264) или `/{ch}1` | Да | **Да** (API + WS → MP4) |
| **Линия / DevLine** (порт `9784`) | `ffmpeg:rtsp://.../main#video=copy` | `ffmpeg:rtsp://.../sub#video=copy` | Да (+ имена из API) | **Да** (RPC + MP4) |
| **Hikvision / HiWatch / Ezviz** | `/Streaming/Channels/{ch}01` | `/Streaming/Channels/{ch}02` | Да | **Да** (ISAPI + RTSP) |
| **Dahua / RVi / IMOU** | `/cam/realmonitor?channel={ch}&subtype=0` | `...&subtype=1` | Да | **Да** (CGI + RTSP) |
| **Uniview (UNV) / Space Technology** | `/unicast/c{ch}/s0/live` | `/unicast/c{ch}/s1/live` | Да | Автопроверка ONVIF |
| **XM / Xiongmai / XMEye, TVT / Raysharp** | Встроенные пресеты | Встроенные пресеты | Да | Автопроверка |
| **TRASSIR, Reolink, TP-Link, Axis, Wisenet, Tiandy, Novicam** | Встроенные пресеты | Встроенные пресеты | Да | Автопроверка ONVIF |
| **Отдельные IP-камеры / Custom** | Любая RTSP-ссылка | Опционально | Вручную | Автопроверка |

---

## Основные возможности

* **Прямой просмотр архива с регистраторов в стиле Frigate (без записи на диск сервера — 0 байт на HDD/SSD):**
  * при добавлении или редактировании регистратора сервер автоматически опрашивает его и помечает статус поддержки архива (**Доступен / Частично / Только живой**);
  * нативная поддержка **Tantos / Qualvision (`:34567`, все каналы)**, **AltCam / Longse (HTTP + WS)**, **«Линия / DevLine» (RPC + MP4)**, **Hikvision (ISAPI)** и **Dahua (CGI)**;
  * интерактивная вертикальная шкала времени (`24ч / 6ч / 2ч`) с подсветкой непрерывной записи и событий движения, календарь дней с записями, выбор потока **`SD | HD`** (если поддерживается регистратором), мгновенная перемотка (`-30с / -10с / +10с / +30с`), скорость (`0.5× – 4×`), снимки JPG, цифровой зум в полноэкранном режиме и скачивание клипов в `.mp4`;
  * **удаление записей заблокировано для всех** — записи на регистраторе остаются в безопасности.
* **Автообнаружение в сети и автоопределение пресета:** кнопка **«Поиск в сети»** сканирует указанные подсети/диапазоны IP по RTSP-портам (`554`, `9784`, `34567`, `37777`), автоматически определяет бренд/пресет и позволяет в 1 клик добавить устройство как регистратор или отдельную камеру; кнопка **«Определить»** рядом с IP подставляет порт и пресет автоматически; для «Линии» есть кнопка **«Имена с Линии»** для подтягивания актуальных названий камер.

* **Интерфейс мониторинга в стиле VMS:** сворачиваемое дерево регистраторов и камер слева, управление потоками в одну линию (`SD / HD` — повторное нажатие на активный поток останавливает камеру) и групповое управление регистратором.
* **Гибкая сетка во весь экран:** режимы `1×1`, `2×2`, `3×3`, `4×4`, `5×5`, `6×6`, перелистывание страниц, `drag-and-drop` перемещение камер, сохранённые пресеты раскладок (**«Виды»**), хранящиеся на сервере, и режим **«Карусель / Тур»**.
* **Всплывающая панель на видео (при наведении):** пауза/продолжить, мгновенный снимок кадра (`.jpg`), запись живого видео на ПК прямо из браузера (`.webm`), звук (`🔇/🔊`), цифровой зум колесом мыши в полноэкранном режиме (`1× – 6×`).
* **Роли и матрица прав доступа:**
  * 3 стартовые роли из коробки (**Наблюдатель (SD)**, **Охрана (HD + Архив)**, **Руководитель (Полный + MP4)**) и 4 готовых профиля в 1 клик в окне создания роли;
  * **две галочки напротив каждой камеры («Просмотр» и «Архив»)** + общие переключатели на регистратор и на все камеры сразу;
  * отдельное право на **скачивание записей MP4** и переопределение доступа к архиву поверх роли на пользователе;
  * разрешение/запрет `HD`-потока (проверяется и в интерфейсе, и на сервере);
  * режим переименования камер (*запрещено / только для себя / общее для всех*), просмотр личных названий в админке;
  * **«Управление общей сеткой»** (если выключено — пользователь всё равно может менять сетку локально у себя в браузере, не перезаписывая общую сетку на сервере), полноэкранный режим и **время жизни сессии** (`15 мин` — `30 дней` / `Бессрочно`);
  * ФИО пользователей.
* **Безопасность:** `go2rtc` изолирован во внутренней Docker-сети, все потоки идут через авторизованный WebSocket-прокси; пароли пользователей хешируются (`PBKDF2-HMAC-SHA256`), пароли регистраторов и RTSP-ссылки шифруются в SQLite (`Fernet` AES+HMAC) и маскируются в API.
* **Мастер первого запуска и переносимые бэкапы:** создание администратора (или мгновенное восстановление из бэкапа) прямо в браузере без настройки `.env`; экспорт/импорт настроек **с паролем или без пароля**.

---

## Системные требования

CCTV Web **не перекодирует видео** (H.264 идёт в режиме `-c:v copy` через `go2rtc` и `ffmpeg`) и **не записывает архив на диск сервера**, поэтому нагрузка на железо минимальна — сервер спокойно работает даже на старом мини-ПК или NAS с процессором x86-64.

| Параметр | Минимум (до 10 камер) | Рекомендуется (10–30 камер) | Крупный объект (30–64 камеры) |
| :--- | :--- | :--- | :--- |
| **Процессор (CPU)** | 1–2 ядра (x86-64 / ARM64) | 2–4 ядра | 4+ ядра |
| **Оперативная память (RAM)** | 512 МБ | 1–2 ГБ | 2–4 ГБ |
| **Диск (HDD / SSD)** | ~1.5 ГБ (под Docker-образы + БД SQLite) | 3–5 ГБ | 5+ ГБ |
| **Сеть** | 100 Мбит/с LAN | 1 Гбит/с LAN | 1 Гбит/с LAN |
| **ОС и ПО** | Linux / Windows / macOS с **Docker** и **Docker Compose v2** | Ubuntu / Debian / Alpine + Docker | Linux + Docker |
| **Браузер клиента** | Chrome / Edge / Яндекс Браузер / Safari / Firefox с поддержкой MSE (H.264) | Актуальный Chromium / Яндекс Браузер | Актуальный Chromium / Яндекс Браузер |

> **Примечание по H.265 (HEVC):** если камера отдаёт в архив H.265, сервер автоматически перекодирует его на лету в H.264 для совместимости с браузером — в этом случае на 1 одновременный поток архива потребуется ~1–2 ядра CPU. Для H.264 нагрузка на CPU близка к нулю.

---

## Способы развёртывания

> **Архитектура Docker-образа:** доступны `linux/amd64` (x86-64) и `linux/arm64`. Для Raspberry Pi 4/5 используйте 64-битную Raspberry Pi OS или другую совместимую 64-битную ОС. Docker Compose автоматически выберет образ для вашей платформы. 32-битные образы (`armhf` / `arm/v7`) не публикуются.

### Способ 1. Dockge или Portainer (Web editor — за 1 минуту)
Никаких локальных файлов и `git clone` не требуется — достаточно одного `compose.yaml`:
* **Dockge:** `+ Compose` → имя `cctv-web` → вставьте конфиг ниже → **Deploy**.
* **Portainer:** `Stacks` → `+ Add stack` → имя `cctv-web` → `Web editor` → вставьте конфиг ниже → **Deploy the stack**.

```yaml
services:
  go2rtc:
    image: alexxit/go2rtc:latest
    container_name: cctv-go2rtc
    restart: unless-stopped
    volumes:
      - go2rtc_data:/config
    entrypoint:
      - /bin/sh
      - -c
      - |
        [ -f /config/go2rtc.yaml ] || printf 'api:\n  listen: ":1984"\n  origin: "*"\nrtsp:\n  listen: ":8554"\nstreams:\n  _placeholder: ""\n' > /config/go2rtc.yaml
        exec go2rtc -config /config/go2rtc.yaml
    networks:
      - cctv_net

  web:
    image: ghcr.io/sergey125/cctv_web:latest
    pull_policy: always
    container_name: cctv-web
    restart: unless-stopped
    depends_on:
      - go2rtc
    ports:
      - "${APP_PORT:-8080}:8080"
    environment:
      - GO2RTC_URL=http://go2rtc:1984
      - DB_PATH=/data/cctv.db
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
*(Если нужно запустить на другом порту, например `8085`: `APP_PORT=8085 docker compose up -d`.)*

### Способ 4. Локальная сборка из исходников (для своих доработок)
```bash
git clone https://github.com/Sergey125/cctv_web.git cctv-web
cd cctv-web
docker build -t ghcr.io/sergey125/cctv_web:latest ./app
docker compose up -d --pull never
```

### Способ 5. Доступ по HTTPS через Nginx (Reverse Proxy)
Для работы видеопотоков через HTTPS обязательно проксирование WebSocket:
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
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 86400;
    }
}
```

### Первый вход
Откройте **`http://<IP-сервера>:8080`**:
* **Чистая установка:** придумайте логин, ФИО и пароль администратора — `SECRET_KEY` сгенерируется автоматически внутри volume `cctv_data`.
* **Перенос со старого сервера:** нажмите прямо на экране первого запуска **«Восстановить из файла бэкапа (.json)»**.

*(При желании сменить порт `8080` задайте переменную `APP_PORT` в `.env` / Environment variables.)*

---

## Перенос настроек (Бэкап)

1. На старом сервере откройте **Настройки → Выгрузить настройки** и выберите режим:
   * **Без пароля** — одноразовый ключ шифрования встроен в файл (восстановление на любом новом сервере в 1 клик, копировать `SECRET_KEY` не нужно).
   * **Защитить паролем** — ключ не хранится в файле, вычисляется из вашего пароля через `PBKDF2-HMAC-SHA256` (рекомендуется для хранения бэкапа в облаке/на флешке).
2. На новом сервере загрузите файл при первом запуске или через **Настройки → Загрузить настройки**.
3. **Переносится полностью:** регистраторы (с паролями), камеры и их названия, роли-заготовки, пользователи (ФИО, пароли, права, время сессий), личные названия камер, текущая сетка и все сохранённые «Виды».

---

## Обновление (вручную)

При отправке изменений в ветку `main` GitHub Actions автоматически собирает свежий образ `ghcr.io/sergey125/cctv_web:latest`. База данных и все настройки хранятся в volume `cctv_data` и при обновлении сохраняются.

* **Dockge:** откройте стек `cctv-web` → нажмите **Update**.
* **Portainer:** `Stacks` → `cctv-web` → `Editor` → **Update the stack** (включите **Re-pull image and redeploy**).
* **Терминал:** `docker compose pull && docker compose up -d`.

---

## English Overview

**CCTV Web** is a lightweight, self-hosted web VMS (Video Management System) built with **FastAPI**, **go2rtc**, and **Docker** that unifies IP cameras and NVRs from multiple vendors into a single modern browser interface — no ActiveX/IE plugins, no per-channel licenses, and **zero server-side video storage** (direct NVR archive playback).

* **Direct NVR Archive Playback (Frigate-style UI):** calendar, interactive 24h/6h/2h vertical timeline, instant scrubbing, playback speed (`0.5×–4×`), JPG snapshots, and zero-reencode MP4 clip export directly from **Tantos / Qualvision (`:34567`)**, **AltCam / Longse (HTTP + WS)**, **DevLine / Линия (HTTP JSON-RPC + MP4)**, **Hikvision (ISAPI)**, and **Dahua (CGI)**.
* **Live Multi-Camera Grid:** `1×1` to `6×6` layouts, drag-and-drop, saved view presets, tour/carousel mode, live browser recording (`.webm`), audio toggle, and fullscreen digital zoom.
* **Network Auto-Discovery & 19 RTSP Presets:** Tantos, AltCam, DevLine, Hikvision, HiWatch, Ezviz, Dahua, RVi, IMOU, Uniview, XM/XMEye, TVT, TRASSIR, Reolink, TP-Link Tapo/VIGI, Axis, Wisenet, Tiandy, Novicam.
* **Role-Based Access Control (RBAC):** per-camera View & Archive permissions, HD/SD restrictions, MP4 export gating, configurable session TTL, and encrypted portable backups.
* **1-Minute Deploy:** ready-to-run Docker image for `linux/amd64` and `linux/arm64` (`ghcr.io/sergey125/cctv_web:latest`) for **Dockge**, **Portainer**, and **Docker Compose**.

### Quick start (Docker Compose)

Install Docker and Docker Compose v2 first. Published images support `linux/amd64` (x86-64) and `linux/arm64`. On a Raspberry Pi 4 or 5, use a 64-bit OS; no 32-bit image is published. Docker selects the correct image automatically.

```bash
mkdir -p "$HOME/cctv-web" && cd "$HOME/cctv-web"
curl -fsSLo compose.yaml https://raw.githubusercontent.com/Sergey125/cctv_web/main/compose.yaml
docker compose up -d
```

Open `http://<server-ip>:8080` and create an administrator account, or restore a `.json` backup on the first-run screen. To use another port, set `APP_PORT` (for example, `APP_PORT=8085 docker compose up -d`).

**Dockge or Portainer:** create a stack named `cctv-web`, paste the contents of [compose.yaml](compose.yaml), then deploy. In Portainer you can also use **Repository** with `https://github.com/Sergey125/cctv_web`, reference `refs/heads/main`, and Compose path `compose.yaml`.

**Update:** run `docker compose pull && docker compose up -d` in the same directory. Keep the `cctv_data` volume; it stores the database and settings. Export a backup from Settings before migrating to another host.

**HTTPS:** see the [Nginx reverse-proxy example](#способ-5-доступ-по-https-через-nginx-reverse-proxy) for the required WebSocket headers.

---

## Лицензия

Проект распространяется под лицензией [MIT License](LICENSE).

---

<sub>Ключевые слова / Keywords: видеонаблюдение, веб-интерфейс для камер, объединение видеорегистраторов, просмотр архива без ActiveX, Tantos архив браузер, Qualvision 34567, AltCam Longse архив, Линия DevLine web, Hikvision, Dahua, RTSP, go2rtc, MSE, Docker VMS, Portainer, Dockge, self-hosted CCTV NVR viewer, Frigate-style timeline.</sub>
