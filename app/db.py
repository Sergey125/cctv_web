import base64
import hashlib
import hmac
import os
import re
import secrets
import sqlite3
import time
from contextlib import contextmanager
from typing import Any, Dict, List, Optional
from urllib.parse import quote

from cryptography.fernet import Fernet, InvalidToken

DB_PATH = os.environ.get("DB_PATH", "/data/cctv.db")


def _load_or_create_secret_key() -> str:
    env_key = os.environ.get("SECRET_KEY", "").strip()
    if env_key and env_key != "change-this-secret-key-in-production":
        return env_key
    data_dir = os.path.dirname(DB_PATH) or "/data"
    os.makedirs(data_dir, exist_ok=True)
    key_file = os.path.join(data_dir, ".secret_key")
    if os.path.exists(key_file):
        with open(key_file, "r", encoding="utf-8") as f:
            saved = f.read().strip()
            if saved:
                return saved
    generated = secrets.token_hex(32)
    fd = os.open(key_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(generated)
    try:
        os.chmod(key_file, 0o600)
    except Exception:
        pass
    return generated


SECRET_KEY = _load_or_create_secret_key()

_FERNET_KEY = base64.urlsafe_b64encode(hashlib.sha256(SECRET_KEY.encode("utf-8")).digest())
_FERNET = Fernet(_FERNET_KEY)
ENC_PREFIX = "enc::"


def encrypt_secret(value: str) -> str:
    if not value:
        return ""
    if value.startswith(ENC_PREFIX):
        return value
    return ENC_PREFIX + _FERNET.encrypt(value.encode("utf-8")).decode("ascii")


def decrypt_secret(value: Optional[str]) -> str:
    if not value:
        return ""
    if not value.startswith(ENC_PREFIX):
        return value
    try:
        return _FERNET.decrypt(value[len(ENC_PREFIX):].encode("ascii")).decode("utf-8")
    except InvalidToken:
        return ""


def mask_rtsp_url(url: str) -> str:
    if not url:
        return ""
    masked = re.sub(
        r"((?:rtsps?|rtmp|https?)://[^:/@\s]+:)([^@\s]*)(@)",
        r"\1***\3",
        url,
        flags=re.I,
    )
    masked = re.sub(r"(?i)((?:password|pass|pwd)=)([^&\s]+)", r"\1***", masked)
    return masked

VENDOR_PRESETS: Dict[str, Dict[str, str]] = {
    "tantos_qv": {
        "label": "Tantos (QV RTSP Server — /mode=real)",
        "main": "rtsp://{user}:{pass}@{host}:{port}/mode=real&idc={ch}&ids=1",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/mode=real&idc={ch}&ids=2",
    },
    "altcam": {
        "label": "AltCam (/{ch}0 — HD, H.264 SD)",
        "main": "rtsp://{user}:{pass}@{host}:{port}/{ch}0",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/{ch}{altcam_sub}",
    },
    "altcam_sub1": {
        "label": "AltCam (/{ch}0 — HD, /{ch}1 — SD)",
        "main": "rtsp://{user}:{pass}@{host}:{port}/{ch}0",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/{ch}1",
    },
    "devline": {
        "label": "Линия / DevLine (порт 9784)",
        "main": "ffmpeg:rtsp://{user}:{pass}@{host}:{port}/cameras/{ch0}/streaming/main#video=copy",
        "sub": "ffmpeg:rtsp://{user}:{pass}@{host}:{port}/cameras/{ch0}/streaming/sub#video=copy",
    },
    "hikvision": {
        "label": "Hikvision / HiWatch / Ezviz",
        "main": "rtsp://{user}:{pass}@{host}:{port}/Streaming/Channels/{ch}01",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/Streaming/Channels/{ch}02",
    },
    "dahua": {
        "label": "Dahua / RVi / IMOU",
        "main": "rtsp://{user}:{pass}@{host}:{port}/cam/realmonitor?channel={ch}&subtype=0",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/cam/realmonitor?channel={ch}&subtype=1",
    },
    "uniview": {
        "label": "Uniview (UNV) / Space Technology",
        "main": "rtsp://{user}:{pass}@{host}:{port}/unicast/c{ch}/s0/live",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/unicast/c{ch}/s1/live",
    },
    "xm": {
        "label": "XM / Xiongmai / XMEye (стандартный)",
        "main": "rtsp://{host}:{port}/user={user}&password={pass}&channel={ch}&stream=0.sdp?",
        "sub": "rtsp://{host}:{port}/user={user}&password={pass}&channel={ch}&stream=1.sdp?",
    },
    "xm_auth": {
        "label": "XM / Xiongmai (с логином в URL)",
        "main": "rtsp://{user}:{pass}@{host}:{port}/user={user}&password={pass}&channel={ch}&stream=0.sdp?",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/user={user}&password={pass}&channel={ch}&stream=1.sdp?",
    },
    "tvt": {
        "label": "TVT / Raysharp / Polyvision",
        "main": "rtsp://{user}:{pass}@{host}:{port}/chID={ch}&streamType=main",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/chID={ch}&streamType=sub",
    },
    "trassir": {
        "label": "TRASSIR / ActiveCam (IP-камера)",
        "main": "rtsp://{user}:{pass}@{host}:{port}/live/main",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/live/sub",
    },
    "reolink": {
        "label": "Reolink (NVR / IP-камера)",
        "main": "rtsp://{user}:{pass}@{host}:{port}/h264Preview_{ch2}_main",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/h264Preview_{ch2}_sub",
    },
    "tplink": {
        "label": "TP-Link Tapo / VIGI",
        "main": "rtsp://{user}:{pass}@{host}:{port}/stream1",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/stream2",
    },
    "axis": {
        "label": "Axis Communications",
        "main": "rtsp://{user}:{pass}@{host}:{port}/axis-media/media.amp?camera={ch}",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/axis-media/media.amp?camera={ch}&resolution=640x360",
    },
    "wisenet": {
        "label": "Hanwha / Wisenet / Samsung",
        "main": "rtsp://{user}:{pass}@{host}:{port}/profile2/media.smp",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/profile3/media.smp",
    },
    "tiandy": {
        "label": "Tiandy",
        "main": "rtsp://{user}:{pass}@{host}:{port}/video1",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/video2",
    },
    "novicam": {
        "label": "Beward / Novicam / Optimus (/ch01/0)",
        "main": "rtsp://{user}:{pass}@{host}:{port}/ch{ch2}/0",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/ch{ch2}/1",
    },
    "generic_h264": {
        "label": "Generic H.264 (/h264/ch1/main/av_stream)",
        "main": "rtsp://{user}:{pass}@{host}:{port}/h264/ch{ch}/main/av_stream",
        "sub": "rtsp://{user}:{pass}@{host}:{port}/h264/ch{ch}/sub/av_stream",
    },
    "custom": {
        "label": "Свой шаблон RTSP",
        "main": "rtsp://{user}:{pass}@{host}:{port}/stream{ch}",
        "sub": "",
    },
}


def hash_password(password: str, salt: Optional[str] = None) -> str:
    if salt is None:
        salt = secrets.token_hex(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return f"{salt}${dk.hex()}"


def verify_password(password: str, stored_hash: str) -> bool:
    try:
        salt, expected_hex = stored_hash.split("$", 1)
    except ValueError:
        return False
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), salt.encode("utf-8"), 120_000)
    return hmac.compare_digest(dk.hex(), expected_hex)


def build_rtsp_url(
    preset: str,
    host: str,
    port: int,
    username: str,
    password: str,
    channel: int,
    stream: str = "main",
    custom_main: str = "",
    custom_sub: str = "",
) -> str:
    if preset == "custom":
        tpl = custom_main if stream == "main" else custom_sub
    else:
        preset_cfg = VENDOR_PRESETS.get(preset, VENDOR_PRESETS["xm"])
        tpl = preset_cfg.get(stream, "")

    if not tpl:
        return ""

    # URL-encode credentials for user:pass@ syntax, keep raw for query params if needed
    u_enc = quote(username or "", safe="")
    p_enc = quote(password or "", safe="")
    altcam_sub = "1" if channel == 1 else "2"
    return (
        tpl.replace("{host}", host.strip())
        .replace("{port}", str(port))
        .replace("{user}", u_enc)
        .replace("{pass}", p_enc)
        .replace("{ch2}", f"{channel:02d}")
        .replace("{ch0}", str(max(0, channel - 1)))
        .replace("{altcam_sub}", altcam_sub)
        .replace("{ch}", str(channel))
    )


@contextmanager
def get_db():
    db_dir = os.path.dirname(DB_PATH)
    if db_dir:
        os.makedirs(db_dir, exist_ok=True)
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON;")
    conn.execute("PRAGMA busy_timeout = 15000;")
    conn.execute("PRAGMA cache_size = -8000;")
    conn.execute("PRAGMA temp_store = MEMORY;")
    try:
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def init_db():
    with get_db() as conn:
        try:
            conn.execute("PRAGMA journal_mode = WAL;")
            conn.execute("PRAGMA synchronous = NORMAL;")
        except Exception:
            pass
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS roles (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT UNIQUE NOT NULL,
                description TEXT NOT NULL DEFAULT '',
                allow_hd INTEGER NOT NULL DEFAULT 1,
                rename_mode TEXT NOT NULL DEFAULT 'none',
                allow_reorder INTEGER NOT NULL DEFAULT 1,
                allow_fullscreen INTEGER NOT NULL DEFAULT 1,
                allow_archive INTEGER NOT NULL DEFAULT 0,
                allow_archive_download INTEGER NOT NULL DEFAULT 0,
                allow_audit_log INTEGER NOT NULL DEFAULT 0,
                allow_server_stats INTEGER NOT NULL DEFAULT 0,
                session_ttl_minutes INTEGER NOT NULL DEFAULT 10080,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS role_camera_permissions (
                role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
                camera_id INTEGER NOT NULL REFERENCES cameras(id) ON DELETE CASCADE,
                allow_archive INTEGER NOT NULL DEFAULT 0,
                allow_download INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (role_id, camera_id)
            );

            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                username TEXT UNIQUE NOT NULL,
                first_name TEXT NOT NULL DEFAULT '',
                last_name TEXT NOT NULL DEFAULT '',
                password_hash TEXT NOT NULL,
                role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('admin', 'user')),
                custom_role_id INTEGER REFERENCES roles(id) ON DELETE SET NULL,
                is_active INTEGER NOT NULL DEFAULT 1,
                allow_hd INTEGER NOT NULL DEFAULT 1,
                rename_mode TEXT NOT NULL DEFAULT 'none',
                allow_archive INTEGER NOT NULL DEFAULT 0,
                allow_archive_download INTEGER NOT NULL DEFAULT 0,
                allow_audit_log INTEGER NOT NULL DEFAULT 0,
                allow_server_stats INTEGER NOT NULL DEFAULT 0,
                archive_override INTEGER DEFAULT NULL,
                session_ttl_minutes INTEGER NOT NULL DEFAULT 10080,
                session_ttl_override INTEGER DEFAULT NULL,
                last_login_at TEXT DEFAULT NULL,
                last_seen_at TEXT DEFAULT NULL,
                token_version INTEGER NOT NULL DEFAULT 1,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS recorders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                name TEXT NOT NULL,
                host TEXT NOT NULL,
                rtsp_port INTEGER NOT NULL DEFAULT 554,
                username TEXT NOT NULL DEFAULT 'admin',
                password TEXT NOT NULL DEFAULT '',
                vendor_preset TEXT NOT NULL DEFAULT 'xm',
                custom_main_tpl TEXT NOT NULL DEFAULT '',
                custom_sub_tpl TEXT NOT NULL DEFAULT '',
                archive_support TEXT NOT NULL DEFAULT 'unknown',
                archive_driver TEXT NOT NULL DEFAULT '',
                archive_note TEXT NOT NULL DEFAULT '',
                show_clock INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS cameras (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                recorder_id INTEGER REFERENCES recorders(id) ON DELETE CASCADE,
                group_name TEXT NOT NULL DEFAULT '',
                name TEXT NOT NULL,
                channel INTEGER NOT NULL DEFAULT 1,
                rtsp_url TEXT NOT NULL,
                rtsp_sub_url TEXT NOT NULL DEFAULT '',
                enabled INTEGER NOT NULL DEFAULT 1,
                show_clock INTEGER NOT NULL DEFAULT 0,
                sort_order INTEGER NOT NULL DEFAULT 0,
                created_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS user_camera_permissions (
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                camera_id INTEGER NOT NULL REFERENCES cameras(id) ON DELETE CASCADE,
                allow_archive INTEGER NOT NULL DEFAULT 0,
                allow_download INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (user_id, camera_id)
            );

            CREATE TABLE IF NOT EXISTS user_camera_aliases (
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                camera_id INTEGER NOT NULL REFERENCES cameras(id) ON DELETE CASCADE,
                alias TEXT NOT NULL,
                PRIMARY KEY (user_id, camera_id)
            );

            CREATE TABLE IF NOT EXISTS user_layouts (
                user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
                grid_size INTEGER NOT NULL DEFAULT 2,
                slots_json TEXT NOT NULL DEFAULT '[]',
                views_json TEXT NOT NULL DEFAULT '{}',
                updated_at TEXT NOT NULL DEFAULT (datetime('now'))
            );

            CREATE TABLE IF NOT EXISTS archive_event_cache (
                camera_id INTEGER NOT NULL REFERENCES cameras(id) ON DELETE CASCADE,
                event_date TEXT NOT NULL,
                start_sec INTEGER NOT NULL,
                end_sec INTEGER NOT NULL,
                event_type TEXT NOT NULL DEFAULT 'motion',
                top_category TEXT NOT NULL DEFAULT 'motion',
                labels_json TEXT NOT NULL DEFAULT '[]',
                boxes_json TEXT NOT NULL DEFAULT '[]',
                thumb_path TEXT NOT NULL DEFAULT '',
                analyzed_at TEXT NOT NULL DEFAULT (datetime('now')),
                PRIMARY KEY (camera_id, event_date, start_sec, end_sec)
            );
            CREATE INDEX IF NOT EXISTS idx_archive_event_cache_cam_date
                ON archive_event_cache(camera_id, event_date);

            CREATE TABLE IF NOT EXISTS security_audit_log (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                ts TEXT NOT NULL DEFAULT (datetime('now')),
                user_id INTEGER DEFAULT NULL,
                username TEXT NOT NULL DEFAULT '',
                ip TEXT NOT NULL DEFAULT '',
                action TEXT NOT NULL,
                target TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'ok',
                detail TEXT NOT NULL DEFAULT ''
            );
            CREATE INDEX IF NOT EXISTS idx_security_audit_ts
                ON security_audit_log(ts DESC);

            CREATE TABLE IF NOT EXISTS user_sessions (
                jti TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
                token_version INTEGER NOT NULL DEFAULT 1,
                ip TEXT NOT NULL DEFAULT '',
                user_agent TEXT NOT NULL DEFAULT '',
                device_label TEXT NOT NULL DEFAULT '',
                device_type TEXT NOT NULL DEFAULT 'desktop',
                created_at TEXT NOT NULL DEFAULT (datetime('now')),
                last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
                expires_at INTEGER NOT NULL,
                revoked_at TEXT DEFAULT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_user_sessions_user_active
                ON user_sessions(user_id, revoked_at, expires_at);
            CREATE INDEX IF NOT EXISTS idx_cameras_recorder_id
                ON cameras(recorder_id);
            CREATE INDEX IF NOT EXISTS idx_users_custom_role_id
                ON users(custom_role_id);
            CREATE INDEX IF NOT EXISTS idx_user_cam_perm_cam_id
                ON user_camera_permissions(camera_id);
            CREATE INDEX IF NOT EXISTS idx_role_cam_perm_cam_id
                ON role_camera_permissions(camera_id);
            """
        )

        # Migrations on existing DB
        user_cols = {r[1] for r in conn.execute("PRAGMA table_info(users)").fetchall()}
        if "allow_hd" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN allow_hd INTEGER NOT NULL DEFAULT 1")
        if "rename_mode" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN rename_mode TEXT NOT NULL DEFAULT 'none'")
        if "custom_role_id" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN custom_role_id INTEGER REFERENCES roles(id) ON DELETE SET NULL")
        if "first_name" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN first_name TEXT NOT NULL DEFAULT ''")
        if "last_name" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN last_name TEXT NOT NULL DEFAULT ''")
        if "session_ttl_minutes" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN session_ttl_minutes INTEGER NOT NULL DEFAULT 10080")
        if "allow_archive" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN allow_archive INTEGER NOT NULL DEFAULT 0")
        if "allow_archive_download" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN allow_archive_download INTEGER NOT NULL DEFAULT 0")
        if "archive_override" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN archive_override INTEGER DEFAULT NULL")
        if "session_ttl_override" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN session_ttl_override INTEGER DEFAULT NULL")
        if "last_login_at" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN last_login_at TEXT DEFAULT NULL")
        if "last_seen_at" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN last_seen_at TEXT DEFAULT NULL")
        if "token_version" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 1")
        if "allow_audit_log" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN allow_audit_log INTEGER NOT NULL DEFAULT 0")
        if "allow_server_stats" not in user_cols:
            conn.execute("ALTER TABLE users ADD COLUMN allow_server_stats INTEGER NOT NULL DEFAULT 0")

        role_cols = {r[1] for r in conn.execute("PRAGMA table_info(roles)").fetchall()}
        if "session_ttl_minutes" not in role_cols:
            conn.execute("ALTER TABLE roles ADD COLUMN session_ttl_minutes INTEGER NOT NULL DEFAULT 10080")
        if "allow_archive" not in role_cols:
            conn.execute("ALTER TABLE roles ADD COLUMN allow_archive INTEGER NOT NULL DEFAULT 0")
        if "allow_archive_download" not in role_cols:
            conn.execute("ALTER TABLE roles ADD COLUMN allow_archive_download INTEGER NOT NULL DEFAULT 0")
        added_role_audit_col = False
        if "allow_audit_log" not in role_cols:
            conn.execute("ALTER TABLE roles ADD COLUMN allow_audit_log INTEGER NOT NULL DEFAULT 0")
            added_role_audit_col = True
        if "allow_server_stats" not in role_cols:
            conn.execute("ALTER TABLE roles ADD COLUMN allow_server_stats INTEGER NOT NULL DEFAULT 0")

        rec_cols = {r[1] for r in conn.execute("PRAGMA table_info(recorders)").fetchall()}
        if "archive_support" not in rec_cols:
            conn.execute("ALTER TABLE recorders ADD COLUMN archive_support TEXT NOT NULL DEFAULT 'unknown'")
        if "archive_driver" not in rec_cols:
            conn.execute("ALTER TABLE recorders ADD COLUMN archive_driver TEXT NOT NULL DEFAULT ''")
        if "archive_note" not in rec_cols:
            conn.execute("ALTER TABLE recorders ADD COLUMN archive_note TEXT NOT NULL DEFAULT ''")
        if "show_clock" not in rec_cols:
            conn.execute("ALTER TABLE recorders ADD COLUMN show_clock INTEGER NOT NULL DEFAULT 0")

        rcp_cols = {r[1] for r in conn.execute("PRAGMA table_info(role_camera_permissions)").fetchall()}
        if "allow_archive" not in rcp_cols:
            conn.execute("ALTER TABLE role_camera_permissions ADD COLUMN allow_archive INTEGER NOT NULL DEFAULT 0")
        if "allow_download" not in rcp_cols:
            conn.execute("ALTER TABLE role_camera_permissions ADD COLUMN allow_download INTEGER NOT NULL DEFAULT 0")
            # Backwards compatibility: existing roles with global MP4 download keep download on their archive cameras
            conn.execute(
                """
                UPDATE role_camera_permissions
                SET allow_download = 1
                WHERE allow_archive = 1 AND role_id IN (SELECT id FROM roles WHERE allow_archive_download = 1)
                """
            )

        ucp_cols = {r[1] for r in conn.execute("PRAGMA table_info(user_camera_permissions)").fetchall()}
        if "allow_archive" not in ucp_cols:
            conn.execute("ALTER TABLE user_camera_permissions ADD COLUMN allow_archive INTEGER NOT NULL DEFAULT 0")
        if "allow_download" not in ucp_cols:
            conn.execute("ALTER TABLE user_camera_permissions ADD COLUMN allow_download INTEGER NOT NULL DEFAULT 0")
            # Backwards compatibility: existing users with global MP4 download keep download on their archive cameras
            conn.execute(
                """
                UPDATE user_camera_permissions
                SET allow_download = 1
                WHERE allow_archive = 1 AND user_id IN (SELECT id FROM users WHERE allow_archive_download = 1)
                """
            )

        cam_cols = {r[1] for r in conn.execute("PRAGMA table_info(cameras)").fetchall()}
        if "group_name" not in cam_cols:
            conn.execute("ALTER TABLE cameras ADD COLUMN group_name TEXT NOT NULL DEFAULT ''")
        if "show_clock" not in cam_cols:
            conn.execute("ALTER TABLE cameras ADD COLUMN show_clock INTEGER NOT NULL DEFAULT 0")

        # Note: No default admin is auto-seeded anymore.
        # On a fresh database (0 users), the web UI opens the first-run setup wizard.

        # Seed starter role templates if no roles exist yet
        role_count = conn.execute("SELECT COUNT(*) FROM roles").fetchone()[0]
        if role_count == 0:
            starter_roles = [
                (
                    "Наблюдатель (SD)",
                    "Только живой просмотр в SD, локальная сетка у себя, без архива",
                    0, 0, 1, "none", 0, 0, 0, 0, 480,
                ),
                (
                    "Охрана (HD + Архив)",
                    "Просмотр в HD и доступ к архиву без скачивания MP4, сетка только у себя",
                    1, 0, 1, "none", 1, 0, 0, 0, 720,
                ),
                (
                    "Руководитель (Полный + MP4)",
                    "HD, просмотр и экспорт архива в MP4, общая сетка, личные названия камер",
                    1, 1, 1, "personal", 1, 1, 0, 0, 0,
                ),
                (
                    "Служба безопасности (Аудит)",
                    "HD, просмотр и экспорт архива, доступ к журналу безопасности, нагрузке сервера и онлайн-активности (без изменения настроек)",
                    1, 0, 1, "none", 1, 1, 1, 1, 720,
                ),
            ]
            for (r_name, r_desc, a_hd, a_re, a_fs, r_mod, a_ar, a_dl, a_au, a_st, ttl) in starter_roles:
                conn.execute(
                    """
                    INSERT OR IGNORE INTO roles
                        (name, description, allow_hd, allow_reorder, allow_fullscreen,
                         rename_mode, allow_archive, allow_archive_download, allow_audit_log, allow_server_stats, session_ttl_minutes)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (r_name, r_desc, a_hd, a_re, a_fs, r_mod, a_ar, a_dl, a_au, a_st, ttl),
                )
        elif added_role_audit_col:
            # Automatically add the ready-made Security Auditor starter role when upgrading existing DBs
            conn.execute(
                """
                INSERT OR IGNORE INTO roles
                    (name, description, allow_hd, allow_reorder, allow_fullscreen,
                     rename_mode, allow_archive, allow_archive_download, allow_audit_log, allow_server_stats, session_ttl_minutes)
                VALUES (?, ?, 1, 0, 1, 'none', 1, 1, 1, 1, 720)
                """,
                (
                    "Служба безопасности (Аудит)",
                    "HD, просмотр и экспорт архива, доступ к журналу безопасности, нагрузке сервера и онлайн-активности (без изменения настроек)",
                ),
            )

        # Encrypt any existing plaintext recorder passwords and camera RTSP URLs
        for r in conn.execute("SELECT id, password FROM recorders").fetchall():
            if r["password"] and not r["password"].startswith(ENC_PREFIX):
                conn.execute(
                    "UPDATE recorders SET password = ? WHERE id = ?",
                    (encrypt_secret(r["password"]), r["id"]),
                )
        for c in conn.execute("SELECT id, rtsp_url, rtsp_sub_url FROM cameras").fetchall():
            u1 = encrypt_secret(c["rtsp_url"]) if c["rtsp_url"] and not c["rtsp_url"].startswith(ENC_PREFIX) else c["rtsp_url"]
            u2 = encrypt_secret(c["rtsp_sub_url"]) if c["rtsp_sub_url"] and not c["rtsp_sub_url"].startswith(ENC_PREFIX) else c["rtsp_sub_url"]
            if u1 != c["rtsp_url"] or u2 != c["rtsp_sub_url"]:
                conn.execute("UPDATE cameras SET rtsp_url = ?, rtsp_sub_url = ? WHERE id = ?", (u1, u2, c["id"]))


def row_to_dict(row: Optional[sqlite3.Row]) -> Optional[Dict[str, Any]]:
    if row is None:
        return None
    return dict(row)


def rows_to_list(rows: List[sqlite3.Row]) -> List[Dict[str, Any]]:
    return [dict(r) for r in rows]


def cleanup_old_event_cache(max_days: int = 14, max_rows: int = 3000) -> None:
    """Prune stale cached event thumbnails and rows so disk usage stays bounded."""
    try:
        removed_paths: List[str] = []
        with get_db() as conn:
            old_rows = conn.execute(
                "SELECT camera_id, event_date, start_sec, end_sec, thumb_path FROM archive_event_cache WHERE analyzed_at < datetime('now', ?)",
                (f"-{int(max_days)} days",),
            ).fetchall()
            for r in old_rows:
                if r["thumb_path"]:
                    removed_paths.append(r["thumb_path"])
            if old_rows:
                conn.execute(
                    "DELETE FROM archive_event_cache WHERE analyzed_at < datetime('now', ?)",
                    (f"-{int(max_days)} days",),
                )
            total = conn.execute("SELECT COUNT(*) FROM archive_event_cache").fetchone()[0]
            if total > max_rows:
                overflow = total - max_rows
                extra = conn.execute(
                    "SELECT camera_id, event_date, start_sec, end_sec, thumb_path FROM archive_event_cache ORDER BY analyzed_at ASC LIMIT ?",
                    (overflow,),
                ).fetchall()
                for r in extra:
                    if r["thumb_path"]:
                        removed_paths.append(r["thumb_path"])
                    conn.execute(
                        "DELETE FROM archive_event_cache WHERE camera_id = ? AND event_date = ? AND start_sec = ? AND end_sec = ?",
                        (r["camera_id"], r["event_date"], r["start_sec"], r["end_sec"]),
                    )
        for p in removed_paths:
            try:
                if p and os.path.isfile(p):
                    os.remove(p)
            except OSError:
                pass
    except Exception:
        pass


def record_audit_event(
    action: str,
    *,
    user_id: Optional[int] = None,
    username: str = "",
    ip: str = "",
    target: str = "",
    status: str = "ok",
    detail: str = "",
) -> None:
    """Append a structured security event to SQLite without ever disrupting the request."""
    try:
        with get_db() as conn:
            conn.execute(
                """
                INSERT INTO security_audit_log (user_id, username, ip, action, target, status, detail)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    user_id,
                    str(username or "")[:64],
                    str(ip or "")[:64],
                    str(action or "")[:64],
                    str(target or "")[:128],
                    str(status or "ok")[:16],
                    str(detail or "")[:256],
                ),
            )
    except Exception:
        pass


def cleanup_old_audit_log(max_days: int = 90, max_rows: int = 5000) -> None:
    """Prune old security audit log rows so SQLite stays compact."""
    try:
        with get_db() as conn:
            conn.execute(
                "DELETE FROM security_audit_log WHERE ts < datetime('now', ?)",
                (f"-{int(max_days)} days",),
            )
            total = conn.execute("SELECT COUNT(*) FROM security_audit_log").fetchone()[0]
            if total > max_rows:
                overflow = total - max_rows
                conn.execute(
                    "DELETE FROM security_audit_log WHERE id IN (SELECT id FROM security_audit_log ORDER BY id ASC LIMIT ?)",
                    (overflow,),
                )
    except Exception:
        pass


def cleanup_old_sessions(max_revoked_days: int = 14) -> None:
    """Prune expired and old revoked per-device sessions from SQLite."""
    try:
        cutoff_exp = int(time.time()) - 86400
        with get_db() as conn:
            conn.execute(
                """
                DELETE FROM user_sessions
                WHERE expires_at < ?
                   OR (revoked_at IS NOT NULL AND revoked_at < datetime('now', ?))
                """,
                (cutoff_exp, f"-{int(max_revoked_days)} days"),
            )
    except Exception:
        pass
