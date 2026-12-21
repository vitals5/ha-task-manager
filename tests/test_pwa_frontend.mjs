import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";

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
