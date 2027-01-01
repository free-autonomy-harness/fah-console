"""Тесты wake merge-train: scripts/wake_train.py + проводка .github/workflows/ci.yml.

Контур: merge-train (fah-manage-settings) слушает workflow_run только
своего репозитория, repository_dispatch producer-complete и голодающий
schedule. Завершение ci в fah-console до него не доходит, поэтому ci.yml
сам шлёт advisory producer-complete в manage-репо.

Проверяем офлайн (без сети и без обязательного PyYAML):
  * build_payload: строгая валидация координат (owner/name, pr > 0,
    head_sha 40 lowercase hex, workflow, run_id) — как merge_train;
  * resolve_manage_repo: HARNESS_MANAGE_REPO/--repo override (owner/name,
    голое имя, роль manage) → owner + repos.manage из fah.config.yml
    (stdlib-парсер без PyYAML), без захардкоженных owner/repo в коде;
  * post_dispatch/wake_train: POST /repos/<manage>/dispatches с payload
    producer-complete; fail-soft при HTTP/сети/пустом токене; токен не
    печатается и не попадает в результат; cross-origin редирект не уводит
    Bearer на чужой хост;
  * CLI: --help, --print-target, пропуск без токена, невалидные входы —
    exit 0 (fail-soft), токен только из env (--token-env);
  * контракт ci.yml: отдельный job wake-train (needs test, always(),
    same-repo pull_request), скрипт/конфиг из доверенного main (sparse
    checkout .wake), App-токен только на manage + contents: write,
    значения в run — только через env, все uses: запинены на 40-hex SHA.
"""
from __future__ import annotations

import io
import json
import os
import re
import subprocess
import sys
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

try:  # PyYAML на node-based раннере может отсутствовать — тесты не зависят
    import yaml  # type: ignore[import-untyped]
except ImportError:  # pragma: no cover — проверяется на раннере без PyYAML
    yaml = None  # type: ignore[assignment]

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts import wake_train as wt  # noqa: E402

WORKFLOW = ROOT / ".github" / "workflows" / "ci.yml"
CONFIG = ROOT / "fah.config.yml"
SCRIPT = ROOT / "scripts" / "wake_train.py"
MANAGE = "free-autonomy-harness/fah-manage-settings"
CONSOLE = "free-autonomy-harness/fah-console"
SHA = "a" * 40
# Сентинел токена собирается в runtime из частей: gitleaks сканирует diff и
# не должен видеть секрет-подобный литерал в фикстуре.
TOKEN = "ghs_" + "w" * 36
ENV_TOKEN = "WAKE_TEST_TOKEN"
EXPECTED_GUARD = (
    "always() && github.event_name == 'pull_request' && "
    "github.event.pull_request.head.repo.full_name == github.repository"
)
PINNED_USES = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+@[0-9a-f]{40}$")


class FakeResponse:
    def __init__(self, status: int = 204, body: bytes = b"") -> None:
        self.status = status
        self._body = body

    def read(self, size: int = -1) -> bytes:
        return self._body

    def getcode(self) -> int:
        return self.status

    def __enter__(self):
        return self

    def __exit__(self, *exc) -> bool:
        return False


def http_error(code: int, body: bytes = b'{"message": "Resource not accessible"}') -> urllib.error.HTTPError:
    return urllib.error.HTTPError(
        "https://api.github.com/repos/o/fah-manage-settings/dispatches",
        code,
        "Forbidden" if code == 403 else "Error",
        None,
        io.BytesIO(body),
    )


class BuildPayloadTest(unittest.TestCase):
    def test_valid_payload_exact_shape(self) -> None:
        payload = wt.build_payload(
            CONSOLE, 42, SHA, workflow="ci", run_id=123456
        )
        self.assertEqual(
            payload,
            {
                "event_type": "producer-complete",
                "client_payload": {
                    "repository": CONSOLE,
                    "pr": 42,
                    "head_sha": SHA,
                    "workflow": "ci",
                    "run_id": 123456,
                },
            },
        )
        inner = payload["client_payload"]
        self.assertIsInstance(inner["pr"], int)
        self.assertIsInstance(inner["run_id"], int)

    def test_string_inputs_from_env_are_coerced(self) -> None:
        payload = wt.build_payload(
            f" {CONSOLE} ", "219", SHA, workflow=" ci ", run_id="123"
        )
        inner = payload["client_payload"]
        self.assertEqual(inner["repository"], CONSOLE)
        self.assertEqual(inner["pr"], 219)
        self.assertEqual(inner["run_id"], 123)
        self.assertEqual(inner["workflow"], "ci")

    def test_optional_fields_omitted(self) -> None:
        inner = wt.build_payload(CONSOLE, 7, SHA, workflow="", run_id="")[
            "client_payload"
        ]
        self.assertEqual(
            inner, {"repository": CONSOLE, "pr": 7, "head_sha": SHA}
        )
        inner = wt.build_payload(CONSOLE, 7, SHA, workflow=None, run_id=None)[
            "client_payload"
        ]
        self.assertNotIn("workflow", inner)
        self.assertNotIn("run_id", inner)

    def test_event_type_is_named_constant(self) -> None:
        self.assertEqual(wt.EVENT_TYPE, "producer-complete")

    def test_invalid_repository_rejected(self) -> None:
        for bad in (
            "", "no-slash", "../evil/x", "a/b/c", "owner/", "/repo",
            "own er/repo", "owner/re po", "owner/..", None, 123,
        ):
            with self.subTest(repository=bad):
                with self.assertRaises(wt.WakeError):
                    wt.build_payload(bad, 1, SHA)

    def test_invalid_pr_rejected(self) -> None:
        for bad in (
            0, -1, True, False, "0", "-1", "1.5", "01", "abc",
            str(2**53), None, 1.5, "",
        ):
            with self.subTest(pr=bad):
                with self.assertRaises(wt.WakeError):
                    wt.build_payload(CONSOLE, bad, SHA)

    def test_invalid_head_sha_rejected(self) -> None:
        for bad in (
            "", "a" * 39, "a" * 41, "A" * 40, "g" * 40, SHA + "\n",
            " " + SHA, None, 123,
        ):
            with self.subTest(sha=bad):
                with self.assertRaises(wt.WakeError):
                    wt.build_payload(CONSOLE, 1, bad)

    def test_invalid_workflow_and_run_id_rejected(self) -> None:
        for bad in ("x" * (wt.MAX_WORKFLOW_LEN + 1), "ci\nrun", "ci\r\n", 5):
            with self.subTest(workflow=bad):
                with self.assertRaises(wt.WakeError):
                    wt.build_payload(CONSOLE, 1, SHA, workflow=bad)
        for bad in (0, -5, True, "abc", "0", 1.5, 2**53):
            with self.subTest(run_id=bad):
                with self.assertRaises(wt.WakeError):
                    wt.build_payload(CONSOLE, 1, SHA, run_id=bad)


class ResolveTargetTest(unittest.TestCase):
    def test_default_target_is_manage_from_config(self) -> None:
        target = wt.resolve_manage_repo(environ={})
        self.assertEqual(target, MANAGE)
        # Совпадает с repos.manage самого конфига (без литерала в модуле).
        text = CONFIG.read_text(encoding="utf-8")
        self.assertEqual(wt.parse_manage_repo_stdlib(text), target)

    def test_module_has_no_hardcoded_owner_repo(self) -> None:
        text = SCRIPT.read_text(encoding="utf-8")
        self.assertNotIn("free-autonomy-harness/", text)

    def test_override_full_repo(self) -> None:
        self.assertEqual(
            wt.resolve_manage_repo(
                override="owner/custom-manage", environ={}
            ),
            "owner/custom-manage",
        )

    def test_env_override_full_repo(self) -> None:
        self.assertEqual(
            wt.resolve_manage_repo(
                environ={"HARNESS_MANAGE_REPO": "owner/custom-manage"}
            ),
            "owner/custom-manage",
        )

    def test_env_override_role_name(self) -> None:
        self.assertEqual(
            wt.resolve_manage_repo(environ={"HARNESS_MANAGE_REPO": "manage"}),
            MANAGE,
        )

    def test_explicit_override_beats_env(self) -> None:
        self.assertEqual(
            wt.resolve_manage_repo(
                override="a/b", environ={"HARNESS_MANAGE_REPO": "c/d"}
            ),
            "a/b",
        )

    def test_invalid_override_raises(self) -> None:
        for bad in ("../evil/x", "owner/", "a/b/c", "bad repo/name", "a..b/c"):
            with self.subTest(raw=bad):
                with self.assertRaises(wt.WakeError):
                    wt.resolve_manage_repo(
                        override=bad, environ={}
                    )
        with self.assertRaises(wt.WakeError):
            wt.resolve_manage_repo(
                environ={"HARNESS_MANAGE_REPO": "../evil"}
            )
        with self.assertRaises(wt.WakeError):
            wt.resolve_manage_repo(
                environ={"HARNESS_MANAGE_REPO": "other-role"}
            )
        with self.assertRaises(wt.WakeError):
            wt.resolve_manage_repo(
                environ={"HARNESS_MANAGE_REPO": "my-manage"}
            )

    def test_config_parser_stdlib(self) -> None:
        text = (
            "# комментарий\n"
            "owner: some-owner # хвостовой комментарий\n"
            "repos:\n"
            "  core: fah-core\n"
            "  manage: fah-manage-settings\n"
            "api_keys:\n"
            "  KEY: value\n"
        )
        self.assertEqual(
            wt.parse_manage_repo_stdlib(text),
            "some-owner/fah-manage-settings",
        )

    def test_config_parser_fail_closed(self) -> None:
        for bad in (
            "",
            "owner: o\nrepos:\n  core: x\n",
            "repos:\n  manage: fah-manage-settings\n",
            "owner: ../evil\nrepos:\n  manage: x\n",
            "owner: o\nrepos:\n  manage: ../evil\n",
        ):
            with self.subTest(text=bad):
                with self.assertRaises(wt.WakeError):
                    wt.parse_manage_repo_stdlib(bad)

    def test_missing_or_oversized_config_fails_closed(self) -> None:
        with mock.patch.object(
            wt, "_read_config_text", side_effect=wt.WakeError("config не читается")
        ):
            with self.assertRaises(wt.WakeError):
                wt.resolve_manage_repo(override="", environ={})

    def test_config_size_limit(self) -> None:
        self.assertLessEqual(wt.MAX_CONFIG_BYTES, 1024 * 1024)
        with self.assertRaises(wt.WakeError):
            # Огромный файл отклоняется до разбора.
            import tempfile

            with tempfile.TemporaryDirectory() as tmp:
                path = Path(tmp) / "fah.config.yml"
                path.write_bytes(b"owner: o\n" + b"#" * (wt.MAX_CONFIG_BYTES + 1))
                wt.resolve_manage_repo(config_path=path, environ={})


class PostDispatchTest(unittest.TestCase):
    def test_valid_dispatch_request_shape(self) -> None:
        captured: dict[str, object] = {}

        def fake_open(request, timeout):
            captured["request"] = request
            captured["timeout"] = timeout
            return FakeResponse(204)

        payload = wt.build_payload(
            CONSOLE, 42, SHA, workflow="ci", run_id=777
        )
        result = wt.post_dispatch(
            MANAGE, TOKEN, payload, open_fn=fake_open
        )
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["status"], 204)
        self.assertEqual(result["target_repo"], MANAGE)
        self.assertEqual(captured["timeout"], wt.DEFAULT_TIMEOUT_SECONDS)
        request = captured["request"]
        assert isinstance(request, urllib.request.Request)
        self.assertEqual(request.full_url, f"{wt.API_BASE}/repos/{MANAGE}/dispatches")
        self.assertEqual(request.get_method(), "POST")
        self.assertEqual(request.get_header("Accept"), "application/vnd.github+json")
        self.assertEqual(request.get_header("Authorization"), f"Bearer {TOKEN}")
        self.assertEqual(request.get_header("Content-type"), "application/json")
        self.assertEqual(request.get_header("X-github-api-version"), "2022-11-28")
        sent = json.loads(request.data.decode("utf-8"))
        self.assertEqual(sent["event_type"], "producer-complete")
        self.assertEqual(sent["client_payload"]["pr"], 42)
        self.assertEqual(sent["client_payload"]["run_id"], 777)
        self.assertNotIn(TOKEN, json.dumps(result))

    def test_empty_token_skips_without_http(self) -> None:
        calls: list[object] = []
        result = wt.post_dispatch(
            MANAGE,
            "  ",
            wt.build_payload(CONSOLE, 1, SHA),
            open_fn=lambda *a, **k: calls.append(a),
        )
        self.assertFalse(result["ok"])
        self.assertTrue(result["skipped"])
        self.assertIn("fail-soft", result["error"])
        self.assertEqual(calls, [])

    def test_invalid_target_does_not_post(self) -> None:
        calls: list[object] = []
        result = wt.post_dispatch(
            "../evil/x",
            TOKEN,
            wt.build_payload(CONSOLE, 1, SHA),
            open_fn=lambda *a, **k: calls.append(a),
        )
        self.assertFalse(result["ok"])
        self.assertIn("owner/name", result["error"])
        self.assertEqual(calls, [])

    def test_http_error_is_fail_soft_and_redacted(self) -> None:
        def fake_open(request, timeout):
            raise http_error(403, json.dumps({"message": f"token {TOKEN} denied"}).encode())

        result = wt.post_dispatch(
            MANAGE,
            TOKEN,
            wt.build_payload(CONSOLE, 1, SHA),
            open_fn=fake_open,
        )
        self.assertFalse(result["ok"])
        self.assertEqual(result["status"], 403)
        self.assertIn("HTTP 403", result["error"])
        self.assertNotIn(TOKEN, json.dumps(result))

    def test_network_error_is_fail_soft_and_redacted(self) -> None:
        def fake_open(request, timeout):
            raise urllib.error.URLError(f"boom {TOKEN}")

        result = wt.post_dispatch(
            MANAGE,
            TOKEN,
            wt.build_payload(CONSOLE, 1, SHA),
            open_fn=fake_open,
        )
        self.assertFalse(result["ok"])
        self.assertIn("network error", result["error"])
        self.assertNotIn(TOKEN, json.dumps(result))

    def test_unexpected_exception_is_fail_soft(self) -> None:
        def fake_open(request, timeout):
            raise RuntimeError(f"boom {TOKEN}")

        result = wt.post_dispatch(
            MANAGE,
            TOKEN,
            wt.build_payload(CONSOLE, 1, SHA),
            open_fn=fake_open,
        )
        self.assertFalse(result["ok"])
        self.assertIn("RuntimeError", result["error"])
        self.assertNotIn(TOKEN, json.dumps(result))

    def test_cross_origin_redirect_is_refused(self) -> None:
        handler = wt._SameOriginRedirectHandler()
        req = urllib.request.Request(
            "https://api.github.com/repos/o/r/dispatches",
            method="POST",
            headers={"Authorization": f"Bearer {TOKEN}"},
        )
        self.assertIsNone(
            handler.redirect_request(
                req, None, 302, "Found", {}, "https://evil.example/steal"
            )
        )
        self.assertIsNone(
            handler.redirect_request(
                req, None, 302, "Found", {}, "http://api.github.com/repos/o/r/dispatches"
            )
        )


class WakeTrainTest(unittest.TestCase):
    def test_valid_inputs_summary(self) -> None:
        def fake_open(request, timeout):
            return FakeResponse(204)

        summary = wt.wake_train(
            CONSOLE,
            42,
            SHA,
            manage_repo=MANAGE,
            token=TOKEN,
            workflow="ci",
            run_id=777,
            open_fn=fake_open,
        )
        self.assertTrue(summary["ok"])
        self.assertEqual(summary["status"], 204)
        self.assertEqual(summary["target_repo"], MANAGE)
        self.assertEqual(summary["payload"]["event_type"], "producer-complete")
        self.assertEqual(summary["payload"]["client_payload"]["pr"], 42)

    def test_invalid_payload_does_not_post(self) -> None:
        calls: list[object] = []
        summary = wt.wake_train(
            "bad-repo",
            42,
            SHA,
            manage_repo=MANAGE,
            token=TOKEN,
            open_fn=lambda *a, **k: calls.append(a),
        )
        self.assertFalse(summary["ok"])
        self.assertIn("invalid payload", summary["error"])
        self.assertEqual(calls, [])

    def test_empty_token_skips(self) -> None:
        calls: list[object] = []
        summary = wt.wake_train(
            CONSOLE,
            42,
            SHA,
            manage_repo=MANAGE,
            token="",
            open_fn=lambda *a, **k: calls.append(a),
        )
        self.assertFalse(summary["ok"])
        self.assertTrue(summary["skipped"])
        self.assertEqual(calls, [])


class MainCliTest(unittest.TestCase):
    def _run(self, args: list[str], env: dict[str, str]) -> subprocess.CompletedProcess[str]:
        merged = os.environ.copy()
        merged.pop(ENV_TOKEN, None)
        merged.update(env)
        return subprocess.run(
            [sys.executable, str(SCRIPT), *args],
            capture_output=True,
            text=True,
            env=merged,
            timeout=30,
            check=False,
        )

    def test_help_exits_zero_and_has_no_token_flag(self) -> None:
        proc = self._run(["--help"], {})
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("--token-env", proc.stdout)
        parser = wt.build_parser()
        options: set[str] = set()
        for action in parser._actions:
            options.update(action.option_strings)
        self.assertNotIn("--token", options)
        for option in options:
            if option.startswith("--token"):
                self.assertEqual(option, "--token-env", option)

    def test_cli_missing_token_skips_fail_soft(self) -> None:
        proc = self._run(
            [
                "--repository", CONSOLE,
                "--pr", "42",
                "--head-sha", SHA,
                "--repo", MANAGE,
                "--token-env", ENV_TOKEN,
            ],
            {ENV_TOKEN: ""},
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("fail-soft", proc.stdout)
        self.assertIn(ENV_TOKEN, proc.stdout)
        self.assertNotIn(SHA, proc.stdout)

    def test_cli_invalid_payload_exits_zero_fail_soft(self) -> None:
        proc = self._run(
            [
                "--repository", CONSOLE,
                "--pr", "0",
                "--head-sha", "not-a-sha",
                "--repo", MANAGE,
                "--token-env", ENV_TOKEN,
            ],
            {ENV_TOKEN: TOKEN},
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("invalid payload", proc.stderr)
        self.assertNotIn(TOKEN, proc.stdout + proc.stderr)

    def test_cli_print_target_outputs_repo_and_name(self) -> None:
        proc = self._run(["--print-target", "--config", str(CONFIG)], {})
        self.assertEqual(proc.returncode, 0, proc.stderr)
        lines = proc.stdout.strip().splitlines()
        self.assertEqual(lines, [f"repo={MANAGE}", "name=fah-manage-settings"])
        self.assertNotIn(SHA, proc.stdout)

    def test_cli_print_target_env_override(self) -> None:
        proc = self._run(
            ["--print-target", "--config", str(CONFIG)],
            {"HARNESS_MANAGE_REPO": "owner/custom"},
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(
            proc.stdout.strip().splitlines(),
            ["repo=owner/custom", "name=custom"],
        )

    def test_cli_print_target_missing_config_exits_nonzero(self) -> None:
        proc = self._run(
            ["--print-target", "--config", str(ROOT / "no-such-config.yml")],
            {},
        )
        self.assertEqual(proc.returncode, 1)
        self.assertIn("manage repo не разрешён", proc.stderr)

    def test_cli_dispatches_with_token_from_env_only(self) -> None:
        captured: dict[str, object] = {}

        def fake_post(target_repo, token, payload, **kwargs):
            captured["target_repo"] = target_repo
            captured["token"] = token
            captured["payload"] = payload
            return {
                "ok": True,
                "skipped": False,
                "status": 204,
                "error": "",
                "target_repo": target_repo,
            }

        argv = [
            "--repository", CONSOLE,
            "--pr", "42",
            "--head-sha", SHA,
            "--workflow", "ci",
            "--run-id", "123",
            "--repo", MANAGE,
            "--config", str(CONFIG),
            "--token-env", ENV_TOKEN,
        ]
        stdout = io.StringIO()
        stderr = io.StringIO()
        with mock.patch.dict(os.environ, {ENV_TOKEN: TOKEN}, clear=False):
            with mock.patch.object(wt, "post_dispatch", fake_post):
                with mock.patch.object(sys, "stdout", stdout):
                    with mock.patch.object(sys, "stderr", stderr):
                        rc = wt.main(argv)
        self.assertEqual(rc, 0)
        self.assertEqual(captured["target_repo"], MANAGE)
        self.assertEqual(captured["token"], TOKEN)
        payload = captured["payload"]
        assert isinstance(payload, dict)
        self.assertEqual(payload["event_type"], "producer-complete")
        self.assertEqual(payload["client_payload"]["pr"], 42)
        self.assertEqual(payload["client_payload"]["run_id"], 123)
        combined = stdout.getvalue() + stderr.getvalue()
        self.assertNotIn(TOKEN, combined)
        self.assertIn("dispatched producer-complete", stdout.getvalue())
        # Полный SHA в лог не печатаем (только префикс 12).
        self.assertNotIn(SHA, combined)

    def test_cli_error_output_is_redacted(self) -> None:
        def fake_open(request, timeout):
            raise http_error(403, json.dumps({"message": f"token {TOKEN}"}).encode())

        stdout = io.StringIO()
        stderr = io.StringIO()
        argv = [
            "--repository", CONSOLE,
            "--pr", "42",
            "--head-sha", SHA,
            "--repo", MANAGE,
            "--token-env", ENV_TOKEN,
        ]
        with mock.patch.dict(os.environ, {ENV_TOKEN: TOKEN}, clear=False):
            with mock.patch.object(wt, "_open", fake_open):
                with mock.patch.object(sys, "stdout", stdout):
                    with mock.patch.object(sys, "stderr", stderr):
                        rc = wt.main(argv)
        self.assertEqual(rc, 0)
        self.assertIn("fail-soft", stderr.getvalue())
        self.assertNotIn(TOKEN, stdout.getvalue() + stderr.getvalue())

    def test_cli_unresolvable_target_skips_fail_soft(self) -> None:
        stdout = io.StringIO()
        argv = [
            "--repository", CONSOLE,
            "--pr", "42",
            "--head-sha", SHA,
            "--config", str(ROOT / "no-such-config.yml"),
            "--token-env", ENV_TOKEN,
        ]
        with mock.patch.dict(os.environ, {ENV_TOKEN: TOKEN}, clear=False):
            with mock.patch.object(wt, "_open", side_effect=AssertionError("no HTTP")):
                with mock.patch.object(sys, "stdout", stdout):
                    rc = wt.main(argv)
        self.assertEqual(rc, 0)
        self.assertIn("fail-soft", stdout.getvalue())
        self.assertNotIn(TOKEN, stdout.getvalue())


class LocalDispatchServerTest(unittest.TestCase):
    """Реальный HTTP-путь urllib против локального стаба GitHub API."""

    def setUp(self) -> None:
        self.requests: list[dict[str, object]] = []
        self.redirect_to = ""
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                length = int(self.headers.get("Content-Length", "0"))
                raw = self.rfile.read(length)
                outer.requests.append(
                    {
                        "path": self.path,
                        "authorization": self.headers.get("Authorization", ""),
                        "accept": self.headers.get("Accept", ""),
                        "body": json.loads(raw.decode("utf-8")),
                    }
                )
                if outer.redirect_to:
                    self.send_response(302)
                    self.send_header("Location", outer.redirect_to)
                    self.send_header("Content-Length", "0")
                    self.end_headers()
                    return
                self.send_response(204)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()

    def test_real_http_dispatch(self) -> None:
        base = f"http://127.0.0.1:{self.port}"
        with mock.patch.object(wt, "API_BASE", base):
            result = wt.post_dispatch(
                MANAGE,
                TOKEN,
                wt.build_payload(CONSOLE, 42, SHA, workflow="ci", run_id=123),
            )
        self.assertTrue(result["ok"], result)
        self.assertEqual(result["status"], 204)
        self.assertEqual(len(self.requests), 1)
        req = self.requests[0]
        self.assertEqual(req["path"], f"/repos/{MANAGE}/dispatches")
        self.assertEqual(req["authorization"], f"Bearer {TOKEN}")
        self.assertEqual(req["accept"], "application/vnd.github+json")
        body = req["body"]
        assert isinstance(body, dict)
        self.assertEqual(body["event_type"], "producer-complete")
        self.assertEqual(body["client_payload"]["pr"], 42)

    def test_cross_origin_redirect_not_followed(self) -> None:
        # Второй локальный сервер (другой origin) не должен получить Bearer.
        other_hits: list[str] = []

        class Other(BaseHTTPRequestHandler):
            def do_POST(self) -> None:  # noqa: N802
                other_hits.append(self.path)
                self.send_response(204)
                self.end_headers()

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

        other = ThreadingHTTPServer(("127.0.0.1", 0), Other)
        other_port = other.server_address[1]
        threading.Thread(target=other.serve_forever, daemon=True).start()
        try:
            self.redirect_to = f"http://127.0.0.1:{other_port}/steal"
            base = f"http://127.0.0.1:{self.port}"
            with mock.patch.object(wt, "API_BASE", base):
                result = wt.post_dispatch(
                    MANAGE, TOKEN, wt.build_payload(CONSOLE, 42, SHA)
                )
            self.assertFalse(result["ok"])
            self.assertEqual(result["status"], 302)
            self.assertEqual(other_hits, [])
            self.assertNotIn(TOKEN, json.dumps(result))
        finally:
            other.shutdown()
            other.server_close()


def _wake_block(text: str) -> str:
    """Вырезать блок job'а wake-train из ci.yml (без PyYAML)."""
    lines = text.splitlines()
    start = None
    for idx, line in enumerate(lines):
        if re.match(r"^  wake-train:\s*$", line):
            start = idx
            break
    if start is None:
        raise AssertionError("job wake-train не найден в ci.yml")
    block: list[str] = []
    for line in lines[start + 1 :]:
        if line.strip() and not line.startswith("    "):
            break
        block.append(line)
    return "\n".join(block)


class CiWorkflowWakeContractTest(unittest.TestCase):
    """ci.yml: отдельный job wake-train, доверенный main, минимальный токен."""

    @classmethod
    def setUpClass(cls) -> None:
        cls.text = WORKFLOW.read_text(encoding="utf-8")
        cls.block = _wake_block(cls.text)
        cls.test_job = cls._job_block(cls.text, "test")
        cls.doc = None
        if yaml is not None:
            cls.doc = yaml.safe_load(cls.text)

    @staticmethod
    def _job_block(text: str, job: str) -> str:
        lines = text.splitlines()
        start = None
        for idx, line in enumerate(lines):
            if re.match(rf"^  {re.escape(job)}:\s*$", line):
                start = idx
                break
        if start is None:
            raise AssertionError(f"job {job} не найден в ci.yml")
        block: list[str] = []
        for line in lines[start + 1 :]:
            if line.strip() and not line.startswith("    "):
                break
            block.append(line)
        return "\n".join(block)

    def test_top_level_preserved(self) -> None:
        self.assertIn("name: CI", self.text)
        self.assertRegex(self.text, r"(?m)^on:\n  pull_request:\n  workflow_dispatch:\n")
        self.assertRegex(self.text, r"(?m)^permissions:\n  contents: read\n")
        self.assertIn("npm ci --no-audit --no-fund", self.test_job)
        self.assertIn("npm test", self.test_job)
        self.assertIn("npm run typecheck", self.test_job)
        self.assertIn("npm run build", self.test_job)

    def test_wake_job_needs_test_and_guarded(self) -> None:
        self.assertIn("needs: [test]", self.block)
        cond_lines = [
            line.strip()
            for line in self.block.splitlines()
            if line.strip().startswith("if:")
        ]
        self.assertTrue(cond_lines, "у job wake-train нет if")
        self.assertEqual(cond_lines[0], f"if: {EXPECTED_GUARD}")
        self.assertIn("runs-on: ubuntu-latest", self.block)
        self.assertIn("timeout-minutes: 5", self.block)

    def test_wake_job_uses_trusted_main_only(self) -> None:
        # В job'е ровно один checkout — доверенного main в .wake, без кода PR.
        uses = re.findall(r"(?m)^\s*-?\s*uses:\s*(\S+)", self.block)
        self.assertEqual(len(uses), 2, uses)
        self.assertTrue(uses[0].startswith("actions/checkout@"))
        self.assertTrue(uses[1].startswith("actions/create-github-app-token@"))
        self.assertIn("ref: main", self.block)
        self.assertIn("path: .wake", self.block)
        self.assertIn("/scripts/wake_train.py", self.block)
        self.assertIn("/fah.config.yml", self.block)
        self.assertIn("sparse-checkout-cone-mode: false", self.block)
        self.assertIn("persist-credentials: false", self.block)
        # Никаких ссылок на ref PR-ветки в wake-job.
        self.assertNotIn("github.head_ref", self.block)

    def test_resolve_step_prints_target_from_trusted_config(self) -> None:
        self.assertIn("--print-target", self.block)
        self.assertIn("--config .wake/fah.config.yml", self.block)
        self.assertRegex(self.block, r"python3 \.wake/scripts/wake_train\.py --print-target[^\n]*GITHUB_OUTPUT")
        self.assertIn("HARNESS_MANAGE_REPO: ${{ vars.HARNESS_MANAGE_REPO }}", self.block)

    def test_token_step_minimal_scope(self) -> None:
        self.assertIn("permission-contents: write", self.block)
        self.assertIn("app-id: ${{ secrets.APP_ID }}", self.block)
        self.assertIn("private-key: ${{ secrets.APP_PRIVATE_KEY }}", self.block)
        self.assertIn("owner: ${{ github.repository_owner }}", self.block)
        self.assertIn(
            "repositories: ${{ steps.wake-manage.outputs.name }}", self.block
        )
        # Других permission-* в токен-шаге нет.
        perms = re.findall(r"(?m)^\s*permission-[a-z-]+:\s*\S+", self.block)
        self.assertEqual([p.strip() for p in perms], ["permission-contents: write"])
        # Токен-шаг гейтится непустым именем manage (пустой resolve → нет токена).
        self.assertIn("if: steps.wake-manage.outputs.name != ''", self.block)

    def test_wake_step_fail_soft_and_env_only(self) -> None:
        self.assertGreaterEqual(self.block.count("continue-on-error: true"), 4)
        env_keys = (
            "WAKE_TOKEN: ${{ steps.wake-token.outputs.token }}",
            "WAKE_REPOSITORY: ${{ github.repository }}",
            "WAKE_PR: ${{ github.event.pull_request.number }}",
            "WAKE_HEAD_SHA: ${{ github.event.pull_request.head.sha }}",
            "WAKE_WORKFLOW: ci",
            "WAKE_RUN_ID: ${{ github.run_id }}",
            "WAKE_MANAGE_REPO: ${{ steps.wake-manage.outputs.repo }}",
        )
        for key in env_keys:
            self.assertIn(key, self.block)
        run_lines = [
            line for line in self.block.splitlines()
            if "${{" in line
        ]
        # Интерполяции выражений допустимы только в env:/with:/if:/name:,
        # но не в run-скрипте.
        for line in run_lines:
            stripped = line.strip()
            self.assertFalse(
                stripped.startswith(("python3", "--repository", "--pr", "--head-sha",
                                     "--workflow", "--run-id", "--repo", "--config",
                                     "--token-env")),
                f"интерполяция ${{{{ }}}} в run: {line}",
            )
        self.assertIn("--token-env WAKE_TOKEN", self.block)
        self.assertNotIn("--token ", self.block)
        self.assertIn('--repo "$WAKE_MANAGE_REPO"', self.block)
        self.assertIn('--config .wake/fah.config.yml', self.block)
        self.assertNotIn("secrets.", self.block.split("run: |")[-1])

    def test_no_extra_secret_usage(self) -> None:
        self.assertNotIn("toJSON(secrets)", self.text)
        self.assertNotIn("secrets.GITHUB_TOKEN", self.text)
        self.assertEqual(self.text.count("secrets.APP_ID"), 1)
        self.assertEqual(self.text.count("secrets.APP_PRIVATE_KEY"), 1)

    def test_all_uses_pinned_to_40_hex(self) -> None:
        refs: list[str] = []
        for line in self.text.splitlines():
            match = re.match(r"^\s*(?:-\s*)?uses:\s*([^\s#]+)", line)
            if match:
                refs.append(match.group(1).strip("'\""))
        self.assertTrue(refs)
        for ref in refs:
            with self.subTest(ref=ref):
                self.assertRegex(ref, PINNED_USES)
                self.assertNotRegex(ref, r"@v\d|@main$")

    def test_script_is_stdlib_only(self) -> None:
        import ast

        tree = ast.parse(SCRIPT.read_text(encoding="utf-8"))
        imported: set[str] = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imported.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.add(node.module.split(".")[0])
        allowed = set(sys.stdlib_module_names) | {"__future__"}
        self.assertEqual(imported - allowed, set())

    def test_yaml_structure_when_available(self) -> None:
        if self.doc is None:
            self.skipTest("PyYAML недоступен на раннере")
        doc = self.doc
        on = doc.get("on", doc.get(True))
        self.assertEqual(list(on), ["pull_request", "workflow_dispatch"])
        self.assertEqual(doc["permissions"], {"contents": "read"})
        jobs = doc["jobs"]
        self.assertEqual(list(jobs), ["test", "wake-train"])
        wake = jobs["wake-train"]
        self.assertEqual(wake["needs"], ["test"])
        self.assertEqual(wake["if"], EXPECTED_GUARD)
        steps = wake["steps"]
        kinds = [("uses" in s, s.get("id")) for s in steps]
        self.assertEqual(
            kinds,
            [
                (True, None),
                (False, "wake-manage"),
                (True, "wake-token"),
                (False, "wake"),
            ],
        )
        checkout = steps[0]
        self.assertTrue(checkout["uses"].startswith("actions/checkout@"))
        self.assertEqual(checkout["with"]["ref"], "main")
        self.assertEqual(checkout["with"]["path"], ".wake")
        self.assertIs(checkout["with"]["persist-credentials"], False)
        self.assertIs(checkout["with"]["sparse-checkout-cone-mode"], False)
        token = steps[2]
        self.assertTrue(token["uses"].startswith("actions/create-github-app-token@"))
        self.assertIs(token["continue-on-error"], True)
        self.assertEqual(
            set(token["with"]),
            {"app-id", "private-key", "owner", "repositories", "permission-contents"},
        )
        self.assertEqual(token["with"]["permission-contents"], "write")
        wake_step = steps[3]
        self.assertIs(wake_step["continue-on-error"], True)
        run = wake_step["run"]
        self.assertNotIn("${{", run)
        self.assertIn("python3 .wake/scripts/wake_train.py", run)


if __name__ == "__main__":
    unittest.main()
