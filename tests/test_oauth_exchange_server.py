#!/usr/bin/env python3
"""Тесты allowlist redirect_uri в oauth_exchange_server.py (audit6 P4).

Запускают реальный сервер (stdlib, без зависимостей) против локального
стаба GitHub и проверяют:
- разрешённый redirect_uri (по умолчанию origin + /fah-console/) проходит
  к GitHub и возвращает токен;
- чужой redirect_uri отклоняется 403 redirect_uri_forbidden, GitHub не
  вызывается вовсе;
- пустой allowlist (fail-closed) отклоняет любой redirect_uri;
- явный OAUTH_ALLOWED_REDIRECT_URIS переопределяет список.

Запуск: python3 -m unittest tests.test_oauth_exchange_server -v
"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib import error as urlerror
from urllib import parse as urlparse
from urllib import request as urlrequest

REPO_ROOT = Path(__file__).resolve().parent.parent
SERVER_SCRIPT = REPO_ROOT / "oauth_exchange_server.py"
ALLOWED_REDIRECT = "https://console.example/fah-console/"
OTHER_REDIRECT = "https://evil.example/callback"


def _free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


class GitHubStub:
    """Локальный стаб POST /login/oauth/access_token: считает вызовы и формы."""

    def __init__(self) -> None:
        self.calls: list[dict[str, list[str]]] = []
        stub = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self) -> None:  # noqa: N802
                stub.calls.append({"method": ["GET"]})
                body = json.dumps({
                    "access_token": "gho_test_token",
                    "token_type": "bearer",
                    "scope": "read:user public_repo",
                }).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length).decode("utf-8", errors="replace")
                form = urlparse.parse_qs(raw, keep_blank_values=True)
                stub.calls.append(form)
                if form.get("code", [""])[0] == "bad":
                    body = json.dumps({
                        "error": "bad_verification_code",
                        "error_description": "код истёк",
                    }).encode()
                    status = 400
                else:
                    body = json.dumps({
                        "access_token": "gho_test_token",
                        "token_type": "bearer",
                        "scope": "read:user public_repo",
                    }).encode()
                    status = 200
                self.send_response(status)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

        self.port = _free_port()
        self.server = ThreadingHTTPServer(("127.0.0.1", self.port), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    @property
    def token_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/login/oauth/access_token"

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()


class ExchangeServerProcess:
    """oauth_exchange_server.py как отдельный процесс с заданным env."""

    def __init__(self, env_extra: dict[str, str]) -> None:
        self.port = _free_port()
        env = os.environ.copy()
        env.update({
            "GITHUB_CLIENT_ID": "test-client-id",
            "GITHUB_CLIENT_SECRET": "test-client-secret",
            "PORT": str(self.port),
            "BIND": "127.0.0.1",
            "PYTHONUNBUFFERED": "1",
        })
        env.update(env_extra)
        self.proc = subprocess.Popen(
            [sys.executable, str(SERVER_SCRIPT)],
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        self._wait_ready()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.port}"

    def _wait_ready(self) -> None:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if self.proc.poll() is not None:
                output = self.proc.stdout.read() if self.proc.stdout else ""
                raise RuntimeError(f"exchange server exited early: {output}")
            try:
                with urlrequest.urlopen(f"{self.base_url}/healthz", timeout=0.5) as response:
                    if response.status == 200:
                        return
            except (urlerror.URLError, OSError):
                time.sleep(0.05)
        self.close()
        raise RuntimeError("exchange server did not become ready")

    def post_token(self, code: str, redirect_uri: str, origin: str | None = None) -> tuple[int, dict]:
        body = urlparse.urlencode({"code": code, "redirect_uri": redirect_uri}).encode()
        headers = {"Content-Type": "application/x-www-form-urlencoded"}
        if origin is not None:
            headers["Origin"] = origin
        request = urlrequest.Request(f"{self.base_url}/token", data=body, method="POST", headers=headers)
        try:
            with urlrequest.urlopen(request, timeout=5) as response:
                status = response.status
                raw = response.read()
        except urlerror.HTTPError as cause:
            try:
                status = cause.code
                raw = cause.read()
            finally:
                cause.close()
        return status, json.loads(raw.decode("utf-8"))

    def close(self) -> None:
        if self.proc.poll() is None:
            self.proc.terminate()
            try:
                self.proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                self.proc.kill()
                self.proc.wait(timeout=5)
        if self.proc.stdout is not None:
            self.proc.stdout.close()


class RedirectUriAllowlistTests(unittest.TestCase):
    def setUp(self) -> None:
        self.stub = GitHubStub()
        self.addCleanup(self.stub.close)

    def _start(self, env_extra: dict[str, str]) -> ExchangeServerProcess:
        env = {
            "GITHUB_TOKEN_URL": self.stub.token_url,
            "EXCHANGE_ALLOWED_ORIGINS": "https://console.example",
        }
        env.update(env_extra)
        server = ExchangeServerProcess(env)
        self.addCleanup(server.close)
        return server

    def test_allowed_redirect_uri_passes_and_returns_token(self) -> None:
        server = self._start({})
        status, payload = server.post_token("good-code", ALLOWED_REDIRECT, origin="https://console.example")
        self.assertEqual(status, 200)
        self.assertEqual(payload["access_token"], "gho_test_token")
        self.assertEqual(len(self.stub.calls), 1)
        self.assertEqual(self.stub.calls[0]["redirect_uri"], [ALLOWED_REDIRECT])
        self.assertEqual(self.stub.calls[0]["code"], ["good-code"])

    def test_foreign_redirect_uri_rejected_without_github_call(self) -> None:
        server = self._start({})
        status, payload = server.post_token("good-code", OTHER_REDIRECT, origin="https://console.example")
        self.assertEqual(status, 403)
        self.assertEqual(payload["error"], "redirect_uri_forbidden")
        # Главное: чужой redirect_uri не уходит в GitHub вообще.
        self.assertEqual(self.stub.calls, [])

    def test_subpath_and_query_variants_rejected_exact_match(self) -> None:
        server = self._start({})
        for variant in (
            "https://console.example/fah-console/extra",
            "https://console.example/fah-console/?x=1",
            "https://console.example.evil.example/fah-console/",
            "http://console.example/fah-console/",
        ):
            status, payload = server.post_token("good-code", variant, origin="https://console.example")
            self.assertEqual(status, 403, variant)
            self.assertEqual(payload["error"], "redirect_uri_forbidden", variant)
        self.assertEqual(self.stub.calls, [])

    def test_empty_allowlist_fails_closed(self) -> None:
        server = self._start({"OAUTH_ALLOWED_REDIRECT_URIS": ""})
        status, payload = server.post_token("good-code", ALLOWED_REDIRECT, origin="https://console.example")
        self.assertEqual(status, 403)
        self.assertEqual(payload["error"], "redirect_uri_forbidden")
        self.assertEqual(self.stub.calls, [])

    def test_explicit_allowlist_overrides_default(self) -> None:
        server = self._start({"OAUTH_ALLOWED_REDIRECT_URIS": "https://other.example/cb"})
        status, _ = server.post_token("good-code", ALLOWED_REDIRECT, origin="https://console.example")
        self.assertEqual(status, 403)
        status, payload = server.post_token("good-code", "https://other.example/cb")
        self.assertEqual(status, 200)
        self.assertEqual(payload["access_token"], "gho_test_token")
        self.assertEqual(len(self.stub.calls), 1)

    def test_github_error_still_propagated_for_allowed_uri(self) -> None:
        server = self._start({})
        status, payload = server.post_token("bad", ALLOWED_REDIRECT, origin="https://console.example")
        self.assertEqual(status, 400)
        self.assertEqual(payload["error"], "bad_verification_code")
        self.assertEqual(len(self.stub.calls), 1)

    def test_direct_is_allowed_redirect_uri_helper(self) -> None:
        script = (
            "import importlib.util, os, sys\n"
            "os.environ['EXCHANGE_ALLOWED_ORIGINS'] = 'https://a.example,https://b.example'\n"
            "spec = importlib.util.spec_from_file_location('srv', sys.argv[1])\n"
            "srv = importlib.util.module_from_spec(spec)\n"
            "spec.loader.exec_module(srv)\n"
            "assert srv.is_allowed_redirect_uri('https://a.example/fah-console/')\n"
            "assert srv.is_allowed_redirect_uri('https://b.example/fah-console/')\n"
            "assert not srv.is_allowed_redirect_uri('')\n"
            "assert not srv.is_allowed_redirect_uri('https://a.example/')\n"
            "print('ok')\n"
        )
        result = subprocess.run(
            [sys.executable, "-c", script, str(SERVER_SCRIPT)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "ok")


class RawGitHubStub:
    """Одноразовый сырой TCP-стаб GitHub: отдаёт заранее заданные байты ответа."""

    def __init__(self, raw_response: bytes) -> None:
        self.raw_response = raw_response
        self.sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(1)
        self.port = self.sock.getsockname()[1]
        self.thread = threading.Thread(target=self._serve, daemon=True)
        self.thread.start()

    def _serve(self) -> None:
        try:
            conn, _ = self.sock.accept()
        except OSError:
            return
        try:
            conn.recv(65536)
            conn.sendall(self.raw_response)
        except OSError:
            pass
        finally:
            try:
                conn.close()
            except OSError:
                pass
            try:
                self.sock.close()
            except OSError:
                pass

    @property
    def token_url(self) -> str:
        return f"http://127.0.0.1:{self.port}/login/oauth/access_token"

    def close(self) -> None:
        try:
            self.sock.close()
        except OSError:
            pass


class UpstreamMalformedHttpTests(unittest.TestCase):
    """Некорректный HTTP-ответ upstream обязан стать JSON 502, а не обрывом соединения."""

    MALFORMED_RESPONSES = {
        "bad-status-line": b"NOT HTTP AT ALL\r\n\r\n",
        "bad-chunked": (
            b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n"
            b"Transfer-Encoding: chunked\r\nConnection: close\r\n\r\nZZZ\r\n"
        ),
        "huge-header-line": (
            b"HTTP/1.1 200 OK\r\nX-Foo: " + b"a" * 100_000 + b"\r\nContent-Length: 0\r\n\r\n"
        ),
    }

    def _start(self, stub: RawGitHubStub) -> ExchangeServerProcess:
        self.addCleanup(stub.close)
        server = ExchangeServerProcess(
            {
                "GITHUB_TOKEN_URL": stub.token_url,
                "EXCHANGE_ALLOWED_ORIGINS": "https://console.example",
                "OAUTH_ALLOWED_REDIRECT_URIS": ALLOWED_REDIRECT,
            }
        )
        self.addCleanup(server.close)
        return server

    def test_malformed_upstream_http_returns_json_502_without_dropping_connection(self) -> None:
        for label, raw in self.MALFORMED_RESPONSES.items():
            with self.subTest(label=label):
                stub = RawGitHubStub(raw)
                server = self._start(stub)
                status, payload = server.post_token(
                    "good-code", ALLOWED_REDIRECT, origin="https://console.example"
                )
                self.assertEqual(status, 502, label)
                self.assertEqual(payload["error"], "upstream_invalid_response", label)
                # Сервер жив после сбоя upstream: следующий запрос обслуживается.
                status2, payload2 = server.post_token(
                    "good-code", OTHER_REDIRECT, origin="https://console.example"
                )
                self.assertEqual(status2, 403, label)
                self.assertEqual(payload2["error"], "redirect_uri_forbidden", label)

    def test_truncated_4xx_upstream_body_returns_json_502(self) -> None:
        stub = RawGitHubStub(
            b"HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\n"
            b"Content-Length: 100\r\nConnection: close\r\n\r\n{\"error\":"
        )
        server = self._start(stub)
        status, payload = server.post_token(
            "good-code", ALLOWED_REDIRECT, origin="https://console.example"
        )
        self.assertEqual(status, 502)
        self.assertEqual(payload["error"], "upstream_invalid_response")


class UpstreamRedirectAndSsrfTests(unittest.TestCase):
    """Запрет редиректов, не-http(s) схем и утечек client_secret (audit12)."""

    def test_upstream_redirect_is_not_followed_and_returns_502(self) -> None:
        target_stub = GitHubStub()
        self.addCleanup(target_stub.close)

        for code, reason in (
            (301, "Moved Permanently"),
            (302, "Found"),
            (303, "See Other"),
            (307, "Temporary Redirect"),
        ):
            with self.subTest(status=code):
                redirect_stub = RawGitHubStub(
                    (
                        f"HTTP/1.1 {code} {reason}\r\n"
                        f"Location: {target_stub.token_url}\r\n"
                        "Content-Length: 0\r\nConnection: close\r\n\r\n"
                    ).encode("ascii")
                )
                self.addCleanup(redirect_stub.close)

                server = ExchangeServerProcess(
                    {
                        "GITHUB_TOKEN_URL": redirect_stub.token_url,
                        "EXCHANGE_ALLOWED_ORIGINS": "https://console.example",
                        "OAUTH_ALLOWED_REDIRECT_URIS": ALLOWED_REDIRECT,
                    }
                )
                self.addCleanup(server.close)

                status, payload = server.post_token(
                    "good-code", ALLOWED_REDIRECT, origin="https://console.example"
                )
                self.assertEqual(status, 502)
                self.assertEqual(payload["error"], "upstream_invalid_response")
                # Цель редиректа не должна получить ни запрос, ни client_secret/code.
                self.assertEqual(target_stub.calls, [])

    def test_non_http_token_url_rejected_at_startup(self) -> None:
        for bad_url, bind in (
            ("file:///etc/passwd", "127.0.0.1"),
            ("ftp://github.com/login/oauth/access_token", "127.0.0.1"),
            ("http://github.com/login/oauth/access_token", "0.0.0.0"),
        ):
            with self.subTest(bad_url=bad_url, bind=bind):
                env = os.environ.copy()
                env.update({
                    "GITHUB_CLIENT_ID": "test-client-id",
                    "GITHUB_CLIENT_SECRET": "test-client-secret",
                    "GITHUB_TOKEN_URL": bad_url,
                    "BIND": bind,
                })
                proc = subprocess.run(
                    [sys.executable, str(SERVER_SCRIPT)],
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=5,
                    check=False,
                )
                self.assertEqual(proc.returncode, 2)

    def test_client_secret_redacted_in_upstream_error_and_handler_has_timeout(self) -> None:
        secret = "test-client-secret"
        body = json.dumps({
            "error": "invalid_client",
            "error_description": f"bad secret {secret}",
        }).encode("utf-8")
        stub = RawGitHubStub(
            (
                "HTTP/1.1 400 Bad Request\r\n"
                "Content-Type: application/json\r\n"
                f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
            ).encode("ascii")
            + body
        )
        self.addCleanup(stub.close)
        server = ExchangeServerProcess(
            {
                "GITHUB_TOKEN_URL": stub.token_url,
                "GITHUB_CLIENT_SECRET": secret,
                "EXCHANGE_ALLOWED_ORIGINS": "https://console.example",
                "OAUTH_ALLOWED_REDIRECT_URIS": ALLOWED_REDIRECT,
            }
        )
        self.addCleanup(server.close)
        status, payload = server.post_token(
            "good-code", ALLOWED_REDIRECT, origin="https://console.example"
        )
        self.assertEqual(status, 400)
        self.assertNotIn(secret, payload.get("error_description", ""))
        self.assertIn("***", payload.get("error_description", ""))

        script = (
            "import importlib.util, sys\n"
            "spec = importlib.util.spec_from_file_location('srv', sys.argv[1])\n"
            "srv = importlib.util.module_from_spec(spec)\n"
            "spec.loader.exec_module(srv)\n"
            "assert srv.ExchangeHandler.timeout == srv.UPSTREAM_TIMEOUT_SECONDS\n"
            "print('ok')\n"
        )
        result = subprocess.run(
            [sys.executable, "-c", script, str(SERVER_SCRIPT)],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(result.stdout.strip(), "ok")


if __name__ == "__main__":
    unittest.main()
