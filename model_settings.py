"""Local, administrator-controlled model configuration, separate from notebook backups."""
import json
import os
from pathlib import Path
import re
import stat
import tempfile
from urllib.parse import urlsplit

PROVIDER = "HUIHUI_OPEN_PROVIDER"
NATIVE_MODEL = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9.:_-]{0,199}")
FIELDS = {
    "offline": set(),
    "codex": set(),
    "openai": {"OPENAI_API_KEY", "HUIHUI_OPENAI_MODEL"},
    "compatible": {"HUIHUI_BASE_URL", "HUIHUI_MODEL", "HUIHUI_API_KEY"},
}


def endpoint(base):
    """Accept a trusted operator's API base. Never accept an endpoint from student input."""
    try:
        if not re.fullmatch(r"[!-~]{1,512}", base) or any(c in base for c in "?#\\@%"):
            raise ValueError()
        url = urlsplit(base)
        local = url.hostname in ("127.0.0.1", "::1", "localhost")
        if (url.scheme != "https" and not (local and url.scheme == "http")) or not url.hostname:
            raise ValueError()
        if url.port == 0 or url.netloc.endswith(":") or not re.fullmatch(r"[\w.:\[\]-]+", url.netloc):
            raise ValueError()
        if not re.fullmatch(r"[/a-zA-Z0-9._~-]*", url.path) or {".", ".."}.intersection(url.path.split("/")):
            raise ValueError()
        if url.path.rstrip("/").endswith("/chat/completions"):
            raise ValueError()
        return url
    except (ValueError, TypeError):
        raise ValueError("请填 HTTPS API 根地址，不含密钥、查询参数或 /chat/completions。本机回环可用 HTTP。") from None


def compatible_settings(env):
    url = endpoint(env.get("HUIHUI_BASE_URL", ""))
    model = env.get("HUIHUI_MODEL", "")
    key = env.get("HUIHUI_API_KEY", "")
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_./:+@-]{0,191}", model):
        raise ValueError("请填写服务商提供的模型 ID。")
    if not key and url.hostname not in ("127.0.0.1", "::1", "localhost"):
        raise ValueError("远程兼容接口需要独立的 HUIHUI_API_KEY。")
    if key and not re.fullmatch(r"[!-~]{1,4096}", key):
        raise ValueError("密钥含有空格或无效字符。")
    return url, model, key


def validate_file(settings):
    if not isinstance(settings, dict) or not all(isinstance(v, str) for v in settings.values()):
        raise ValueError("模型配置格式无效。")
    provider = settings.get(PROVIDER)
    if provider not in FIELDS or settings.keys() - {PROVIDER} != FIELDS[provider]:
        raise ValueError("配置项与提供方不匹配，请重新配置。")
    if provider == "compatible":
        compatible_settings(settings)
    if provider == "openai" and (not re.fullmatch(r"[!-~]{1,4096}", settings["OPENAI_API_KEY"])
                                  or not NATIVE_MODEL.fullmatch(settings["HUIHUI_OPENAI_MODEL"])):
        raise ValueError("请检查 OpenAI 模型名和密钥。")


def config_path(*, worker=False):
    name = "worker.private.json" if worker else "models.json"
    return Path.home() / ".config" / "huihui-open" / name


def _private(info, mode):
    if info.st_uid != os.getuid() or info.st_mode != mode:
        raise ValueError("请检查模型配置的所有者和权限。目录须为 0700，文件须为 0600。")


def save_settings(settings, *, worker=False):
    validate_file(settings)
    if worker:
        if settings[PROVIDER] != "compatible":
            raise ValueError("Worker 兼容配置只接受兼容接口。")
        url, _, key = compatible_settings(settings)
        if (url.scheme != "https" or url.hostname in ("localhost", "::1")
                or url.hostname.startswith("127.") or not key
                or not re.fullmatch(r"[a-zA-Z0-9.-]+", url.hostname)):
            raise ValueError("Worker 需要远端 HTTPS 兼容地址和专属密钥。")
    target = config_path(worker=worker)
    target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    _private(target.parent.lstat(), stat.S_IFDIR | 0o700)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False, mode="w", encoding="utf-8") as stream:
        try:
            os.fchmod(stream.fileno(), 0o600)
            json.dump(settings, stream)
            stream.flush()
            os.replace(stream.name, target)
        finally:
            Path(stream.name).unlink(missing_ok=True)


def load_settings():
    # Never mix two profiles: a stale key must not follow a new endpoint.
    if PROVIDER in os.environ:
        return
    target = config_path()
    try:
        _private(target.parent.lstat(), stat.S_IFDIR | 0o700)
        fd = os.open(target, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except FileNotFoundError:
        return
    with os.fdopen(fd, "rb") as stream:
        _private(os.fstat(fd), stat.S_IFREG | 0o600)
        raw = stream.read(16385)
        try:
            if len(raw) > 16384:
                raise ValueError()
            settings = json.loads(raw)
        except (ValueError, RecursionError):
            raise ValueError("模型配置无法读取，请重新运行 python3 -B scripts/configure.py。") from None
    validate_file(settings)
    os.environ.update(settings)
