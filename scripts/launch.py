"""Start the requested notebook from Finder or a terminal."""
import argparse
import fcntl
import ipaddress
import os
from pathlib import Path
import re
import socket
import sqlite3
import ssl
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[1]
OPENSSL = "/usr/bin/openssl"
sys.path.insert(0, str(ROOT))
from accounts import data_directory, database
from runtime_identity import LAN_PORT, LOCAL_PORT


def check_port(address, port):
    """Never contact or open a pre-existing service, even if it looks like this one."""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            probe.bind((address, port))
        except OSError as error:
            raise ValueError(f"无法使用 {address}:{port}，请检查地址或用 --port 指定其他端口。") from error


def lan_address(value):
    if not value:
        route = subprocess.run(["/sbin/route", "-n", "get", "default"], capture_output=True, text=True)
        iface = re.search(r"^\s*interface:\s*(\S+)", route.stdout, re.M)
        if iface:
            result = subprocess.run(["/usr/sbin/ipconfig", "getifaddr", iface[1]], capture_output=True, text=True)
            value = result.stdout.strip()
        if not value:
            value = input("请输入 Mac 的局域网 IPv4 地址：").strip()
    address = ipaddress.IPv4Address(value)
    if not any(address in ipaddress.ip_network(net) for net in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")):
        raise ValueError("请指定本机的局域网 IPv4 地址。")
    return str(address)


def device_certificate(address):
    directory = data_directory() / "lan-tls" / address
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    cert, key = directory / "device.crt", directory / "device.key"
    with (directory / ".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if cert.is_file() and key.is_file():
            try:
                ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(cert, key, password="")
                check = subprocess.run([OPENSSL, "x509", "-checkend", "86400", "-noout", "-in", cert],
                                       capture_output=True)
                if check.returncode == 0:
                    return cert, key
            except (OSError, ValueError):
                pass
        with tempfile.TemporaryDirectory(dir=directory) as work:
            stage = Path(work)
            config = stage / "openssl.cnf"
            config.write_text(
                "[req]\ndistinguished_name=subject\nx509_extensions=extensions\nprompt=no\n"
                f"[subject]\nCN={address}\n[extensions]\nsubjectAltName=IP:{address}\n"
                "basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\n"
                "extendedKeyUsage=serverAuth\n", encoding="ascii")
            subprocess.run([OPENSSL, "req", "-new", "-x509", "-newkey", "rsa:2048", "-sha256", "-nodes",
                            "-days", "90", "-config", config, "-keyout", stage / "key", "-out", stage / "crt"],
                           check=True, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
            (stage / "key").chmod(0o600)
            os.replace(stage / "key", key)
            os.replace(stage / "crt", cert)
    return cert, key


def main():
    if sys.version_info < (3, 9):
        raise ValueError("启动会会需要 Python 3.9 或更新版本。")
    parser = argparse.ArgumentParser(description="打开会会本机或同网服务。")
    modes = parser.add_subparsers(dest="mode", required=True)
    local = modes.add_parser("local")
    local.add_argument("--port", type=int, default=LOCAL_PORT)
    local.add_argument("--no-browser", action="store_true", help="仅启动服务")
    lan = modes.add_parser("lan")
    lan.add_argument("--port", type=int, default=LAN_PORT)
    lan.add_argument("--address", help="本机的局域网 IPv4 地址")
    lan.add_argument("--cert", type=Path)
    lan.add_argument("--key", type=Path)
    args = parser.parse_args()
    if not 1 <= args.port <= 65535:
        parser.error("端口需要在 1 到 65535 之间。")
    command = [sys.executable, "-B", str(ROOT / "server.py"), "--port", str(args.port)]
    os.umask(0o077)
    if args.mode == "local":
        address = "127.0.0.1"
        if not args.no_browser:
            command.append("--open")
    else:
        if bool(args.cert) != bool(args.key):
            parser.error("请同时提供 --cert 和 --key。")
        address = lan_address(args.address)
    check_port(address, args.port)
    with database() as db:
        first_use = db.execute("SELECT 1 FROM accounts LIMIT 1").fetchone() is None
    if first_use:
        print("首次使用，请在此创建一个本机账号。", flush=True)
        subprocess.run([sys.executable, "-B", str(ROOT / "accounts.py"), "add"], check=True)
    if args.mode == "lan":
        cert, key = (args.cert, args.key) if args.cert else device_certificate(address)
        ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER).load_cert_chain(cert, key, password="")
        print(f"同一 Wi-Fi 的设备可访问 https://{address}:{args.port}。请核对证书指纹。", flush=True)
        subprocess.run([OPENSSL, "x509", "-in", cert, "-noout", "-fingerprint", "-sha256"], check=True)
        command.extend(["--lan-ip", address, "--cert", os.fspath(cert), "--key", os.fspath(key)])
    os.execv(sys.executable, command)


if __name__ == "__main__":
    try:
        main()
    except (OSError, sqlite3.Error, ValueError, subprocess.CalledProcessError, EOFError) as exc:
        sys.exit(str(exc) or "未能读取输入。")
