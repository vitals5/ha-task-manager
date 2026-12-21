"""Unit tests for Task Manager standalone PWA views, OAuth2 proxy, and bundled assets."""
from __future__ import annotations

import asyncio
import importlib.util
import json
from pathlib import Path
import struct
import sys
import tempfile
import types
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, MagicMock

ROOT = Path(__file__).resolve().parent.parent
COMP_DIR = ROOT / "custom_components" / "task_manager"
PWA_DIR = COMP_DIR / "frontend" / "pwa"


def _load_pwa_module_with_fakes():
    """Load custom_components.task_manager.pwa with isolated fake aiohttp/homeassistant modules."""
    aiohttp_mod = types.ModuleType("aiohttp")
    aiohttp_web = types.ModuleType("aiohttp.web")

    class _FakeHTTPException(Exception):
        def __init__(self, status: int = 400, headers=None, location: str | None = None) -> None:
            super().__init__(f"HTTP {status}")
            self.status = status
            self.headers = dict(headers or {})
            self.location = location

    class _FakeHTTPFound(_FakeHTTPException):
        def __init__(self, location: str) -> None:
            super().__init__(status=302, location=location)

    class _FakeResponse:
        def __init__(
            self, status: int = 200, text: str = "", body: bytes = b"", headers=None
        ) -> None:
            self.status = status
            self.text = text
            self.body = body
            self.headers = dict(headers or {})

    aiohttp_web.Response = _FakeResponse
    aiohttp_web.HTTPException = _FakeHTTPException
    aiohttp_web.HTTPFound = _FakeHTTPFound
    aiohttp_web.Request = object
    aiohttp_web.StreamResponse = object
    aiohttp_mod.web = aiohttp_web

    ha_mod = types.ModuleType("homeassistant")
    ha_mod.__path__ = []
    ha_components = types.ModuleType("homeassistant.components")
    ha_components.__path__ = []
    ha_http = types.ModuleType("homeassistant.components.http")
    ha_core = types.ModuleType("homeassistant.core")

    class _FakeView:
        pass

    ha_http.HomeAssistantView = _FakeView
    ha_core.HomeAssistant = object

    pkg_mod = types.ModuleType("custom_components.task_manager")
    pkg_mod.__path__ = [str(COMP_DIR)]

    const_spec = importlib.util.spec_from_file_location(
        "custom_components.task_manager.const", COMP_DIR / "const.py"
    )
    assert const_spec and const_spec.loader
    const_mod = importlib.util.module_from_spec(const_spec)

    module_names = (
        "aiohttp",
        "aiohttp.web",
        "homeassistant",
        "homeassistant.components",
        "homeassistant.components.http",
        "homeassistant.core",
        "custom_components.task_manager",
        "custom_components.task_manager.const",
        "custom_components.task_manager.pwa",
    )
    saved = {name: sys.modules.get(name) for name in module_names}
    try:
        sys.modules["aiohttp"] = aiohttp_mod
        sys.modules["aiohttp.web"] = aiohttp_web
        sys.modules["homeassistant"] = ha_mod
        sys.modules["homeassistant.components"] = ha_components
        sys.modules["homeassistant.components.http"] = ha_http
        sys.modules["homeassistant.core"] = ha_core
        sys.modules["custom_components.task_manager"] = pkg_mod
        sys.modules["custom_components.task_manager.const"] = const_mod
        const_spec.loader.exec_module(const_mod)

        pwa_spec = importlib.util.spec_from_file_location(
            "custom_components.task_manager.pwa", COMP_DIR / "pwa.py"
        )
        assert pwa_spec and pwa_spec.loader
        pwa_mod = importlib.util.module_from_spec(pwa_spec)
        sys.modules["custom_components.task_manager.pwa"] = pwa_mod
        pwa_spec.loader.exec_module(pwa_mod)
    finally:
        for name, prev in saved.items():
            if prev is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = prev

    return pwa_mod, const_mod, aiohttp_web


PWA_MOD, CONST_MOD, FAKE_WEB = _load_pwa_module_with_fakes()


class TestTaskManagerPwaAssetsAndViews(unittest.TestCase):
    """Tests for asset resolution, security checks, HTTP views, and OAuth2 CORS proxy."""

    def test_resolve_pwa_asset_and_security(self):
        with tempfile.TemporaryDirectory() as tmp:
            frontend_dir = Path(tmp) / "frontend"
            pwa_dir = frontend_dir / "pwa"
            pwa_dir.mkdir(parents=True)
            (frontend_dir / "task-manager-panel.js").write_text("// panel", encoding="utf-8")
            (pwa_dir / "index.html").write_text("<html></html>", encoding="utf-8")
            (pwa_dir / "sw.js").write_text("// sw", encoding="utf-8")
            (pwa_dir / "pwa-app.js").write_text("// app", encoding="utf-8")
            (pwa_dir / "manifest.webmanifest").write_text("{}", encoding="utf-8")
            (pwa_dir / "pwa-192x192.png").write_bytes(b"\x89PNG")

            # Single-source panel serving from frontend_dir
            res_panel = PWA_MOD.resolve_pwa_asset(pwa_dir, frontend_dir, "task-manager-panel.js")
            self.assertIsNotNone(res_panel)
            self.assertEqual(res_panel[0], (frontend_dir / "task-manager-panel.js").resolve())
            self.assertEqual(res_panel[1], "application/javascript; charset=utf-8")
            self.assertEqual(res_panel[2], "no-cache")
            self.assertEqual(res_panel[3], {})

            # Mutable app shell assets
            res_idx = PWA_MOD.resolve_pwa_asset(pwa_dir, frontend_dir, "index.html")
            self.assertEqual(res_idx[1], "text/html; charset=utf-8")
            self.assertEqual(res_idx[2], "no-cache")

            res_sw = PWA_MOD.resolve_pwa_asset(pwa_dir, frontend_dir, "sw.js")
            self.assertEqual(res_sw[2], "no-cache")
            self.assertEqual(res_sw[3], {"Service-Worker-Allowed": "/task-manager-app/"})

            res_manifest = PWA_MOD.resolve_pwa_asset(pwa_dir, frontend_dir, "manifest.webmanifest")
            self.assertEqual(res_manifest[1], "application/manifest+json; charset=utf-8")
            self.assertEqual(res_manifest[2], "no-cache")

            res_app = PWA_MOD.resolve_pwa_asset(pwa_dir, frontend_dir, "pwa-app.js")
            self.assertEqual(res_app[1], "application/javascript; charset=utf-8")
            self.assertEqual(res_app[2], "no-cache")

            # Icon caching
            res_png = PWA_MOD.resolve_pwa_asset(pwa_dir, frontend_dir, "pwa-192x192.png")
            self.assertEqual(res_png[1], "image/png")
            self.assertEqual(res_png[2], "public, max-age=86400")

            # Reject traversal, absolute paths, null bytes, missing files
            for bad in (
                "",
                "../task-manager-panel.js",
                "/etc/passwd",
                "\\windows\\system32",
                "index.html\x00.png",
                "./index.html",
                "sub//index.html",
                "does-not-exist.js",
            ):
                self.assertIsNone(PWA_MOD.resolve_pwa_asset(pwa_dir, frontend_dir, bad), bad)

    def test_redirect_index_and_asset_views(self):
        async def _run():
            hass = MagicMock()
            hass.async_add_executor_job = AsyncMock(side_effect=lambda fn: fn())

            redirect_view = PWA_MOD.TaskManagerPwaRedirectView()
            self.assertEqual(redirect_view.url, "/task-manager-app")
            self.assertFalse(redirect_view.requires_auth)
            with self.assertRaises(FAKE_WEB.HTTPFound) as ctx:
                await redirect_view.get(SimpleNamespace(query_string="task_id=42"))
            self.assertEqual(ctx.exception.location, "/task-manager-app/?task_id=42")

            with self.assertRaises(FAKE_WEB.HTTPFound) as ctx_empty:
                await redirect_view.get(SimpleNamespace(query_string=""))
            self.assertEqual(ctx_empty.exception.location, "/task-manager-app/")

            index_view = PWA_MOD.TaskManagerPwaIndexView(PWA_DIR, COMP_DIR / "frontend")
            resp_idx = await index_view.get(SimpleNamespace(app={"hass": hass}))
            self.assertEqual(resp_idx.status, 200)
            self.assertIn(b"task-manager-panel.js", resp_idx.body)
            self.assertEqual(resp_idx.headers["Cache-Control"], "no-cache")

            asset_view = PWA_MOD.TaskManagerPwaAssetView(PWA_DIR, COMP_DIR / "frontend")
            resp_sw = await asset_view.get(SimpleNamespace(app={"hass": hass}), "sw.js")
            self.assertEqual(resp_sw.status, 200)
            self.assertEqual(resp_sw.headers["Service-Worker-Allowed"], "/task-manager-app/")

            resp_panel = await asset_view.get(SimpleNamespace(app={"hass": hass}), "task-manager-panel.js")
            self.assertEqual(resp_panel.status, 200)
            self.assertIn(b"task-manager-panel", resp_panel.body)

            resp_404 = await asset_view.get(SimpleNamespace(app={"hass": hass}), "../secret.py")
            self.assertEqual(resp_404.status, 404)

        asyncio.run(_run())

    def test_oauth_token_cors_proxy(self):
        self.assertEqual(CONST_MOD.PWA_OAUTH_TOKEN_PATH, "/task-manager-app/oauth/token")
        self.assertEqual(
            PWA_MOD.TaskManagerOAuthTokenView.url, "/task-manager-app/oauth/token"
        )
        self.assertFalse(PWA_MOD.TaskManagerOAuthTokenView.requires_auth)

        calls: list[dict[str, str]] = []
        mode = {"behavior": "ok"}

        async def _fake_ha_token_handler(req):
            calls.append(dict(await req.post()))
            if mode["behavior"] == "http_exc":
                raise FAKE_WEB.HTTPException(status=400)
            return FAKE_WEB.Response(status=200, text='{"access_token":"tok"}')

        class _FakeRoute:
            method = "POST"
            handler = staticmethod(_fake_ha_token_handler)

        class _FakeRouter:
            def __init__(self, has_route: bool = True):
                self._has_route = has_route

            def get(self, name: str):
                return [_FakeRoute()] if self._has_route and name == "api:auth:token" else None

            def resources(self):
                return []

        class _FakeRequest:
            def __init__(
                self,
                origin: str | None,
                form: dict[str, str],
                has_route: bool = True,
                scheme: str = "https",
                host: str = "ha.example.com",
            ) -> None:
                self.headers = {"Origin": origin} if origin is not None else {}
                self.scheme = scheme
                self.host = host
                self.app = SimpleNamespace(router=_FakeRouter(has_route=has_route))
                self._form = form

            async def post(self):
                return self._form

        view = PWA_MOD.TaskManagerOAuthTokenView()

        async def _run():
            # OPTIONS allowed for official origins and same-origin
            for ok_origin in (
                "https://taskmanager.vs-net.uk",
                "https://vitals5.github.io",
                "https://ha.example.com",
            ):
                preflight = await view.options(_FakeRequest(ok_origin, {}))
                self.assertEqual(preflight.status, 204)
                self.assertEqual(preflight.headers["Access-Control-Allow-Origin"], ok_origin)
                self.assertIn("Origin", preflight.headers["Vary"])

            # OPTIONS forbidden origin
            denied = await view.options(_FakeRequest("https://evil.example.com", {}))
            self.assertEqual(denied.status, 403)

            # POST unsupported grant_type -> 400 with CORS headers
            bad_grant = await view.post(
                _FakeRequest(
                    "https://taskmanager.vs-net.uk",
                    {"grant_type": "client_credentials"},
                )
            )
            self.assertEqual(bad_grant.status, 400)
            self.assertEqual(
                bad_grant.headers["Access-Control-Allow-Origin"],
                "https://taskmanager.vs-net.uk",
            )

            # POST client_id mismatch for official origin -> 403
            mismatch = await view.post(
                _FakeRequest(
                    "https://taskmanager.vs-net.uk",
                    {
                        "grant_type": "authorization_code",
                        "code": "abc",
                        "client_id": "https://other.example.com/",
                    },
                )
            )
            self.assertEqual(mismatch.status, 403)
            self.assertEqual(
                mismatch.headers["Access-Control-Allow-Origin"],
                "https://taskmanager.vs-net.uk",
            )

            # POST valid authorization_code delegation
            ok_resp = await view.post(
                _FakeRequest(
                    "https://taskmanager.vs-net.uk",
                    {
                        "grant_type": "authorization_code",
                        "code": "abc",
                        "client_id": "https://taskmanager.vs-net.uk/",
                    },
                )
            )
            self.assertEqual(ok_resp.status, 200)
            self.assertEqual(
                ok_resp.headers["Access-Control-Allow-Origin"],
                "https://taskmanager.vs-net.uk",
            )
            self.assertEqual(len(calls), 1)

            # POST valid refresh_token delegation
            ref_resp = await view.post(
                _FakeRequest(
                    "https://taskmanager.vs-net.uk",
                    {
                        "grant_type": "refresh_token",
                        "refresh_token": "r1",
                        "client_id": "https://taskmanager.vs-net.uk/",
                    },
                )
            )
            self.assertEqual(ref_resp.status, 200)
            self.assertEqual(len(calls), 2)

            # POST revoke allowed without client_id
            rev_resp = await view.post(
                _FakeRequest(
                    "https://taskmanager.vs-net.uk",
                    {"action": "revoke", "token": "r1"},
                )
            )
            self.assertEqual(rev_resp.status, 200)
            self.assertEqual(
                rev_resp.headers["Access-Control-Allow-Origin"],
                "https://taskmanager.vs-net.uk",
            )

            # POST missing HA token handler -> 503 with CORS headers
            missing_resp = await view.post(
                _FakeRequest(
                    "https://taskmanager.vs-net.uk",
                    {"action": "revoke", "token": "r1"},
                    has_route=False,
                )
            )
            self.assertEqual(missing_resp.status, 503)
            self.assertEqual(
                missing_resp.headers["Access-Control-Allow-Origin"],
                "https://taskmanager.vs-net.uk",
            )

            # POST HTTPException preserves CORS headers
            mode["behavior"] = "http_exc"
            with self.assertRaises(FAKE_WEB.HTTPException) as ctx:
                await view.post(
                    _FakeRequest(
                        "https://taskmanager.vs-net.uk",
                        {
                            "grant_type": "refresh_token",
                            "refresh_token": "expired",
                            "client_id": "https://taskmanager.vs-net.uk/",
                        },
                    )
                )
            self.assertEqual(
                ctx.exception.headers["Access-Control-Allow-Origin"],
                "https://taskmanager.vs-net.uk",
            )

        asyncio.run(_run())

    def test_oauth_token_view_register_bypasses_aiohttp_cors(self):
        """Ensure TaskManagerOAuthTokenView.register avoids aiohttp_cors OPTIONS collision."""
        view = PWA_MOD.TaskManagerOAuthTokenView()
        hass = MagicMock()
        added: list[tuple[str, str, object]] = []
        wrapped_calls: list[tuple[object, object, object]] = []

        def _fake_factory(h, v, fn):
            sentinel = ("wrapped", fn)
            wrapped_calls.append((h, v, fn))
            return sentinel

        def _trap_allow_cors(_route):
            raise AssertionError("aiohttp_cors must not wrap TaskManagerOAuthTokenView")

        app = {
            "allow_all_cors": _trap_allow_cors,
            "allow_configured_cors": _trap_allow_cors,
        }

        class _FakeRouter:
            def add_route(self, method, url, handler):
                added.append((method, url, handler))
                return SimpleNamespace(method=method, url=url, handler=handler)

        fake_ha = sys.modules.get("homeassistant") or types.ModuleType("homeassistant")
        fake_helpers = types.ModuleType("homeassistant.helpers")
        fake_helpers.__path__ = []
        fake_helpers_http = types.ModuleType("homeassistant.helpers.http")
        fake_helpers_http.request_handler_factory = _fake_factory

        saved = {
            name: sys.modules.get(name)
            for name in ("homeassistant", "homeassistant.helpers", "homeassistant.helpers.http")
        }
        try:
            sys.modules["homeassistant"] = fake_ha
            sys.modules["homeassistant.helpers"] = fake_helpers
            sys.modules["homeassistant.helpers.http"] = fake_helpers_http

            routes = view.register(hass, app, _FakeRouter())
        finally:
            for name, prev in saved.items():
                if prev is None:
                    sys.modules.pop(name, None)
                else:
                    sys.modules[name] = prev

        self.assertEqual(len(routes), 2)
        self.assertEqual(
            [(m, u) for m, u, _ in added],
            [
                ("post", "/task-manager-app/oauth/token"),
                ("options", "/task-manager-app/oauth/token"),
            ],
        )
        self.assertEqual(len(wrapped_calls), 2)
        self.assertEqual(added[0][2], ("wrapped", view.post))
        self.assertEqual(added[1][2], ("wrapped", view.options))

    def test_async_register_pwa_views_ordering_and_idempotency(self):
        hass = MagicMock()
        hass.data = {}
        registered = []
        hass.http.register_view = MagicMock(side_effect=lambda v: registered.append(v.url))

        PWA_MOD.async_register_pwa_views(hass)
        self.assertEqual(
            registered,
            [
                "/task-manager-app/oauth/token",
                "/task-manager-app",
                "/task-manager-app/",
                "/task-manager-app/{filename:.*}",
            ],
        )

        # Calling a second time is a no-op
        PWA_MOD.async_register_pwa_views(hass)
        self.assertEqual(len(registered), 4)

    def test_bundled_pwa_assets_integrity(self):
        required_files = [
            "index.html",
            "manifest.webmanifest",
            "sw.js",
            "pwa-app.js",
            "favicon.svg",
            "apple-touch-icon.png",
            "pwa-192x192.png",
            "pwa-512x512.png",
            "pwa-maskable-512x512.png",
        ]
        for fname in required_files:
            fpath = PWA_DIR / fname
            self.assertTrue(fpath.is_file(), f"Missing bundled PWA asset: {fpath}")

        manifest = json.loads((PWA_DIR / "manifest.webmanifest").read_text(encoding="utf-8"))
        self.assertEqual(manifest["id"], "/task-manager-app/")
        self.assertEqual(manifest["start_url"], "/task-manager-app/")
        self.assertEqual(manifest["scope"], "/task-manager-app/")
        self.assertEqual(manifest["display"], "standalone")

        expected_sizes = {
            "pwa-192x192.png": (192, 192),
            "pwa-512x512.png": (512, 512),
            "pwa-maskable-512x512.png": (512, 512),
            "apple-touch-icon.png": (180, 180),
        }
        for fname, exp in expected_sizes.items():
            raw = (PWA_DIR / fname).read_bytes()
            self.assertEqual(raw[:8], b"\x89PNG\r\n\x1a\n", fname)
            w, h = struct.unpack(">II", raw[16:24])
            self.assertEqual((w, h), exp, fname)


if __name__ == "__main__":
    unittest.main()
