"""Anonymous public health check shared by release activation and verification."""
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
import http.client
import json
import re
import ssl
import sys
import time
from urllib.error import HTTPError, URLError
from urllib.request import HTTPRedirectHandler, Request, build_opener


USER_AGENT = "Huihui release verification (anonymous GET)"
DELAYS = (1, 2, 4)
TRANSIENT = {408, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524}


class HealthError(ValueError):
    pass


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def health_url(host):
    # Accept a plain DNS host only. The scheme and path are never user-supplied.
    label = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
    if (not isinstance(host, str) or len(host) > 253
            or not re.fullmatch(rf"(?:{label}\.)+[a-z]{{2,63}}", host)):
        raise HealthError("请提供 HTTPS 站点的纯域名，不含协议、端口、路径或参数。")
    return f"https://{host}/api/health"


def fetch_health(url, instance):
    headers = {"User-Agent": USER_AGENT, "Cache-Control": "no-cache", "Accept": "application/json"}
    if instance is not None:
        headers["X-Notebook-Instance"] = instance
    request = Request(url, headers=headers)
    try:
        response = build_opener(NoRedirect).open(request, timeout=6)
    except HTTPError as exc:
        response = exc
    with response:
        body = response.read(4097) if response.status in (200, 503) else b""
        return response.status, response.headers, body


def minimum_delay(value):
    if not value:
        return 0
    if re.fullmatch(r"[0-9]+", value):
        return int(value) if len(value) < 9 else float("inf")
    try:
        return max(0, parsedate_to_datetime(value).timestamp() - time.time())
    except (ValueError, TypeError, OverflowError, OSError):
        return 0


def verify(version, runtime, expected="ready", *, host, instance=None, fetch=fetch_health, sleep=time.sleep):
    url = health_url(host)
    if instance is not None and not re.fullmatch(r"[0-9a-f]{64}", instance):
        raise HealthError("实例标识格式有误。")
    if not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version or "") or not re.fullmatch(r"[0-9a-f]{64}", runtime or ""):
        raise HealthError("请指定获准的产品版本和完整运行指纹。")
    if expected not in ("ready", "maintenance"):
        raise HealthError("未知的健康检查状态。")
    for attempt in range(len(DELAYS) + 1):
        status, headers, body = None, {}, b""
        try:
            status, headers, body = fetch(url, instance)
            reason = "http_status"
            retry = status in TRANSIENT
        except (OSError, http.client.HTTPException) as exc:
            cause = exc.reason if isinstance(exc, URLError) else exc
            retry = not isinstance(cause, ssl.SSLError)
            reason = "network" if retry else "tls"
        hosting = headers.get("X-Huihui-Hosting") == "cloudflare-workers"
        if status == 200 or (status == 503 and hosting):
            try:
                data = json.loads(body) if len(body) <= 4096 else None
            except (ValueError, UnicodeError, RecursionError):
                data = None
            if not hosting or not isinstance(data, dict) or data.get("product") != "huihui":
                reason, retry = "invalid_health", False
            elif data.get("version") != version or data.get("release") != runtime:
                reason, retry = "candidate_mismatch", False
            elif (expected == "ready" and status == 200 and data.get("state") is None
                  or expected == "maintenance" and status == 503 and data.get("state") == "maintenance"):
                reason, retry = "verified", False
            else:
                reason = "unexpected_state"
                retry = expected == "ready" and status == 503 and data.get("state") == "maintenance"
        ray = headers.get("CF-Ray", "")
        result = {"time": datetime.now(timezone.utc).isoformat(timespec="seconds"),
                  "attempt": attempt + 1, "status": status, "reason": reason,
                  "workerHeader": hosting, "ray": ray if re.fullmatch(r"[0-9a-fA-F]{16,32}(?:-[A-Z]{3})?", ray) else None}
        print(json.dumps(result), file=sys.stderr, flush=True)
        if reason == "verified":
            return {"version": version, "runtime": runtime, "state": expected, "attempts": attempt + 1}
        if not retry or attempt == len(DELAYS):
            break
        delay = max(DELAYS[attempt], minimum_delay(headers.get("Retry-After")))
        if delay > 30:
            break
        sleep(delay)
    raise HealthError("公网健康检查未通过，请查看最后一次探测的状态和 Ray ID。")
