# CCTV Web — Единый веб-просмотр регистраторов (VMS)

Лёгкая self-hosted веб-система для объединения видеорегистраторов (`Tantos`, `AltCam`, `Линия / DevLine`, `Hikvision`, `Dahua`, `XM / TVT` и произвольных RTSP-камер) в одном современном веб-интерфейсе с пользователями, ролями и правами доступа.

## Быстрое развёртывание в Dockge (1 минута, без клонирования файлов)

1. Откройте **Dockge** → нажмите **`+ Compose`** → введите имя стека `cctv-web`.
2. Вставьте в поле **Compose**:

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
    container_name: cctv-web
    restart: unless-stopped
    depends_on:
      - go2rtc
    ports:
      - "${APP_PORT:-8080}:8080"
    environment:
      - SECRET_KEY=${SECRET_KEY:-change-this-secret-key-in-production}
      - ADMIN_USERNAME=${ADMIN_USERNAME:-admin}
      - ADMIN_PASSWORD=${ADMIN_PASSWORD:-admin123}
      - GO2RTC_URL=http://go2rtc:1984
      - DB_PATH=/data/cctv.db
    volumes:
      - cctv_data:/data
    labels:
      - "com.centurylinklabs.watchtower.enable=true"
    networks:
      - cctv_net

  watchtower:
    image: containrrr/watchtower:latest
    container_name: cctv-watchtower
    restart: unless-stopped
    environment:
      - DOCKER_API_VERSION=1.44
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
    command: --label-enable --cleanup --interval 300

volumes:
  cctv_data:
  go2rtc_data:

networks:
  cctv_net:
    driver: bridge
```

3. В блок **`.env`** в Dockge добавьте свои значения:

```env
APP_PORT=8080
SECRET_KEY=придумайте-длинную-случайную-строку
ADMIN_USERNAME=admin
ADMIN_PASSWORD=ваш-надёжный-пароль
```

4. Нажмите **Deploy** — откройте `http://<IP-сервера>:8080`.  
   Контейнер `watchtower` будет сам проверять и устанавливать новые версии из `ghcr.io/sergey125/cctv_web:latest` каждые 5 минут.

---

## Возможности
* **Единый мониторинг:** дерево регистраторов и камер слева, управление потоками на уровне регистратора и каждой камеры (`SD / HD / Стоп`).
* **Гибкая сетка:** `1×1` .. `6×6` строго во весь экран, страницы, drag-and-drop, пресеты раскладок (**«Виды»**) и автопереключение (**«Карусель / Тур»**).
* **Управление на видео (при наведении):** пауза, снимок кадра (`.jpg`), запись живого видео на ПК (`.webm`), звук, цифровой зум колесом мыши в полноэкранном режиме (`1× – 6×`).
* **Автопоиск каналов** по RTSP без затирания пользовательских названий.
* **Роли (заготовки) и права:** наборы камер, HD-поток, режимы переименования (*запрещено / личное / общее*), запрет перетаскивания и полного экрана, ФИО пользователей.
* **Безопасность:** `go2rtc` изолирован внутри Docker-сети, пароли пользователей хешируются (`PBKDF2-HMAC-SHA256`), пароли регистраторов и RTSP-ссылки шифруются в SQLite (`Fernet` AES+HMAC).
* **Резервное копирование:** выгрузка и загрузка всех настроек в зашифрованном JSON-файле.

---

## Перенос настроек на другой сервер (подробная инструкция)

### 1. На старом сервере
Откройте веб-интерфейс под администратором → перейдите во вкладку **Настройки** → нажмите **«Выгрузить настройки»**.  
Скачается файл вида `cctv-backup-YYYY-MM-DD.json`.
> Внутри файла все пароли регистраторов и RTSP-ссылки зашифрованы (`Fernet` AES+HMAC) одноразовым ключом бэкапа (`backup_key`), поэтому **копировать `SECRET_KEY` со старого сервера не нужно** — файл полностью переносной (но храните его в безопасном месте, как резервную копию с доступом к камерам).

### 2. На новом сервере
1. Разверните стек `cctv-web` в **Dockge** (по инструкции «Быстрое развёртывание в Dockge» выше) с любым новым `SECRET_KEY`.
2. Откройте `http://<IP-нового-сервера>:8080` и войдите под `admin` и паролем из `ADMIN_PASSWORD`.
3. Перейдите в **Настройки → Загрузить настройки** и выберите файл `cctv-backup-YYYY-MM-DD.json`.
4. Подтвердите замену — сервер автоматически расшифрует все пароли регистраторов, перешифрует их своим новым `SECRET_KEY` и синхронизирует все потоки с `go2rtc`.
   * *Примечание:* если на старом сервере у `admin` был другой пароль (не такой, как в `.env`), после загрузки бэкапа при следующем входе используйте пароль со старого сервера.

### 3. Что переносится, а что нет
* **Переносится полностью:** все регистраторы (IP, порты, логины, пароли, протоколы), все камеры и их названия, все роли-заготовки, все пользователи (логины, ФИО, пароли, права доступа) и личные названия камер пользователей.
* **Не переносится:** текущая раскладка сетки и сохранённые пресеты «Виды» — они хранятся локально в `localStorage` браузера на каждом ПК.

---

## Выпуск новой версии
1. Обновите номер в `app/VERSION` (например, `1.0.2`) и `CHANGELOG.md`.
2. Сделайте `git push` в ветку `main` — GitHub Actions соберёт новый образ, а Watchtower обновит серверы автоматически.
