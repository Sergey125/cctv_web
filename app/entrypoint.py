"""Hardened entrypoint for CCTV Web:
1. Auto-generates a local ECDSA P-256 TLS certificate if HTTPS is enabled and no custom cert is mounted.
2. Fixes /data volume ownership on upgrades from legacy root containers and drops privileges to non-root uid/gid 1000.
3. Serves HTTPS (TLS 1.2+/1.3) on HTTPS_PORT (default 8443) and an HTTP->HTTPS redirect / reverse-proxy listener on HTTP_PORT (default 8080).
"""
import asyncio
import datetime
import functools
import ipaddress
import logging
import os
import pwd
import signal
import socket
import ssl
import sys
from typing import List, Optional

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(name)s: %(message)s")
logger = logging.getLogger("cctv.entrypoint")


def _env_bool(name: str, default: bool) -> bool:
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return default
    return raw.strip().lower() not in ("0", "false", "no", "off")


def _collect_san_entries() -> List[x509.GeneralName]:
    dns_names = {"localhost"}
    ip_addrs = {ipaddress.ip_address("127.0.0.1"), ipaddress.ip_address("::1")}

    extra = os.environ.get("TLS_EXTRA_HOSTS", "")
    for token in extra.replace(";", ",").replace(" ", ",").split(","):
        item = token.strip()
        if not item:
            continue
        try:
            ip_addrs.add(ipaddress.ip_address(item))
        except ValueError:
            dns_names.add(item)

    try:
        hn = socket.gethostname().strip()
        if hn:
            dns_names.add(hn)
            for info in socket.getaddrinfo(hn, None):
                try:
                    ip_addrs.add(ipaddress.ip_address(info[4][0]))
                except ValueError:
                    pass
    except Exception:
        pass

    sans: List[x509.GeneralName] = []
    for d in sorted(dns_names):
        sans.append(x509.DNSName(d))
    for ip in sorted(ip_addrs, key=str):
        sans.append(x509.IPAddress(ip))
    return sans


def _ensure_tls_certificate(cert_path: str, key_path: str) -> None:
    if os.path.isfile(cert_path) and os.path.isfile(key_path):
        return
    os.makedirs(os.path.dirname(cert_path) or "/data/tls", exist_ok=True)
    os.makedirs(os.path.dirname(key_path) or "/data/tls", exist_ok=True)

    logger.info("Generating ECDSA P-256 TLS certificate at %s", cert_path)
    key = ec.generate_private_key(ec.SECP256R1())
    now = datetime.datetime.now(datetime.timezone.utc)
    subject = issuer = x509.Name([
        x509.NameAttribute(NameOID.COMMON_NAME, "CCTV Web TLS"),
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "CCTV Web"),
    ])
    sans = _collect_san_entries()
    cert = (
        x509.CertificateBuilder()
        .subject_name(subject)
        .issuer_name(issuer)
        .public_key(key.public_key())
        .serial_number(x509.random_serial_number())
        .not_valid_before(now - datetime.timedelta(minutes=5))
        .not_valid_after(now + datetime.timedelta(days=3650))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(
            x509.KeyUsage(
                digital_signature=True,
                content_commitment=False,
                key_encipherment=False,
                data_encipherment=False,
                key_agreement=True,
                key_cert_sign=False,
                crl_sign=False,
                encipher_only=False,
                decipher_only=False,
            ),
            critical=True,
        )
        .add_extension(
            x509.ExtendedKeyUsage([ExtendedKeyUsageOID.SERVER_AUTH]),
            critical=False,
        )
        .add_extension(x509.SubjectAlternativeName(sans), critical=False)
        .sign(private_key=key, algorithm=hashes.SHA256())
    )

    with open(key_path, "wb") as kf:
        kf.write(
            key.private_bytes(
                encoding=serialization.Encoding.PEM,
                format=serialization.PrivateFormat.PKCS8,
                encryption_algorithm=serialization.NoEncryption(),
            )
        )
    os.chmod(key_path, 0o600)

    with open(cert_path, "wb") as cf:
        cf.write(cert.public_bytes(serialization.Encoding.PEM))
    os.chmod(cert_path, 0o644)


def _drop_privileges_if_root(data_dir: str, cert_path: str, key_path: str) -> None:
    if not hasattr(os, "geteuid") or os.geteuid() != 0:
        return
    try:
        pw = pwd.getpwnam("cctv")
        uid, gid = pw.pw_uid, pw.pw_gid
    except KeyError:
        uid, gid = 1000, 1000

    os.makedirs(data_dir, exist_ok=True)
    for root, dirs, files in os.walk(data_dir):
        try:
            os.chown(root, uid, gid)
        except OSError:
            pass
        for d in dirs:
            try:
                os.chown(os.path.join(root, d), uid, gid)
            except OSError:
                pass
        for f in files:
            fp = os.path.join(root, f)
            try:
                os.chown(fp, uid, gid)
            except OSError:
                pass

    for secret_file in (
        os.path.join(data_dir, ".secret_key"),
        os.path.join(data_dir, "cctv.db"),
        key_path,
    ):
        if os.path.isfile(secret_file):
            try:
                os.chown(secret_file, uid, gid)
                os.chmod(secret_file, 0o600)
            except OSError:
                pass
    if os.path.isfile(cert_path):
        try:
            os.chown(cert_path, uid, gid)
        except OSError:
            pass

    os.setgroups([])
    os.setgid(gid)
    os.setuid(uid)
    os.environ["HOME"] = "/tmp"
    logger.info("Dropped container privileges to non-root uid=%d gid=%d", uid, gid)


def _create_tls_context(cert_path: str, key_path: str) -> ssl.SSLContext:
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(certfile=cert_path, keyfile=key_path)
    return ctx


async def _wait_readable(loop: asyncio.AbstractEventLoop, sock: socket.socket, timeout: float = 5.0) -> bool:
    fut: asyncio.Future[bool] = loop.create_future()

    def _on_ready() -> None:
        if not fut.done():
            fut.set_result(True)

    loop.add_reader(sock.fileno(), _on_ready)
    try:
        await asyncio.wait_for(fut, timeout=timeout)
        return True
    except (asyncio.TimeoutError, OSError):
        return False
    finally:
        try:
            loop.remove_reader(sock.fileno())
        except Exception:
            pass


async def _run_dual_protocol_port(
    loop: asyncio.AbstractEventLoop,
    host: str,
    port: int,
    protocol_factory,
    ssl_ctx: ssl.SSLContext,
    stop_event: asyncio.Event,
) -> None:
    """Serve BOTH native TLS (HTTPS/WSS) AND plaintext HTTP->HTTPS redirect on one port (e.g. :8080).

    Peeks only TCP byte 0 via MSG_PEEK without consuming it:
      - 0x16 (TLS ClientHello) -> hands untouched socket directly to uvicorn with SSL (real client IP preserved)
      - anything else (HTTP)   -> hands untouched socket to uvicorn without SSL (triggers 308->HTTPS or trusted proxy)
    This guarantees zero-breakage upgrades on older compose.yaml files that only expose 8080:8080!
    """
    listen_sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    listen_sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listen_sock.bind((host, port))
    listen_sock.listen(128)
    listen_sock.setblocking(False)

    max_pending_peek = 128

    async def _handle_conn(conn: socket.socket) -> None:
        conn.setblocking(False)
        try:
            if not await _wait_readable(loop, conn, timeout=3.0):
                conn.close()
                return
            try:
                first = conn.recv(1, socket.MSG_PEEK)
            except OSError:
                conn.close()
                return
            if not first:
                conn.close()
                return
            use_ssl: Optional[ssl.SSLContext] = ssl_ctx if first[0] == 0x16 else None
            await loop.connect_accepted_socket(protocol_factory, conn, ssl=use_ssl)
        except Exception:
            try:
                conn.close()
            except Exception:
                pass

    accept_tasks = set()
    try:
        while not stop_event.is_set():
            accept_fut = asyncio.ensure_future(loop.sock_accept(listen_sock))
            stop_fut = asyncio.ensure_future(stop_event.wait())
            done, pending = await asyncio.wait(
                {accept_fut, stop_fut},
                return_when=asyncio.FIRST_COMPLETED,
            )
            for p in pending:
                p.cancel()
            if stop_fut in done:
                if accept_fut in done and not accept_fut.cancelled():
                    try:
                        c, _ = accept_fut.result()
                        c.close()
                    except Exception:
                        pass
                break
            try:
                conn, _addr = accept_fut.result()
            except OSError:
                continue
            if len(accept_tasks) >= max_pending_peek:
                try:
                    conn.close()
                except Exception:
                    pass
                continue
            t = asyncio.create_task(_handle_conn(conn))
            accept_tasks.add(t)
            t.add_done_callback(accept_tasks.discard)
    finally:
        listen_sock.close()
        for t in list(accept_tasks):
            t.cancel()


async def _serve_dual(https_enabled: bool, https_port: int, http_port: int, cert_path: str, key_path: str) -> None:
    import uvicorn
    import main  # Imported after privilege drop so DB/cache files are created as non-root

    loop = asyncio.get_running_loop()
    stop_event = asyncio.Event()
    servers = []
    extra_tasks = []

    if https_enabled:
        tls_cfg = uvicorn.Config(
            main.app,
            host="0.0.0.0",
            port=https_port,
            ssl_certfile=cert_path,
            ssl_keyfile=key_path,
            ssl_version=ssl.PROTOCOL_TLS_SERVER,
            server_header=False,
            lifespan="on",
        )
        primary_srv = uvicorn.Server(tls_cfg)
        servers.append(primary_srv)

        if http_port > 0 and http_port != https_port:
            # Share lifespan state cleanly while serving BOTH HTTPS/WSS and HTTP->HTTPS redirect on :8080
            dual_cfg = uvicorn.Config(
                main.app,
                host="0.0.0.0",
                port=http_port,
                server_header=False,
                lifespan="off",
            )
            dual_cfg.load()
            ssl_ctx = _create_tls_context(cert_path, key_path)
            def proto_factory():
                lifespan_obj = getattr(primary_srv, "lifespan", None)
                app_state = lifespan_obj.state if lifespan_obj is not None else {}
                return dual_cfg.http_protocol_class(
                    config=dual_cfg,
                    server_state=primary_srv.server_state,
                    app_state=app_state,
                    _loop=loop,
                )
            extra_tasks.append(
                asyncio.create_task(
                    _run_dual_protocol_port(loop, "0.0.0.0", http_port, proto_factory, ssl_ctx, stop_event)
                )
            )
    else:
        cfg = uvicorn.Config(
            main.app,
            host="0.0.0.0",
            port=http_port,
            server_header=False,
            lifespan="on",
        )
        servers.append(uvicorn.Server(cfg))

    # Disable uvicorn's internal signal handlers so we shut down all listeners cleanly together
    for srv in servers:
        srv.install_signal_handlers = lambda: None  # type: ignore[method-assign]

    def _trigger_shutdown() -> None:
        stop_event.set()
        for srv in servers:
            srv.should_exit = True

    for sig in (signal.SIGINT, signal.SIGTERM):
        try:
            loop.add_signal_handler(sig, _trigger_shutdown)
        except NotImplementedError:
            pass

    if https_enabled:
        logger.info("CCTV Web TLS active on :%d and dual-mode HTTPS/redirect on :%d", https_port, http_port)
    else:
        logger.info("CCTV Web listening on :%d (TLS terminated externally)", http_port)

    try:
        await asyncio.gather(*(srv.serve() for srv in servers))
    finally:
        stop_event.set()
        if extra_tasks:
            await asyncio.gather(*extra_tasks, return_exceptions=True)


def run() -> None:
    db_path = os.environ.get("DB_PATH", "/data/cctv.db")
    data_dir = os.path.dirname(db_path) or "/data"
    https_enabled = _env_bool("HTTPS_ENABLED", True)
    https_port = int(os.environ.get("HTTPS_PORT", "8443") or "8443")
    http_port = int(os.environ.get("HTTP_PORT", "8080") or "8080")
    cert_path = os.environ.get("TLS_CERT_FILE", os.path.join(data_dir, "tls", "cert.pem"))
    key_path = os.environ.get("TLS_KEY_FILE", os.path.join(data_dir, "tls", "key.pem"))

    if https_enabled:
        _ensure_tls_certificate(cert_path, key_path)

    _drop_privileges_if_root(data_dir, cert_path, key_path)
    asyncio.run(_serve_dual(https_enabled, https_port, http_port, cert_path, key_path))


if __name__ == "__main__":
    run()
