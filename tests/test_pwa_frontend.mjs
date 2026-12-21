import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it, beforeEach } from "node:test";
import vm from "node:vm";

// Minimal in-memory Web Storage polyfill for Node test environment
function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };
}

globalThis.localStorage = createMemoryStorage();
globalThis.sessionStorage = createMemoryStorage();

const pwa = await import(
  "../custom_components/task_manager/frontend/pwa/pwa-app.js"
);

describe("Task Manager PWA OAuth2 & URL helpers", () => {
  beforeEach(() => {
    globalThis.localStorage.clear();
    globalThis.sessionStorage.clear();
  });

  it("recognizes official hosted origins and same-origin HA PWA path", () => {
    assert.equal(pwa.isHostedPwaOrigin("https://taskmanager.vs-net.uk"), true);
    assert.equal(pwa.isHostedPwaOrigin("https://vitals5.github.io/"), true);
    assert.equal(pwa.isHostedPwaOrigin("https://evil.example.com"), false);
    assert.equal(pwa.isSameOriginHAPwa("/task-manager-app"), true);
    assert.equal(pwa.isSameOriginHAPwa("/task-manager-app/"), true);
    assert.equal(pwa.isSameOriginHAPwa("/task-manager"), false);
    assert.equal(pwa.isOAuthPwaApp("https://taskmanager.vs-net.uk", "/"), true);
    assert.equal(pwa.isOAuthPwaApp("https://ha.example.com", "/task-manager-app/"), true);
    assert.equal(pwa.isOAuthPwaApp("https://ha.example.com", "/task-manager"), false);
  });

  it("validates HA OAuth URLs and extracts ?ha= parameter", () => {
    assert.equal(pwa.isValidHaOAuthUrl("https://ha.example.com"), true);
    assert.equal(pwa.isValidHaOAuthUrl("http://localhost:8123"), true);
    assert.equal(pwa.isValidHaOAuthUrl("http://127.0.0.1:8123"), true);
    assert.equal(pwa.isValidHaOAuthUrl("http://ha.example.com"), false);
    assert.equal(pwa.isValidHaOAuthUrl("ftp://ha.example.com"), false);
    assert.equal(
      pwa.extractHaUrlParam("?ha=https%3A%2F%2Fha.example.com%2Fdashboard"),
      "https://ha.example.com",
    );
    assert.equal(pwa.extractHaUrlParam("?ha=http%3A%2F%2Fha.example.com"), null);
  });

  it("builds hosted launch URL, OAuth authorize URL, and redirect URIs", () => {
    assert.equal(
      pwa.buildHostedPwaLaunchUrl("https://ha.example.com/"),
      "https://taskmanager.vs-net.uk/?ha=https%3A%2F%2Fha.example.com",
    );
    assert.equal(
      pwa.getOAuthRedirectUri("https://ha.example.com", "/task-manager-app/"),
      "https://ha.example.com/task-manager-app/",
    );
    assert.equal(
      pwa.getOAuthRedirectUri("https://vitals5.github.io", "/ha-task-manager/"),
      "https://vitals5.github.io/ha-task-manager/",
    );
    assert.equal(
      pwa.getOAuthRedirectUri("https://taskmanager.vs-net.uk", "/"),
      "https://taskmanager.vs-net.uk/",
    );

    const authUrl = new URL(
      pwa.buildOAuthAuthorizeUrl(
        "https://ha.example.com",
        "state123",
        "https://taskmanager.vs-net.uk",
        "/",
      ),
    );
    assert.equal(authUrl.origin, "https://ha.example.com");
    assert.equal(authUrl.pathname, "/auth/authorize");
    assert.equal(authUrl.searchParams.get("client_id"), "https://taskmanager.vs-net.uk/");
    assert.equal(authUrl.searchParams.get("redirect_uri"), "https://taskmanager.vs-net.uk/");
    assert.equal(authUrl.searchParams.get("state"), "state123");
  });

  it("resolves token endpoints with CORS proxy fallback for cross-origin", () => {
    assert.deepEqual(
      pwa.resolveTokenEndpoints("https://ha.example.com", "https://ha.example.com"),
      ["https://ha.example.com/auth/token"],
    );
    assert.deepEqual(
      pwa.resolveTokenEndpoints("https://ha.example.com", "https://taskmanager.vs-net.uk"),
      [
        "https://ha.example.com/task-manager-app/oauth/token",
        "https://ha.example.com/auth/token",
      ],
    );
  });

  it("resolves PWA install URL preferring HTTPS current origin then external_url", () => {
    assert.deepEqual(
      pwa.resolvePwaInstallUrl({
        currentOrigin: "https://ha.example.com",
        externalUrl: "https://other.example.com",
      }),
      {
        url: "https://ha.example.com/task-manager-app/",
        isHttps: true,
        usedExternalUrl: false,
      },
    );
    assert.deepEqual(
      pwa.resolvePwaInstallUrl({
        currentOrigin: "http://192.168.1.10:8123",
        externalUrl: "https://ha.example.com",
      }),
      {
        url: "https://ha.example.com/task-manager-app/",
        isHttps: true,
        usedExternalUrl: true,
      },
    );
    assert.deepEqual(
      pwa.resolvePwaInstallUrl({
        currentOrigin: "http://192.168.1.10:8123",
        externalUrl: null,
      }),
      {
        url: "http://192.168.1.10:8123/task-manager-app/",
        isHttps: false,
        usedExternalUrl: false,
      },
    );
  });

  it("verifies and consumes OAuth state including TTL expiration", () => {
    const state = pwa.createAndStoreOAuthState("https://ha.example.com");
    const ok = pwa.verifyAndConsumeOAuthStateWithContext(state);
    assert.equal(ok.valid, true);
    assert.equal(ok.haBaseUrl, "https://ha.example.com");

    // Second consume fails (single-use)
    const replay = pwa.verifyAndConsumeOAuthStateWithContext(state);
    assert.equal(replay.valid, false);

    // Expired state fails
    const stale = pwa.createAndStoreOAuthState("https://ha.example.com");
    assert.equal(pwa.verifyAndConsumeOAuthState(stale, Date.now() + 11 * 60 * 1000), false);
  });

  it("exchanges code, falls back on 404, deduplicates refresh, expires, and revokes", async () => {
    const seenUrls = [];
    const mockFetch = async (url, init) => {
      seenUrls.push(url);
      if (url.endsWith("/task-manager-app/oauth/token")) {
        return new Response("not found", { status: 404 });
      }
      const body = new URLSearchParams(init.body);
      assert.equal(body.get("client_id"), "https://taskmanager.vs-net.uk/");
      return new Response(
        JSON.stringify({
          access_token: "acc-1",
          refresh_token: "ref-1",
          expires_in: 1800,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const tokens = await pwa.exchangeOAuthCode({
      origin: "https://ha.example.com",
      code: "code-xyz",
      clientOrigin: "https://taskmanager.vs-net.uk",
      fetchFn: mockFetch,
    });
    assert.equal(tokens.accessToken, "acc-1");
    assert.equal(tokens.clientId, "https://taskmanager.vs-net.uk/");
    assert.deepEqual(seenUrls, [
      "https://ha.example.com/task-manager-app/oauth/token",
      "https://ha.example.com/auth/token",
    ]);

    // Deduplicated concurrent refresh
    let refreshCalls = 0;
    const refreshFetch = async () => {
      refreshCalls += 1;
      await new Promise((r) => setTimeout(r, 15));
      return new Response(
        JSON.stringify({ access_token: "acc-2", expires_in: 1800 }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };
    const [r1, r2] = await Promise.all([
      pwa.refreshOAuthTokens({
        tokens,
        clientOrigin: "https://taskmanager.vs-net.uk",
        fetchFn: refreshFetch,
      }),
      pwa.refreshOAuthTokens({
        tokens,
        clientOrigin: "https://taskmanager.vs-net.uk",
        fetchFn: refreshFetch,
      }),
    ]);
    assert.equal(refreshCalls, 1);
    assert.equal(r1.accessToken, "acc-2");
    assert.equal(r2.accessToken, "acc-2");
    assert.equal(r1.refreshToken, "ref-1");

    // 401 clears stored tokens and throws HAOAuthExpiredError
    await assert.rejects(
      pwa.refreshOAuthTokens({
        tokens: r1,
        clientOrigin: "https://taskmanager.vs-net.uk",
        fetchFn: async () => new Response("expired", { status: 401 }),
      }),
      (err) => err instanceof pwa.HAOAuthExpiredError,
    );
    assert.equal(pwa.loadStoredOAuthTokens(), null);

    // Revoke clears stored tokens cleanly
    pwa.saveStoredOAuthTokens(r1);
    let revokeAction = null;
    await pwa.revokeOAuthTokens({
      tokens: r1,
      clientOrigin: "https://taskmanager.vs-net.uk",
      fetchFn: async (_url, init) => {
        revokeAction = new URLSearchParams(init.body).get("action");
        return new Response("ok", { status: 200 });
      },
    });
    assert.equal(revokeAction, "revoke");
    assert.equal(pwa.loadStoredOAuthTokens(), null);
  });
});

describe("HAWebSocketClient", () => {
  it("converts HTTP(S) URLs to WS(S) URLs", () => {
    assert.equal(pwa.httpUrlToWsUrl("https://ha.example.com/"), "wss://ha.example.com/api/websocket");
    assert.equal(pwa.httpUrlToWsUrl("http://localhost:8123"), "ws://localhost:8123/api/websocket");
  });

  it("retries auth once with forceRefresh on auth_invalid, executes commands, and subscribes", async () => {
    const refreshFlags = [];
    const sockets = [];
    const receivedEvents = [];

    class FakeSocket {
      constructor(url) {
        this.url = url;
        this.readyState = 1;
        this.onmessage = null;
        this.onerror = null;
        this.onclose = null;
        sockets.push(this);
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "auth_required" }) }));
      }
      send(raw) {
        const msg = JSON.parse(raw);
        if (msg.type === "auth") {
          if (msg.access_token === "stale-token") {
            queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "auth_invalid", message: "Invalid" }) }));
          } else {
            queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "auth_ok" }) }));
          }
          return;
        }
        if (msg.type === "subscribe_events") {
          queueMicrotask(() => {
            this.onmessage?.({ data: JSON.stringify({ id: msg.id, type: "result", success: true, result: null }) });
            this.onmessage?.({ data: JSON.stringify({ id: msg.id, type: "event", event: { data: { entity_id: "sensor.task_manager_due" } } }) });
          });
          return;
        }
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify({ id: msg.id, type: "result", success: true, result: { ok: true } }) });
        });
      }
      close() {
        this.readyState = 3;
      }
    }

    const client = new pwa.HAWebSocketClient({
      baseUrl: "https://ha.example.com",
      getAccessToken: async (forceRefresh) => {
        refreshFlags.push(Boolean(forceRefresh));
        return forceRefresh ? "fresh-token" : "stale-token";
      },
      createWebSocket: (url) => new FakeSocket(url),
    });

    const result = await client.sendCommand({ type: "task_manager/get_data" });
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(refreshFlags, [false, true]);
    assert.equal(sockets.length, 2);

    const unsub = await client.subscribeEvents("state_changed", (ev) => receivedEvents.push(ev));
    assert.equal(receivedEvents.length, 1);
    assert.equal(receivedEvents[0].data.entity_id, "sensor.task_manager_due");
    unsub();
    client.close();
  });
});

describe("TaskManagerPanel per-device startup preferences", () => {
  const panelSource = readFileSync(
    new URL("../custom_components/task_manager/frontend/task-manager-panel.js", import.meta.url),
    "utf-8",
  );

  function loadPanelClass(storage, origin = "https://taskmanager.vs-net.uk") {
    let PanelClass = null;
    class FakeHTMLElement {
      attachShadow() {
        return { innerHTML: "", getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] };
      }
      hasAttribute() {
        return false;
      }
    }
    const sandbox = {
      console: { info() {}, warn() {}, error() {}, debug() {} },
      window: {
        location: { origin, pathname: "/", search: "", hash: "", href: `${origin}/` },
        addEventListener() {},
        removeEventListener() {},
      },
      document: {
        createElement: () => ({ textContent: "", innerHTML: "" }),
      },
      navigator: { userAgent: "node-test" },
      localStorage: storage,
      HTMLElement: FakeHTMLElement,
      customElements: {
        define(name, cls) {
          if (name === "task-manager-panel") PanelClass = cls;
        },
      },
      setTimeout,
      clearTimeout,
      URLSearchParams,
      URL,
      Intl,
    };
    vm.runInNewContext(panelSource, sandbox);
    assert.ok(PanelClass, "TaskManagerPanel should register");
    return PanelClass;
  }

  it("includes all 7 device startup preference keys in all 7 languages", () => {
    const requiredKeys = [
      "deviceStartupPrefsTitle",
      "deviceStartupPrefsDesc",
      "deviceDefaultUserLabel",
      "deviceDefaultUserAuto",
      "deviceStartupFilterLabel",
      "deviceStartupFilterActive",
      "devicePrefsSavedToast",
    ];
    for (const lang of ["en", "de", "fr", "es", "it", "nl", "pl"]) {
      const marker = new RegExp(`\\n    ${lang}: \\{[\\s\\S]*?\\n    \\},`);
      const match = panelSource.match(marker);
      assert.ok(match, `Missing I18N block for ${lang}`);
      for (const key of requiredKeys) {
        assert.match(match[0], new RegExp(`\\b${key}:\\s*"`), `Missing ${key} in ${lang}`);
      }
    }
  });

  it("persists remembered user, supports startup filter modes, cleans deleted users, and isolates origins", () => {
    const storage = createMemoryStorage();
    const PanelClass = loadPanelClass(storage);

    const users = [
      { id: "u_alice", name: "Alice", ha_user_id: "ha_alice" },
      { id: "u_bob", name: "Bob", ha_user_id: "ha_bob" },
    ];

    // 1. No saved prefs -> falls back to HA-linked user and filter "all"
    const p1 = new PanelClass();
    p1._pwaContext = { haBaseUrl: "https://ha-one.example.com" };
    p1._hass = { user: { id: "ha_alice" } };
    p1._data = { users };
    p1._applyInitialDevicePrefs();
    assert.equal(p1._activeUser, "u_alice");
    assert.equal(p1._filterAssignee, "all");

    // 2. Remember Bob + "__active__" filter on ha-one
    p1._saveDevicePrefs({ activeUserId: "u_bob", startupFilterAssignee: "__active__" });
    const p2 = new PanelClass();
    p2._pwaContext = { haBaseUrl: "https://ha-one.example.com" };
    p2._hass = { user: { id: "ha_alice" } };
    p2._data = { users };
    p2._applyInitialDevicePrefs();
    assert.equal(p2._activeUser, "u_bob");
    assert.equal(p2._filterAssignee, "u_bob");

    // 3. Different HA origin is isolated
    const pOther = new PanelClass();
    pOther._pwaContext = { haBaseUrl: "https://ha-two.example.com" };
    pOther._hass = { user: { id: "ha_alice" } };
    pOther._data = { users };
    pOther._applyInitialDevicePrefs();
    assert.equal(pOther._activeUser, "u_alice");
    assert.equal(pOther._filterAssignee, "all");

    // 4. Explicit member startup filter applies
    p2._saveDevicePrefs({ activeUserId: "u_bob", startupFilterAssignee: "u_alice" });
    const pExplicit = new PanelClass();
    pExplicit._pwaContext = { haBaseUrl: "https://ha-one.example.com" };
    pExplicit._hass = { user: { id: "ha_alice" } };
    pExplicit._data = { users };
    pExplicit._applyInitialDevicePrefs();
    assert.equal(pExplicit._activeUser, "u_bob");
    assert.equal(pExplicit._filterAssignee, "u_alice");

    // 5. Stale/deleted remembered user and filter fall back cleanly and scrub localStorage
    p2._saveDevicePrefs({ activeUserId: "u_deleted", startupFilterAssignee: "u_deleted" });
    const pStale = new PanelClass();
    pStale._pwaContext = { haBaseUrl: "https://ha-one.example.com" };
    pStale._hass = { user: { id: "ha_alice" } };
    pStale._data = { users };
    pStale._applyInitialDevicePrefs();
    assert.equal(pStale._activeUser, "u_alice");
    assert.equal(pStale._filterAssignee, "all");
    assert.deepEqual({ ...pStale._loadDevicePrefs() }, {
      activeUserId: "",
      startupFilterAssignee: "all",
    });
  });

  it("preserves flex column scroll container layout in standalone PWA", () => {
    const pwaAppSource = readFileSync(
      new URL("../custom_components/task_manager/frontend/pwa/pwa-app.js", import.meta.url),
      "utf-8",
    );
    assert.doesNotMatch(
      pwaAppSource,
      /panel\.style\.display\s*=\s*["']block["']/,
      "pwa-app.js must not override :host { display: flex } with inline display: block",
    );

    const navTabsMatch = panelSource.match(/\.nav-tabs\s*\{[^}]*\}/);
    assert.ok(navTabsMatch, "Missing .nav-tabs CSS block");
    assert.match(navTabsMatch[0], /flex-shrink:\s*0\s*;/);

    const contentAreaMatch = panelSource.match(/\.content-area\s*\{[^}]*\}/);
    assert.ok(contentAreaMatch, "Missing .content-area CSS block");
    assert.match(contentAreaMatch[0], /min-height:\s*0\s*;/);
  });
});
