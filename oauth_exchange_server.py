#!/usr/bin/env python3
"""Серверный обменный endpoint для входа в fah-console через GitHub web flow.

Консоль (GitHub Pages, статический сайт) не может хранить client_secret:
после редиректа на github.com/login/oauth/authorize она получает одноразовый
?code=… и отправляет его сюда. Только этот сервис знает GITHUB_CLIENT_SECRET,
обменивает code на access token у GitHub и возвращает токен консоли.

Контракт (вызывается из src/auth/webFlow.ts):

    POST /token
    Content-Type: application/x-www-form-urlencoded
    body: code=<одноразовый code>&redirect_uri=<адрес возврата>

Ответы (JSON, Cache-Control: no-store):

    200 {"access_token": "…", "token_type": "bearer", "scope": "read:user public_repo"}
    400 {"error": "bad_verification_code", "error_description": "…"}   — ошибка GitHub
    400 {"error": "invalid_request", "error_description": "…"}          — плохой запрос
    403 {"error": "origin_forbidden", "error_description": "…"}         — Origin вне allowlist
    403 {"error": "redirect_uri_forbidden", "error_description": "…"}   — redirect_uri вне allowlist
    502 {"error": "upstream_unavailable" | "upstream_invalid_response", …}

Секрет и выданные токены никогда не пишутся в логи. Code одноразовый и живёт
10 минут, поэтому повторная отправка того же code возвращает ошибку GitHub.

Запуск (референсная реализация, только stdlib Python 3.10+):

    GITHUB_CLIENT_ID=Ov23li… GITHUB_CLIENT_SECRET=… \
    EXCHANGE_ALLOWED_ORIGINS=https://free-autonomy-harness.github.io \
    PORT=8787 python3 oauth_exchange_server.py

redirect_uri из тела запроса проверяется по allowlist (defense-in-depth к
проверке GitHub): по умолчанию это <каждый origin из EXCHANGE_ALLOWED_ORIGINS>
+ /fah-console/ (Callback URL OAuth App); переопределяется явным списком
OAUTH_ALLOWED_REDIRECT_URIS через запятую (точное совпадение строк). Пустой
allowlist — fail-closed: любой redirect_uri отклоняется 403.

За HTTPS-прокси (обязательно в проде: браузеры не шлют form POST на http)
сервис ставится за nginx/caddy/облачным LB, который терминирует TLS и
пробрасывает заголовок Origin как есть. Секрет держится в env/secret-manager,
не в репозитории и не в клиентском бандле (guard `no-client-secrets`).
"""

from __future__ import annotations

import http.client
import json
import os
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib import error as urlerror
from urllib import parse as urlparse
from urllib import request as urlrequest

GITHUB_TOKEN_URL = os.environ.get("GITHUB_TOKEN_URL", "https://github.com/login/oauth/access_token")
GITHUB_CLIENT_ID = os.environ.get("GITHUB_CLIENT_ID", "")
GITHUB_CLIENT_SECRET = os.environ.get("GITHUB_CLIENT_SECRET", "")
# Origin консоли, которому разрешено читать ответы (CORS) и слать запросы.
EXCHANGE_ALLOWED_ORIGINS = [
    origin.strip()
    for origin in os.environ.get(
        "EXCHANGE_ALLOWED_ORIGINS",
        "https://free-autonomy-harness.github.io",
    ).split(",")
    if origin.strip()
]
# Allowlist redirect_uri из тела POST /token (defense-in-depth: GitHub тоже
# сверяет redirect_uri с Callback URL OAuth App). Точное совпадение строк,
# как у GitHub. Явный список — OAUTH_ALLOWED_REDIRECT_URIS; без него выводим
# callback из EXCHANGE_ALLOWED_ORIGINS (origin консоли + BASE_PATH /fah-console/).
OAUTH_ALLOWED_REDIRECT_URIS = [
    uri.strip()
    for uri in os.environ.get(
        "OAUTH_ALLOWED_REDIRECT_URIS",
        ",".join(f"{origin}/fah-console/" for origin in EXCHANGE_ALLOWED_ORIGINS),
    ).split(",")
    if uri.strip()
]
BIND_ADDRESS = os.environ.get("BIND", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8787"))
EXCHANGE_PATH = "/token"
MAX_BODY_BYTES = 8192
UPSTREAM_TIMEOUT_SECONDS = 15


def log(message: str) -> None:
    """Строки лога без тел запросов, секретов и токенов."""
    print(time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), message, flush=True)


class ExchangeConfigError(RuntimeError):
    """Сервис нельзя запускать без client_id/client_secret."""


class _NoRedirectHandler(urlrequest.HTTPRedirectHandler):
    """Запрет HTTP-редиректов: client_secret и code не уходят на чужой хост."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[override]
        return None


_UPSTREAM_OPENER = urlrequest.build_opener(_NoRedirectHandler)


def is_valid_token_url(url: str, bind_address: str = BIND_ADDRESS) -> bool:
    """Разрешены только https:// (и http:// лишь при локальном BIND=127.0.0.1)."""
    parsed = urlparse.urlsplit(url.strip())
    scheme = parsed.scheme.lower()
    if parsed.netloc == "":
        return False
    if scheme == "https":
        return True
    if scheme == "http" and bind_address == "127.0.0.1":
        return True
    return False


def _redact_secret(text: str) -> str:
    if GITHUB_CLIENT_SECRET != "":
        return text.replace(GITHUB_CLIENT_SECRET, "***")
    return text


def is_allowed_redirect_uri(redirect_uri: str) -> bool:
    """redirect_uri разрешён, только если он непустой и точно совпадает с allowlist."""
    if redirect_uri == "":
        return False
    return redirect_uri in OAUTH_ALLOWED_REDIRECT_URIS


def exchange_code(code: str, redirect_uri: str) -> tuple[int, dict]:
    """Обмен code на токен у GitHub; возвращает (http_status, json_payload)."""
    if not is_valid_token_url(GITHUB_TOKEN_URL, BIND_ADDRESS):
        log("invalid GITHUB_TOKEN_URL scheme/host")
        return 502, {
            "error": "upstream_invalid_response",
            "error_description": "некорректный адрес upstream token endpoint",
        }
    form = {
        "client_id": GITHUB_CLIENT_ID,
        "client_secret": GITHUB_CLIENT_SECRET,
        "code": code,
        "grant_type": "authorization_code",
    }
    if redirect_uri != "":
        form["redirect_uri"] = redirect_uri
    request = urlrequest.Request(
        GITHUB_TOKEN_URL,
        data=urlparse.urlencode(form).encode("utf-8"),
        method="POST",
        headers={"Accept": "application/json", "Content-Type": "application/x-www-form-urlencoded"},
    )
    try:
        with _UPSTREAM_OPENER.open(request, timeout=UPSTREAM_TIMEOUT_SECONDS) as response:
            raw = response.read(MAX_BODY_BYTES)
            status = response.status
    except urlerror.HTTPError as cause:
        # GitHub отвечает ошибкой обмена тем же JSON-форматом; 3xx-редиректы
        # не следуются (_NoRedirectHandler) и отклоняются fail-closed как 502.
        status = cause.code
        if 300 <= status < 400:
            cause.close()
            log(f"upstream redirect rejected (status {status})")
            return 502, {
                "error": "upstream_invalid_response",
                "error_description": f"github token endpoint вернул redirect (status {status})",
            }
        try:
            raw = cause.read(MAX_BODY_BYTES)
        except http.client.HTTPException as read_error:
            # Обрыв/обрезанное тело на 4xx: это не «GitHub недоступен», а
            # некорректный ответ upstream — 502 без сырого traceback.
            log(f"upstream invalid response (status {status}, {type(read_error).__name__})")
            return 502, {
                "error": "upstream_invalid_response",
                "error_description": f"github token endpoint оборвал ответ (status {status})",
            }
        finally:
            cause.close()
    except http.client.HTTPException as cause:
        # Сбой разбора ответа upstream (BadStatusLine, LineTooLong,
        # IncompleteRead, неполный chunked): раньше вылетал сырым
        # traceback из BaseHTTPRequestHandler → соединение рвалось без
        # JSON-ответа, клиент получал сетевую ошибку вместо 502.
        log(f"upstream invalid response: {type(cause).__name__}")
        return 502, {
            "error": "upstream_invalid_response",
            "error_description": "github token endpoint вернул некорректный HTTP-ответ",
        }
    except (urlerror.URLError, OSError, TimeoutError) as cause:
        log(f"upstream unreachable: {type(cause).__name__}")
        return 502, {"error": "upstream_unavailable", "error_description": "github.com недоступен"}

    try:
        payload = json.loads(raw.decode("utf-8", errors="replace"))
        if not isinstance(payload, dict):
            raise ValueError("not an object")
    except (ValueError, UnicodeDecodeError):
        log(f"upstream invalid response (status {status})")
        return 502, {
            "error": "upstream_invalid_response",
            "error_description": f"github token endpoint вернул не-JSON ответ (status {status})",
        }

    if isinstance(payload.get("access_token"), str) and payload["access_token"] != "":
        # Токен отдаётся как есть; scope нормализуем к строке (GitHub шлёт строку).
        scope = payload.get("scope")
        return 200, {
            "access_token": payload["access_token"],
            "token_type": payload.get("token_type") if isinstance(payload.get("token_type"), str) else "bearer",
            "scope": scope if isinstance(scope, str) else "",
        }

    error = payload.get("error")
    if isinstance(error, str) and error != "":
        description = payload.get("error_description")
        safe_error = _redact_secret(error)
        safe_description = _redact_secret(description) if isinstance(description, str) else ""
        log(f"github rejected exchange: {safe_error}")
        return 400, {
            "error": safe_error,
            "error_description": safe_description,
        }

    log(f"upstream unexpected payload (status {status})")
    return 502, {
        "error": "upstream_invalid_response",
        "error_description": f"github token endpoint responded with status {status} без access_token",
    }


class ExchangeHandler(BaseHTTPRequestHandler):
    server_version = "fah-console-oauth-exchange/1.0"
    protocol_version = "HTTP/1.1"
    # Таймаут сокета входящего запроса: медленный клиент не держит поток вечно.
    timeout = UPSTREAM_TIMEOUT_SECONDS

    def _cors_origin(self) -> str | None:
        origin = self.headers.get("Origin", "")
        if origin != "" and origin in EXCHANGE_ALLOWED_ORIGINS:
            return origin
        return None

    def _send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        cors_origin = self._cors_origin()
        if cors_origin is not None:
            self.send_header("Access-Control-Allow-Origin", cors_origin)
            self.send_header("Vary", "Origin")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:  # noqa: N802 (имя фиксирует BaseHTTPRequestHandler)
        # Preflight для клиентов, которые шлют JSON/кастомные заголовки: форма
        # консоли CORS-simple, но не запрещаем и такой вызов.
        cors_origin = self._cors_origin()
        if cors_origin is None:
            self._send_json(403, {"error": "origin_forbidden", "error_description": "Origin не в allowlist"})
            return
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", cors_origin)
        self.send_header("Vary", "Origin")
        self.send_header("Access-Control-Allow-Methods", "POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.send_header("Access-Control-Max-Age", "600")
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:  # noqa: N802
        if urlparse.urlsplit(self.path).path == "/healthz":
            self._send_json(200, {"ok": True})
            return
        self._send_json(404, {"error": "not_found", "error_description": "Только POST /token и GET /healthz"})

    def do_POST(self) -> None:  # noqa: N802
        started = time.monotonic()
        path = urlparse.urlsplit(self.path).path
        if path != EXCHANGE_PATH:
            self._send_json(404, {"error": "not_found", "error_description": "Обмен выполняется на POST /token"})
            return
        cors_origin = self._cors_origin()
        if cors_origin is None and self.headers.get("Origin", "") != "":
            log("forbidden origin (browser callers must be allowlisted)")
            self._send_json(403, {"error": "origin_forbidden", "error_description": "Origin не в allowlist"})
            return

        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = -1
        if length < 0 or length > MAX_BODY_BYTES:
            self._send_json(400, {"error": "invalid_request", "error_description": "Некорректный Content-Length"})
            return
        try:
            raw = self.rfile.read(length) if length > 0 else b""
        except (OSError, TimeoutError):
            self._send_json(408, {"error": "invalid_request", "error_description": "Таймаут чтения тела запроса"})
            return
        form = urlparse.parse_qs(raw.decode("utf-8", errors="replace"), keep_blank_values=True)
        code_values = form.get("code", [])
        code = code_values[0].strip() if code_values else ""
        redirect_values = form.get("redirect_uri", [])
        redirect_uri = redirect_values[0].strip() if redirect_values else ""
        if code == "":
            self._send_json(400, {
                "error": "invalid_request",
                "error_description": "Параметр code обязателен (form-encoded POST /token)",
            })
            return

        if not is_allowed_redirect_uri(redirect_uri):
            log(f"forbidden redirect_uri (POST {path})")
            self._send_json(403, {
                "error": "redirect_uri_forbidden",
                "error_description": "redirect_uri не входит в allowlist обменного endpoint",
            })
            return

        status, payload = exchange_code(code, redirect_uri)
        log(f"POST {path} -> {status} ({(time.monotonic() - started) * 1000:.0f} ms)")
        self._send_json(status, payload)

    def log_message(self, format: str, *args: object) -> None:  # noqa: A002
        # Базовый лог access.log содержит путь; тел он не пишет, но дублирует
        # наш формат — глушим и логируем сами только нужное.
        return


def main() -> int:
    if GITHUB_CLIENT_ID == "" or GITHUB_CLIENT_SECRET == "":
        print(
            "Нужны переменные окружения GITHUB_CLIENT_ID и GITHUB_CLIENT_SECRET "
            "(секрет только здесь, не в клиентском бандле).",
            file=sys.stderr,
        )
        return 2
    if not is_valid_token_url(GITHUB_TOKEN_URL, BIND_ADDRESS):
        print(
            "Небезопасно: GITHUB_TOKEN_URL должен быть https:// (http:// допустим только при BIND=127.0.0.1).",
            file=sys.stderr,
        )
        return 2
    server = ThreadingHTTPServer((BIND_ADDRESS, PORT), ExchangeHandler)
    server.daemon_threads = True
    log(f"exchange endpoint listening on http://{BIND_ADDRESS}:{PORT}{EXCHANGE_PATH}")
    log(f"allowed origins: {', '.join(EXCHANGE_ALLOWED_ORIGINS) or '(никакие)'}")
    log(f"allowed redirect_uris: {', '.join(OAUTH_ALLOWED_REDIRECT_URIS) or '(никакие)'}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        log("shutdown")
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
