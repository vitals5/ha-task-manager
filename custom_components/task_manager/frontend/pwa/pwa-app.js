/**
 * Standalone PWA shell for Task Manager (OAuth2 + WebSocket adapter).
 * Works both on the official hosted domain (https://taskmanager.vs-net.uk/)
 * and on the same-origin Home Assistant fallback (/task-manager-app/).
 */

export const OAUTH_TOKEN_KEY = "task_manager_ha_oauth_v1";
export const OAUTH_STATE_KEY = "task_manager_ha_oauth_state_v1";
export const OAUTH_TARGET_URL_KEY = "task_manager_ha_oauth_target_v1";
export const PWA_LANG_KEY = "task_manager_pwa_lang_v1";
export const PWA_APP_PATH = "/task-manager-app";
export const PWA_OAUTH_TOKEN_PATH = "/task-manager-app/oauth/token";
export const OFFICIAL_PWA_BASE_URL = "https://taskmanager.vs-net.uk/";
export const HOSTED_PWA_ORIGINS = [
  "https://taskmanager.vs-net.uk",
  "https://vitals5.github.io",
];

const STATE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_TOKEN_BUFFER_MS = 60_000;
const READ_ONLY_TM_COMMANDS = new Set([
  "task_manager/get_data",
  "task_manager/get_ha_numeric_entities",
  "task_manager/get_ha_scripts",
  "task_manager/get_ha_todo_entities",
]);

export class HAOAuthExpiredError extends Error {
  constructor(message = "Home Assistant session expired. Please sign in again.") {
    super(message);
    this.name = "HAOAuthExpiredError";
  }
}

export class HAWebSocketError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "HAWebSocketError";
    this.code = code;
  }
}

const inFlightRefreshes = new Map();

function safeLocalStorage() {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function safeSessionStorage() {
  try {
    return typeof sessionStorage !== "undefined" ? sessionStorage : null;
  } catch {
    return null;
  }
}

export function normalizeOrigin(origin) {
  const raw =
    origin !== undefined
      ? origin
      : typeof window !== "undefined"
        ? window.location.origin
        : "";
  return String(raw).trim().replace(/\/+$/, "");
}

export function isSameOriginHAPwa(pathname) {
  const path =
    pathname !== undefined
      ? pathname
      : typeof window !== "undefined"
        ? window.location.pathname
        : "";
  return path === PWA_APP_PATH || path.startsWith(`${PWA_APP_PATH}/`);
}

export function isHostedPwaOrigin(origin) {
  const norm = normalizeOrigin(origin).toLowerCase();
  return HOSTED_PWA_ORIGINS.includes(norm);
}

export function isOAuthPwaApp(origin, pathname) {
  return isSameOriginHAPwa(pathname) || isHostedPwaOrigin(origin);
}

export function isValidHaOAuthUrl(raw) {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:") return Boolean(parsed.hostname);
    if (parsed.protocol === "http:") {
      return (
        parsed.hostname === "localhost" ||
        parsed.hostname === "127.0.0.1" ||
        parsed.hostname === "[::1]"
      );
    }
    return false;
  } catch {
    return false;
  }
}

export function extractHaUrlParam(search) {
  const raw = new URLSearchParams(search || "").get("ha");
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!isValidHaOAuthUrl(trimmed)) return null;
  try {
    return normalizeOrigin(new URL(trimmed).origin);
  } catch {
    return null;
  }
}

export function loadStoredOAuthTargetUrl() {
  const raw = safeLocalStorage()?.getItem(OAUTH_TARGET_URL_KEY);
  if (!raw) return "";
  return isValidHaOAuthUrl(raw) ? normalizeOrigin(raw) : "";
}

export function saveStoredOAuthTargetUrl(baseUrl) {
  const norm = normalizeOrigin(baseUrl);
  if (!norm || !isValidHaOAuthUrl(norm)) return;
  safeLocalStorage()?.setItem(OAUTH_TARGET_URL_KEY, norm);
}

export function clearStoredOAuthTargetUrl() {
  safeLocalStorage()?.removeItem(OAUTH_TARGET_URL_KEY);
}

export function buildHostedPwaLaunchUrl(
  haBaseUrl,
  hostedBaseUrl = OFFICIAL_PWA_BASE_URL,
) {
  const cleanHost = hostedBaseUrl.endsWith("/") ? hostedBaseUrl : `${hostedBaseUrl}/`;
  const cleanHa = normalizeOrigin(haBaseUrl);
  return cleanHa ? `${cleanHost}?ha=${encodeURIComponent(cleanHa)}` : cleanHost;
}

export function getOAuthClientId(origin) {
  return `${normalizeOrigin(origin)}/`;
}

export function getOAuthRedirectUri(origin, pathname) {
  const base = normalizeOrigin(origin);
  const effectivePath =
    pathname !== undefined
      ? pathname
      : origin !== undefined
        ? PWA_APP_PATH
        : typeof window !== "undefined"
          ? window.location.pathname
          : PWA_APP_PATH;

  if (effectivePath === PWA_APP_PATH || effectivePath.startsWith(`${PWA_APP_PATH}/`)) {
    return `${base}${PWA_APP_PATH}/`;
  }
  if (effectivePath === "/ha-task-manager" || effectivePath.startsWith("/ha-task-manager/")) {
    return `${base}/ha-task-manager/`;
  }
  return `${base}/`;
}

function isSecurePwaOrigin(origin) {
  if (/^https:\/\//i.test(origin)) return true;
  return /^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(origin);
}

export function resolvePwaInstallUrl(options = {}) {
  const current = normalizeOrigin(options.currentOrigin);
  const external = options.externalUrl ? normalizeOrigin(options.externalUrl) : "";

  if (current && isSecurePwaOrigin(current)) {
    return {
      url: `${current}${PWA_APP_PATH}/`,
      isHttps: true,
      usedExternalUrl: false,
    };
  }
  if (external && isSecurePwaOrigin(external)) {
    return {
      url: `${external}${PWA_APP_PATH}/`,
      isHttps: true,
      usedExternalUrl: true,
    };
  }
  return {
    url: current ? `${current}${PWA_APP_PATH}/` : `${PWA_APP_PATH}/`,
    isHttps: false,
    usedExternalUrl: false,
  };
}

export function loadStoredOAuthTokens(expectedOrigin) {
  const raw = safeLocalStorage()?.getItem(OAUTH_TOKEN_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (
      typeof parsed?.baseUrl !== "string" ||
      typeof parsed?.clientId !== "string" ||
      typeof parsed?.accessToken !== "string" ||
      typeof parsed?.refreshToken !== "string" ||
      typeof parsed?.expiresAtMs !== "number" ||
      !parsed.accessToken ||
      !parsed.refreshToken
    ) {
      return null;
    }
    const baseUrl = normalizeOrigin(parsed.baseUrl);
    if (expectedOrigin && baseUrl !== normalizeOrigin(expectedOrigin)) {
      return null;
    }
    return {
      baseUrl,
      clientId: parsed.clientId,
      accessToken: parsed.accessToken,
      refreshToken: parsed.refreshToken,
      expiresAtMs: parsed.expiresAtMs,
    };
  } catch {
    return null;
  }
}

export function saveStoredOAuthTokens(tokens) {
  safeLocalStorage()?.setItem(OAUTH_TOKEN_KEY, JSON.stringify(tokens));
}

export function clearStoredOAuthTokens() {
  safeLocalStorage()?.removeItem(OAUTH_TOKEN_KEY);
}

export function isTokenExpiringSoon(
  tokens,
  nowMs = Date.now(),
  bufferMs = DEFAULT_TOKEN_BUFFER_MS,
) {
  return nowMs + bufferMs >= tokens.expiresAtMs;
}

function generateRandomState() {
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

export function createAndStoreOAuthState(haBaseUrl) {
  const state = generateRandomState();
  const cleanHa = haBaseUrl ? normalizeOrigin(haBaseUrl) : undefined;
  const payload = JSON.stringify({
    state,
    createdAtMs: Date.now(),
    ...(cleanHa ? { haBaseUrl: cleanHa } : {}),
  });
  safeSessionStorage()?.setItem(OAUTH_STATE_KEY, payload);
  safeLocalStorage()?.setItem(OAUTH_STATE_KEY, payload);
  return state;
}

function readStoredState(storage) {
  const raw = storage?.getItem(OAUTH_STATE_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed?.state === "string" && typeof parsed?.createdAtMs === "number") {
      return {
        state: parsed.state,
        createdAtMs: parsed.createdAtMs,
        ...(typeof parsed.haBaseUrl === "string" ? { haBaseUrl: parsed.haBaseUrl } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function verifyAndConsumeOAuthStateWithContext(receivedState, nowMs = Date.now()) {
  const sess = readStoredState(safeSessionStorage());
  const local = readStoredState(safeLocalStorage());
  safeSessionStorage()?.removeItem(OAUTH_STATE_KEY);
  safeLocalStorage()?.removeItem(OAUTH_STATE_KEY);

  const stored = sess ?? local;
  if (!stored) return { valid: false, haBaseUrl: null };
  if (nowMs - stored.createdAtMs > STATE_TTL_MS) {
    return { valid: false, haBaseUrl: null };
  }
  const valid = Boolean(receivedState && receivedState === stored.state);
  return {
    valid,
    haBaseUrl: valid && stored.haBaseUrl ? normalizeOrigin(stored.haBaseUrl) : null,
  };
}

export function verifyAndConsumeOAuthState(receivedState, nowMs = Date.now()) {
  return verifyAndConsumeOAuthStateWithContext(receivedState, nowMs).valid;
}

export function buildOAuthAuthorizeUrl(haBaseUrl, state, clientOrigin, clientPathname) {
  const haBase = normalizeOrigin(haBaseUrl);
  const effOrigin = clientOrigin ? normalizeOrigin(clientOrigin) : haBase;
  const clientId = getOAuthClientId(effOrigin);
  const redirectUri = getOAuthRedirectUri(
    effOrigin,
    clientOrigin ? (clientPathname ?? "/") : PWA_APP_PATH,
  );
  return (
    `${haBase}/auth/authorize` +
    `?response_type=code` +
    `&client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&state=${encodeURIComponent(state)}`
  );
}

export function resolveTokenEndpoints(haBaseUrl, clientOrigin) {
  const haBase = normalizeOrigin(haBaseUrl);
  const appOrigin = clientOrigin ? normalizeOrigin(clientOrigin) : "";
  if (!appOrigin || haBase === appOrigin) {
    return [`${haBase}/auth/token`];
  }
  return [`${haBase}${PWA_OAUTH_TOKEN_PATH}`, `${haBase}/auth/token`];
}

async function postTokenWithFallback(endpoints, body, fetchImpl) {
  let lastResp = null;
  for (let i = 0; i < endpoints.length; i += 1) {
    const resp = await fetchImpl(endpoints[i], {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
    });
    lastResp = resp;
    if (resp.status !== 404 || i === endpoints.length - 1) {
      return resp;
    }
  }
  return lastResp;
}

export function extractOAuthCallbackParams(search) {
  const params = new URLSearchParams(search || "");
  return {
    code: params.get("code"),
    state: params.get("state"),
    error: params.get("error"),
  };
}

export async function exchangeOAuthCode(options) {
  const baseUrl = normalizeOrigin(options.origin);
  const clientOrigin = options.clientOrigin ? normalizeOrigin(options.clientOrigin) : baseUrl;
  const clientId = getOAuthClientId(clientOrigin);
  const fetchImpl = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code: options.code,
    client_id: clientId,
  });

  const endpoints = resolveTokenEndpoints(baseUrl, options.clientOrigin);
  const response = await postTokenWithFallback(endpoints, body, fetchImpl);

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(
      text
        ? `OAuth token exchange failed (HTTP ${response.status}): ${text.slice(0, 160)}`
        : `OAuth token exchange failed (HTTP ${response.status})`,
    );
  }

  const data = await response.json();
  if (!data?.access_token || !data?.refresh_token) {
    throw new Error("Home Assistant did not return valid OAuth tokens.");
  }
  const expiresInSec =
    typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 1800;
  const tokens = {
    baseUrl,
    clientId,
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAtMs: Date.now() + expiresInSec * 1000,
  };
  saveStoredOAuthTokens(tokens);
  return tokens;
}

export async function refreshOAuthTokens(options) {
  const key = options.tokens.refreshToken;
  const existing = inFlightRefreshes.get(key);
  if (existing) return existing;

  const fetchImpl = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  const run = (async () => {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: options.tokens.refreshToken,
      client_id: options.tokens.clientId,
    });

    const endpoints = resolveTokenEndpoints(
      options.tokens.baseUrl,
      options.clientOrigin ?? options.tokens.clientId,
    );
    const response = await postTokenWithFallback(endpoints, body, fetchImpl);

    if (response.status === 400 || response.status === 401) {
      clearStoredOAuthTokens();
      throw new HAOAuthExpiredError();
    }
    if (!response.ok) {
      throw new Error(`OAuth token refresh failed (HTTP ${response.status})`);
    }

    const data = await response.json();
    if (!data?.access_token) {
      clearStoredOAuthTokens();
      throw new HAOAuthExpiredError();
    }
    const expiresInSec =
      typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 1800;
    const next = {
      ...options.tokens,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || options.tokens.refreshToken,
      expiresAtMs: Date.now() + expiresInSec * 1000,
    };
    saveStoredOAuthTokens(next);
    return next;
  })().finally(() => {
    inFlightRefreshes.delete(key);
  });

  inFlightRefreshes.set(key, run);
  return run;
}

export async function getValidOAuthAccessToken(options) {
  const stored = loadStoredOAuthTokens(options.origin);
  if (!stored) {
    throw new HAOAuthExpiredError();
  }
  if (!options.forceRefresh && !isTokenExpiringSoon(stored)) {
    return stored.accessToken;
  }
  const refreshed = await refreshOAuthTokens({
    tokens: stored,
    clientOrigin: options.clientOrigin,
    fetchFn: options.fetchFn,
  });
  return refreshed.accessToken;
}

export async function revokeOAuthTokens(options) {
  const fetchImpl = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
  try {
    if (options.tokens?.refreshToken) {
      const body = new URLSearchParams({
        action: "revoke",
        token: options.tokens.refreshToken,
      });
      const endpoints = resolveTokenEndpoints(
        options.tokens.baseUrl,
        options.clientOrigin ?? options.tokens.clientId,
      );
      await postTokenWithFallback(endpoints, body, fetchImpl).catch(() => undefined);
    }
  } finally {
    clearStoredOAuthTokens();
  }
}

export function httpUrlToWsUrl(baseUrl) {
  const clean = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (clean.startsWith("https://")) {
    return `wss://${clean.slice("https://".length)}/api/websocket`;
  }
  if (clean.startsWith("http://")) {
    return `ws://${clean.slice("http://".length)}/api/websocket`;
  }
  return `wss://${clean}/api/websocket`;
}

export class HAWebSocketClient {
  constructor(options) {
    this.baseUrl = options.baseUrl;
    this.accessToken = options.accessToken || "";
    this.getAccessToken = options.getAccessToken;
    this.createWebSocket = options.createWebSocket ?? ((url) => new WebSocket(url));
    this.timeoutMs = options.timeoutMs ?? 12_000;
    this.ws = null;
    this.connectPromise = null;
    this.nextId = 1;
    this.pending = new Map();
    this.eventListeners = new Map();
  }

  _cleanupSocket(err) {
    const failure = err ?? new HAWebSocketError("ws_closed", "WebSocket disconnected");
    for (const [, req] of this.pending) {
      clearTimeout(req.timer);
      req.reject(failure);
    }
    this.pending.clear();
    this.eventListeners.clear();
    this.ws = null;
    this.connectPromise = null;
  }

  async ensureConnected() {
    if (this.ws && this.ws.readyState === 1) {
      return;
    }
    try {
      await this._connectOnce(false);
    } catch (err) {
      if (
        err instanceof HAWebSocketError &&
        err.code === "auth_invalid" &&
        this.getAccessToken
      ) {
        await this._connectOnce(true);
        return;
      }
      throw err;
    }
  }

  async _connectOnce(forceRefreshToken) {
    if (this.ws && this.ws.readyState === 1) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = new Promise((resolve, reject) => {
      const wsUrl = httpUrlToWsUrl(this.baseUrl);
      let settled = false;
      let socket;

      try {
        socket = this.createWebSocket(wsUrl);
      } catch (err) {
        this.connectPromise = null;
        reject(
          new HAWebSocketError(
            "ws_init_failed",
            err instanceof Error ? err.message : "Failed to initialize WebSocket",
          ),
        );
        return;
      }

      const authTimer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            socket.close();
          } catch {
            // ignore
          }
          const failure = new HAWebSocketError(
            "ws_timeout",
            "WebSocket connection timed out",
          );
          this._cleanupSocket(failure);
          reject(failure);
        }
      }, this.timeoutMs);

      socket.onmessage = (event) => {
        let msg;
        try {
          msg = JSON.parse(String(event.data));
        } catch {
          return;
        }

        if (msg.type === "auth_required") {
          void (async () => {
            try {
              const token = this.getAccessToken
                ? await this.getAccessToken(forceRefreshToken)
                : this.accessToken;
              if (token) {
                this.accessToken = token;
              }
              socket.send(
                JSON.stringify({
                  type: "auth",
                  access_token: token,
                }),
              );
            } catch (err) {
              clearTimeout(authTimer);
              settled = true;
              const failure =
                err instanceof HAOAuthExpiredError
                  ? err
                  : new HAWebSocketError(
                      "auth_invalid",
                      err instanceof Error ? err.message : "Authentication failed",
                    );
              this._cleanupSocket(failure);
              try {
                socket.close();
              } catch {
                // ignore
              }
              reject(failure);
            }
          })();
          return;
        }

        if (msg.type === "auth_ok") {
          clearTimeout(authTimer);
          this.ws = socket;
          settled = true;
          resolve();
          return;
        }

        if (msg.type === "auth_invalid") {
          clearTimeout(authTimer);
          settled = true;
          const err = new HAWebSocketError(
            "auth_invalid",
            msg.message ?? "WebSocket authentication failed",
          );
          try {
            socket.close();
          } catch {
            // ignore
          }
          this._cleanupSocket(err);
          reject(err);
          return;
        }

        if (msg.type === "event" && typeof msg.id === "number") {
          const listener = this.eventListeners.get(msg.id);
          if (listener) {
            try {
              listener(msg.event);
            } catch {
              // ignore listener errors
            }
          }
          return;
        }

        if (typeof msg.id === "number") {
          const req = this.pending.get(msg.id);
          if (!req) return;
          this.pending.delete(msg.id);
          clearTimeout(req.timer);
          if (msg.success) {
            req.resolve(msg.result);
          } else {
            req.reject(
              new HAWebSocketError(
                msg.error?.code ?? "ws_command_failed",
                msg.error?.message ?? "WebSocket command failed",
              ),
            );
          }
        }
      };

      socket.onerror = () => {
        if (!settled) {
          clearTimeout(authTimer);
          settled = true;
          const err = new HAWebSocketError("ws_error", "WebSocket connection failed");
          this._cleanupSocket(err);
          reject(err);
        }
      };

      socket.onclose = () => {
        clearTimeout(authTimer);
        const err = new HAWebSocketError("ws_closed", "WebSocket connection closed");
        if (!settled) {
          settled = true;
          this._cleanupSocket(err);
          reject(err);
        } else {
          this._cleanupSocket(err);
        }
      };
    });

    return this.connectPromise;
  }

  async sendCommand(payload) {
    await this.ensureConnected();
    const socket = this.ws;
    if (!socket || socket.readyState !== 1) {
      throw new HAWebSocketError("ws_not_ready", "WebSocket is not ready");
    }

    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new HAWebSocketError("ws_timeout", "WebSocket request timed out"));
      }, this.timeoutMs);

      this.pending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, ...payload }));
    });
  }

  async subscribeEvents(eventType, cb) {
    await this.ensureConnected();
    const socket = this.ws;
    if (!socket || socket.readyState !== 1) {
      throw new HAWebSocketError("ws_not_ready", "WebSocket is not ready");
    }

    const id = this.nextId++;
    this.eventListeners.set(id, cb);

    try {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new HAWebSocketError("ws_timeout", "WebSocket subscribe timed out"));
        }, this.timeoutMs);

        this.pending.set(id, { resolve, reject, timer });
        socket.send(
          JSON.stringify({
            id,
            type: "subscribe_events",
            event_type: eventType,
          }),
        );
      });
    } catch (err) {
      this.eventListeners.delete(id);
      throw err;
    }

    return () => {
      this.eventListeners.delete(id);
      if (this.ws && this.ws.readyState === 1) {
        this.sendCommand({
          type: "unsubscribe_events",
          subscription: id,
        }).catch(() => undefined);
      }
    };
  }

  close() {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
    }
    this._cleanupSocket();
  }
}

const AUTH_I18N = {
  en: {
    subtitle: "Sign in with Home Assistant",
    desc: "Use your regular Home Assistant account (including 2FA / passkeys). No manual access tokens or CORS setup required.",
    haUrlLabel: "Home Assistant URL (HTTPS)",
    haUrlPlaceholder: "https://ha.example.com",
    haUrlHint: "Your Home Assistant address (e.g. Nabu Casa, Cloudflare Tunnel, or reverse proxy).",
    signInBtn: "Sign in with Home Assistant",
    signingIn: "Completing sign-in…",
    invalidUrl: "Please enter a valid https:// URL for your Home Assistant instance.",
    sessionExpired: "Your Home Assistant session expired. Please sign in again.",
    stateMismatch: "Sign-in security verification failed. Please try again.",
    oauthDenied: "Home Assistant sign-in was cancelled or denied ({error}).",
    exchangeFailed: "Failed to sign in with Home Assistant.",
    installBtn: "Install app",
    installIosHint: "On iPhone / iPad, tap Share in Safari and choose “Add to Home Screen”.",
    installGenericHint: "Use the install icon in your browser’s address bar (Edge / Chrome) to install Task Manager as an app.",
    coexistHint: "Home Assistant already installed as a PWA? If the address-bar icon is hidden, use the browser menu (Edge: ⋯ → Apps → “Install this site as an app”; Chrome: ⋮ → “Cast, save, and share” → “Install page as app”).",
  },
  de: {
    subtitle: "Mit Home Assistant anmelden",
    desc: "Nutze dein reguläres Home-Assistant-Konto (inkl. 2FA/Passkey). Es sind keine manuellen Tokens oder CORS-Einstellungen nötig.",
    haUrlLabel: "Home-Assistant-URL (HTTPS)",
    haUrlPlaceholder: "https://ha.beispiel.de",
    haUrlHint: "Deine Home-Assistant-Adresse (z. B. Nabu Casa, Cloudflare Tunnel oder Reverse Proxy).",
    signInBtn: "Mit Home Assistant anmelden",
    signingIn: "Anmeldung wird abgeschlossen…",
    invalidUrl: "Bitte eine gültige https://-URL zu deiner Home-Assistant-Instanz eingeben.",
    sessionExpired: "Deine Home-Assistant-Sitzung ist abgelaufen. Bitte melde dich erneut an.",
    stateMismatch: "Sicherheitsprüfung bei der Anmeldung fehlgeschlagen. Bitte erneut versuchen.",
    oauthDenied: "Anmeldung in Home Assistant abgebrochen oder verweigert ({error}).",
    exchangeFailed: "Anmeldung bei Home Assistant fehlgeschlagen.",
    installBtn: "App installieren",
    installIosHint: "Auf iPhone / iPad in Safari auf „Teilen“ tippen und „Zum Home-Bildschirm“ wählen.",
    installGenericHint: "Nutze das Installieren-Icon in der Adressleiste deines Browsers (Edge / Chrome), um Task Manager als App zu installieren.",
    coexistHint: "Home Assistant bereits als PWA installiert? Falls das Adressleisten-Icon fehlt, nutze das Browser-Menü (Edge: ⋯ → Apps → „Diese Website als App installieren“; Chrome: ⋮ → „Speichern und teilen“ → „Seite als App installieren“).",
  },
  fr: {
    subtitle: "Se connecter avec Home Assistant",
    desc: "Utilisez votre compte Home Assistant habituel (y compris 2FA / clés d’accès). Aucun jeton manuel ni configuration CORS requis.",
    haUrlLabel: "URL Home Assistant (HTTPS)",
    haUrlPlaceholder: "https://ha.exemple.fr",
    haUrlHint: "Votre adresse Home Assistant (ex. Nabu Casa, Cloudflare Tunnel ou reverse proxy).",
    signInBtn: "Se connecter avec Home Assistant",
    signingIn: "Connexion en cours…",
    invalidUrl: "Veuillez saisir une URL https:// valide pour votre instance Home Assistant.",
    sessionExpired: "Votre session Home Assistant a expiré. Veuillez vous reconnecter.",
    stateMismatch: "La vérification de sécurité a échoué. Veuillez réessayer.",
    oauthDenied: "Connexion à Home Assistant annulée ou refusée ({error}).",
    exchangeFailed: "Échec de la connexion à Home Assistant.",
    installBtn: "Installer l’application",
    installIosHint: "Sur iPhone / iPad, appuyez sur Partager dans Safari puis sur « Sur l’écran d’accueil ».",
    installGenericHint: "Utilisez l’icône d’installation dans la barre d’adresse de votre navigateur (Edge / Chrome).",
    coexistHint: "Home Assistant déjà installé en PWA ? Utilisez le menu du navigateur (Edge : ⋯ → Applications → Installer ; Chrome : ⋮ → Installer la page en tant qu’application).",
  },
  es: {
    subtitle: "Iniciar sesión con Home Assistant",
    desc: "Usa tu cuenta habitual de Home Assistant (incluido 2FA / llaves de acceso). No requiere tokens manuales ni configuración CORS.",
    haUrlLabel: "URL de Home Assistant (HTTPS)",
    haUrlPlaceholder: "https://ha.ejemplo.es",
    haUrlHint: "Tu dirección de Home Assistant (p. ej., Nabu Casa, Cloudflare Tunnel o proxy inverso).",
    signInBtn: "Iniciar sesión con Home Assistant",
    signingIn: "Completando inicio de sesión…",
    invalidUrl: "Introduce una URL https:// válida para tu instancia de Home Assistant.",
    sessionExpired: "Tu sesión de Home Assistant ha caducado. Inicia sesión de nuevo.",
    stateMismatch: "La verificación de seguridad falló. Inténtalo de nuevo.",
    oauthDenied: "Inicio de sesión cancelado o denegado en Home Assistant ({error}).",
    exchangeFailed: "No se pudo iniciar sesión en Home Assistant.",
    installBtn: "Instalar aplicación",
    installIosHint: "En iPhone / iPad, toca Compartir en Safari y selecciona «Añadir a pantalla de inicio».",
    installGenericHint: "Usa el icono de instalación en la barra de direcciones de tu navegador (Edge / Chrome).",
    coexistHint: "¿Home Assistant ya instalado como PWA? Usa el menú del navegador (Edge: ⋯ → Aplicaciones → Instalar; Chrome: ⋮ → Instalar página como aplicación).",
  },
  it: {
    subtitle: "Accedi con Home Assistant",
    desc: "Usa il tuo normale account Home Assistant (inclusi 2FA / passkey). Non servono token manuali né configurazioni CORS.",
    haUrlLabel: "URL Home Assistant (HTTPS)",
    haUrlPlaceholder: "https://ha.esempio.it",
    haUrlHint: "Il tuo indirizzo Home Assistant (es. Nabu Casa, Cloudflare Tunnel o reverse proxy).",
    signInBtn: "Accedi con Home Assistant",
    signingIn: "Accesso in corso…",
    invalidUrl: "Inserisci un URL https:// valido per la tua istanza Home Assistant.",
    sessionExpired: "La sessione di Home Assistant è scaduta. Accedi di nuovo.",
    stateMismatch: "Verifica di sicurezza non riuscita. Riprova.",
    oauthDenied: "Accesso a Home Assistant annullato o negato ({error}).",
    exchangeFailed: "Accesso a Home Assistant non riuscito.",
    installBtn: "Installa app",
    installIosHint: "Su iPhone / iPad, tocca Condividi in Safari e scegli «Aggiungi a schermata Home».",
    installGenericHint: "Usa l’icona di installazione nella barra degli indirizzi del browser (Edge / Chrome).",
    coexistHint: "Home Assistant già installato come PWA? Usa il menu del browser (Edge: ⋯ → App → Installa; Chrome: ⋮ → Installa pagina come app).",
  },
  nl: {
    subtitle: "Aanmelden met Home Assistant",
    desc: "Gebruik je reguliere Home Assistant-account (incl. 2FA / passkeys). Geen handmatige tokens of CORS-instellingen nodig.",
    haUrlLabel: "Home Assistant-URL (HTTPS)",
    haUrlPlaceholder: "https://ha.voorbeeld.nl",
    haUrlHint: "Je Home Assistant-adres (bijv. Nabu Casa, Cloudflare Tunnel of reverse proxy).",
    signInBtn: "Aanmelden met Home Assistant",
    signingIn: "Aanmelden voltooien…",
    invalidUrl: "Voer een geldige https://-URL voor je Home Assistant-instantie in.",
    sessionExpired: "Je Home Assistant-sessie is verlopen. Meld je opnieuw aan.",
    stateMismatch: "Beveiligingscontrole mislukt. Probeer het opnieuw.",
    oauthDenied: "Aanmelden bij Home Assistant geannuleerd of geweigerd ({error}).",
    exchangeFailed: "Aanmelden bij Home Assistant mislukt.",
    installBtn: "App installeren",
    installIosHint: "Tik op iPhone / iPad in Safari op Deel en kies ‘Zet op beginscherm’.",
    installGenericHint: "Gebruik het installatie-icoon in de adresbalk van je browser (Edge / Chrome).",
    coexistHint: "Home Assistant al geïnstalleerd als PWA? Gebruik het browsermenu (Edge: ⋯ → Apps → Installeren; Chrome: ⋮ → Pagina installeren als app).",
  },
  pl: {
    subtitle: "Zaloguj się przez Home Assistant",
    desc: "Użyj swojego zwykłego konta Home Assistant (w tym 2FA / kluczy dostępu). Bez ręcznych tokenów ani konfiguracji CORS.",
    haUrlLabel: "URL Home Assistant (HTTPS)",
    haUrlPlaceholder: "https://ha.przyklad.pl",
    haUrlHint: "Adres Twojej instancji Home Assistant (np. Nabu Casa, Cloudflare Tunnel lub reverse proxy).",
    signInBtn: "Zaloguj się przez Home Assistant",
    signingIn: "Kończenie logowania…",
    invalidUrl: "Podaj prawidłowy adres https:// swojej instancji Home Assistant.",
    sessionExpired: "Twoja sesja Home Assistant wygasła. Zaloguj się ponownie.",
    stateMismatch: "Weryfikacja bezpieczeństwa nie powiodła się. Spróbuj ponownie.",
    oauthDenied: "Logowanie w Home Assistant zostało anulowane lub odrzucone ({error}).",
    exchangeFailed: "Nie udało się zalogować do Home Assistant.",
    installBtn: "Zainstaluj aplikację",
    installIosHint: "Na iPhone / iPad dotknij Udostępnij w Safari i wybierz „Dodaj do ekranu głównego”.",
    installGenericHint: "Użyj ikony instalacji w pasku adresu przeglądarki (Edge / Chrome).",
    coexistHint: "Home Assistant jest już zainstalowany jako PWA? Użyj menu przeglądarki (Edge: ⋯ → Aplikacje → Zainstaluj; Chrome: ⋮ → Zainstaluj stronę jako aplikację).",
  },
};

const LANG_OPTIONS = [
  ["en", "EN"],
  ["de", "DE"],
  ["fr", "FR"],
  ["es", "ES"],
  ["it", "IT"],
  ["nl", "NL"],
  ["pl", "PL"],
];

function detectUiLang() {
  const saved = safeLocalStorage()?.getItem(PWA_LANG_KEY);
  if (saved && AUTH_I18N[saved]) return saved;
  const raw = (typeof navigator !== "undefined" ? navigator.language : "en").toLowerCase();
  for (const [code] of LANG_OPTIONS) {
    if (raw.startsWith(code)) return code;
  }
  return "en";
}

function detectStandalone() {
  if (typeof window === "undefined") return false;
  const mediaStandalone =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(display-mode: standalone)").matches;
  return Boolean(mediaStandalone || window.navigator?.standalone === true);
}

function detectIos() {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  return (
    /iPad|iPhone|iPod/i.test(ua) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1)
  );
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function registerServiceWorker() {
  if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
  let isTopLevel = false;
  try {
    isTopLevel = window.top === window.self;
  } catch {
    isTopLevel = false;
  }
  if (!isTopLevel) return;

  const inHaPwa = isSameOriginHAPwa();
  const swUrl = inHaPwa ? `${PWA_APP_PATH}/sw.js` : "./sw.js";
  const swScope = inHaPwa ? `${PWA_APP_PATH}/` : "./";
  const ownSwAbsoluteUrl = new URL(swUrl, window.location.href).href;

  let hadOwnController = Boolean(
    navigator.serviceWorker.controller?.scriptURL === ownSwAbsoluteUrl,
  );
  let refreshing = false;

  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (!hadOwnController) {
      hadOwnController = true;
      return;
    }
    if (new URLSearchParams(window.location.search).has("code")) {
      return;
    }
    if (refreshing) return;
    refreshing = true;
    window.location.reload();
  });

  const doRegister = () => {
    navigator.serviceWorker.register(swUrl, { scope: swScope }).catch(() => undefined);
  };
  if (document.readyState === "complete") {
    doRegister();
  } else {
    window.addEventListener("load", doRegister, { once: true });
  }
}

function bootstrapPwa() {
  const root = document.getElementById("app-root");
  if (!root) return;

  registerServiceWorker();

  const sameOriginPwa = isSameOriginHAPwa();
  const hostedPwa = !sameOriginPwa && isHostedPwaOrigin();
  const isStandaloneInit = detectStandalone();
  const isIos = detectIos();

  let uiLang = detectUiLang();
  let isStandalone = isStandaloneInit;
  let deferredPrompt = null;
  let oauthStatus = "unauthenticated";
  let oauthError = "";
  let haBaseUrl = sameOriginPwa ? normalizeOrigin(window.location.origin) : "";
  let wsClient = null;
  let unsubStates = null;
  let refreshTimer = null;
  let activePanel = null;
  let lastMutationAt = 0;

  const tr = (key, params) => {
    const dict = AUTH_I18N[uiLang] || AUTH_I18N.en;
    let text = dict[key] ?? AUTH_I18N.en[key] ?? key;
    if (params) {
      for (const [k, v] of Object.entries(params)) {
        text = text.replace(`{${k}}`, v);
      }
    }
    return text;
  };

  if (hostedPwa) {
    const callbackCheck = extractOAuthCallbackParams(window.location.search);
    const haParam = !callbackCheck.code && !callbackCheck.error
      ? extractHaUrlParam(window.location.search)
      : null;
    if (haParam) {
      saveStoredOAuthTargetUrl(haParam);
      haBaseUrl = haParam;
      try {
        const clean = new URL(window.location.href);
        clean.searchParams.delete("ha");
        const nextUrl = clean.pathname + (clean.search || "") + (clean.hash || "");
        window.history.replaceState({}, "", nextUrl);
      } catch {
        // ignore URL cleanup errors
      }
    } else {
      haBaseUrl = loadStoredOAuthTokens()?.baseUrl || loadStoredOAuthTargetUrl() || "";
    }
  }

  const promptInstall = async () => {
    if (!deferredPrompt) return false;
    await deferredPrompt.prompt();
    const choice = await deferredPrompt.userChoice;
    deferredPrompt = null;
    if (choice.outcome === "accepted") {
      isStandalone = true;
      updateInstallState();
      return true;
    }
    updateInstallState();
    return false;
  };

  const buildPwaContext = () => ({
    mode: sameOriginPwa ? "same_origin" : "hosted",
    haBaseUrl,
    isStandalone,
    isIos,
    canPromptInstall: Boolean(deferredPrompt) && !isStandalone,
    promptInstall,
    logoutOAuth: handleLogout,
    syncNow: async () => {
      if (activePanel && typeof activePanel._fetchData === "function") {
        await activePanel._fetchData();
      }
    },
  });

  const updateInstallState = () => {
    if (activePanel) {
      activePanel.pwaContext = buildPwaContext();
    } else {
      renderSignIn();
    }
  };

  window.addEventListener("beforeinstallprompt", (ev) => {
    ev.preventDefault();
    deferredPrompt = ev;
    updateInstallState();
  });

  window.addEventListener("appinstalled", () => {
    deferredPrompt = null;
    isStandalone = true;
    updateInstallState();
  });

  const standaloneMq =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(display-mode: standalone)")
      : null;
  standaloneMq?.addEventListener?.("change", () => {
    isStandalone = detectStandalone();
    updateInstallState();
  });

  const cleanupConnection = () => {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    if (unsubStates) {
      try {
        unsubStates();
      } catch {
        // ignore
      }
      unsubStates = null;
    }
    if (wsClient) {
      wsClient.close();
      wsClient = null;
    }
    activePanel = null;
  };

  const handleAuthExpired = () => {
    if (oauthStatus === "unauthenticated") return;
    clearStoredOAuthTokens();
    cleanupConnection();
    oauthStatus = "unauthenticated";
    oauthError = tr("sessionExpired");
    renderSignIn();
  };

  const handleLogout = async () => {
    const tokens = haBaseUrl
      ? loadStoredOAuthTokens(haBaseUrl)
      : loadStoredOAuthTokens();
    await revokeOAuthTokens({
      tokens,
      clientOrigin: window.location.origin,
    });
    cleanupConnection();
    oauthStatus = "unauthenticated";
    oauthError = "";
    renderSignIn();
  };

  const startLogin = (targetOverride) => {
    const target = sameOriginPwa
      ? normalizeOrigin(window.location.origin)
      : normalizeOrigin(targetOverride ?? haBaseUrl);
    if (!isValidHaOAuthUrl(target)) {
      oauthError = tr("invalidUrl");
      renderSignIn();
      return;
    }
    saveStoredOAuthTargetUrl(target);
    haBaseUrl = target;
    oauthError = "";
    const state = createAndStoreOAuthState(target);
    window.location.assign(
      buildOAuthAuthorizeUrl(target, state, window.location.origin, window.location.pathname),
    );
  };

  const renderSignIn = () => {
    const isAuthenticating = oauthStatus === "authenticating";
    const canPromptInstall = Boolean(deferredPrompt) && !isStandalone;
    root.innerHTML = `
      <div class="tm-auth-shell">
        <div class="tm-auth-card">
          <div class="tm-auth-head">
            <div class="tm-auth-brand">
              <img src="./favicon.svg" alt="Task Manager" />
              <div>
                <h1>Task Manager</h1>
                <p>${escapeHtml(tr("subtitle"))}</p>
              </div>
            </div>
            <select id="tm-auth-lang" class="tm-lang-select" aria-label="Language">
              ${LANG_OPTIONS.map(
                ([code, label]) =>
                  `<option value="${code}" ${uiLang === code ? "selected" : ""}>${label}</option>`,
              ).join("")}
            </select>
          </div>

          <p class="tm-auth-desc">${escapeHtml(tr("desc"))}</p>

          <form id="tm-auth-form" class="tm-auth-form">
            ${
              hostedPwa
                ? `
              <div>
                <label class="tm-auth-label" for="tm-ha-url">${escapeHtml(tr("haUrlLabel"))}</label>
                <input
                  id="tm-ha-url"
                  class="tm-auth-input"
                  type="url"
                  required
                  value="${escapeHtml(haBaseUrl)}"
                  placeholder="${escapeHtml(tr("haUrlPlaceholder"))}"
                  autocomplete="url"
                />
                <p class="tm-auth-hint">${escapeHtml(tr("haUrlHint"))}</p>
              </div>
            `
                : ""
            }

            ${
              oauthError
                ? `<div class="tm-auth-error" role="alert"><span>⚠️</span><span>${escapeHtml(oauthError)}</span></div>`
                : ""
            }

            <button type="submit" class="tm-auth-btn" ${isAuthenticating ? "disabled" : ""}>
              <span>${escapeHtml(isAuthenticating ? tr("signingIn") : tr("signInBtn"))}</span>
            </button>
          </form>

          ${
            !isStandalone
              ? `
            <div class="tm-auth-install">
              ${
                canPromptInstall
                  ? `<button type="button" id="tm-auth-install-btn" class="tm-install-btn">⬇️ ${escapeHtml(tr("installBtn"))}</button>`
                  : `<div>${escapeHtml(isIos ? tr("installIosHint") : tr("installGenericHint"))}</div>`
              }
              ${
                sameOriginPwa && !isIos
                  ? `<div class="tm-auth-coexist">${escapeHtml(tr("coexistHint"))}</div>`
                  : ""
              }
            </div>
          `
              : ""
          }
        </div>
      </div>
    `;

    const langSelect = document.getElementById("tm-auth-lang");
    langSelect?.addEventListener("change", () => {
      const urlInput = document.getElementById("tm-ha-url");
      if (urlInput) haBaseUrl = urlInput.value;
      uiLang = langSelect.value;
      safeLocalStorage()?.setItem(PWA_LANG_KEY, uiLang);
      renderSignIn();
    });

    const form = document.getElementById("tm-auth-form");
    form?.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const urlInput = document.getElementById("tm-ha-url");
      startLogin(urlInput ? urlInput.value : haBaseUrl);
    });

    const installBtn = document.getElementById("tm-auth-install-btn");
    installBtn?.addEventListener("click", () => {
      void promptInstall();
    });
  };

  const mountPanel = async () => {
    cleanupConnection();
    oauthStatus = "authenticated";
    oauthError = "";

    const origin = normalizeOrigin(haBaseUrl);
    const client = new HAWebSocketClient({
      baseUrl: origin,
      accessToken: "",
      getAccessToken: (forceRefresh) =>
        getValidOAuthAccessToken({
          origin,
          forceRefresh,
          clientOrigin: window.location.origin,
        }),
    });
    wsClient = client;

    let user = null;
    let config = null;
    const statesMap = {};

    try {
      const [userRes, configRes, statesRes] = await Promise.all([
        client.sendCommand({ type: "auth/current_user" }).catch(() => null),
        client.sendCommand({ type: "get_config" }).catch(() => null),
        client.sendCommand({ type: "get_states" }).catch(() => []),
      ]);
      user = userRes;
      config = configRes;
      if (Array.isArray(statesRes)) {
        for (const st of statesRes) {
          if (st && st.entity_id) {
            statesMap[st.entity_id] = st;
          }
        }
      }
    } catch (err) {
      if (err instanceof HAOAuthExpiredError || err?.code === "auth_invalid") {
        handleAuthExpired();
        return;
      }
      oauthStatus = "unauthenticated";
      oauthError = err instanceof Error ? err.message : tr("exchangeFailed");
      cleanupConnection();
      renderSignIn();
      return;
    }

    const panel = document.createElement("task-manager-panel");
    panel.setAttribute("standalone-pwa", "");
    panel.style.display = "block";
    panel.style.width = "100%";
    panel.style.height = "100%";

    const detectedLang =
      (config && config.language) ||
      (typeof navigator !== "undefined" ? navigator.language : "en") ||
      "en";

    const hassAdapter = {
      user,
      config,
      states: statesMap,
      language: detectedLang,
      locale: { language: detectedLang },
      dockedSidebar: "docked",
      async callWS(msg) {
        const msgType = String(msg?.type || "");
        const isMutation =
          msgType.startsWith("task_manager/") && !READ_ONLY_TM_COMMANDS.has(msgType);
        if (isMutation) {
          lastMutationAt = Date.now();
        }
        try {
          return await client.sendCommand(msg);
        } catch (err) {
          if (err instanceof HAOAuthExpiredError || err?.code === "auth_invalid") {
            handleAuthExpired();
            throw err instanceof HAOAuthExpiredError
              ? err
              : new HAOAuthExpiredError(err.message);
          }
          throw err;
        }
      },
    };

    root.innerHTML = "";
    panel.pwaContext = buildPwaContext();
    root.appendChild(panel);
    activePanel = panel;
    panel.hass = hassAdapter;

    try {
      unsubStates = await client.subscribeEvents("state_changed", (event) => {
        const data = event?.data;
        const entityId = data?.entity_id;
        if (!entityId) return;
        if (data.new_state) {
          statesMap[entityId] = data.new_state;
        } else {
          delete statesMap[entityId];
        }

        const providerIds = new Set(
          (panel._data?.providers || []).map((p) => p.entity_id).filter(Boolean),
        );
        const isRelevant =
          entityId.includes("task_manager") || providerIds.has(entityId);
        if (!isRelevant) return;
        if (Date.now() - lastMutationAt <= 1200) return;
        if (panel._modalState) return;

        if (refreshTimer) clearTimeout(refreshTimer);
        refreshTimer = setTimeout(() => {
          refreshTimer = null;
          if (activePanel === panel && !panel._modalState && typeof panel._fetchData === "function") {
            void panel._fetchData();
          }
        }, 500);
      });
    } catch {
      // Live state updates are optional; initial load and manual actions still work
    }
  };

  document.addEventListener("visibilitychange", () => {
    if (
      document.visibilityState === "visible" &&
      oauthStatus === "authenticated" &&
      activePanel &&
      !activePanel._modalState &&
      typeof activePanel._fetchData === "function"
    ) {
      void activePanel._fetchData();
    }
  });

  // Boot sequence: handle OAuth callback first, otherwise restore tokens or show sign-in
  const callbackParams = extractOAuthCallbackParams(window.location.search);
  if (callbackParams.code || callbackParams.error) {
    try {
      const clean = new URL(window.location.href);
      clean.searchParams.delete("code");
      clean.searchParams.delete("state");
      clean.searchParams.delete("error");
      clean.searchParams.delete("auth_callback");
      const nextUrl =
        (clean.searchParams.toString() ? `${clean.pathname}?${clean.searchParams.toString()}` : getOAuthRedirectUri(window.location.origin, window.location.pathname)) +
        (clean.hash || "");
      window.history.replaceState({}, "", nextUrl);
    } catch {
      window.history.replaceState(
        {},
        "",
        getOAuthRedirectUri(window.location.origin, window.location.pathname),
      );
    }

    if (callbackParams.error) {
      verifyAndConsumeOAuthStateWithContext(callbackParams.state);
      oauthStatus = "unauthenticated";
      oauthError = tr("oauthDenied", { error: callbackParams.error });
      renderSignIn();
      return;
    }

    const verified = verifyAndConsumeOAuthStateWithContext(callbackParams.state);
    if (!verified.valid) {
      oauthStatus = "unauthenticated";
      oauthError = tr("stateMismatch");
      renderSignIn();
      return;
    }

    const targetOrigin = sameOriginPwa
      ? normalizeOrigin(window.location.origin)
      : normalizeOrigin(verified.haBaseUrl || haBaseUrl || loadStoredOAuthTargetUrl());
    if (!isValidHaOAuthUrl(targetOrigin)) {
      oauthStatus = "unauthenticated";
      oauthError = tr("invalidUrl");
      renderSignIn();
      return;
    }

    oauthStatus = "authenticating";
    oauthError = "";
    renderSignIn();

    exchangeOAuthCode({
      origin: targetOrigin,
      code: callbackParams.code,
      clientOrigin: window.location.origin,
    })
      .then(() => {
        saveStoredOAuthTargetUrl(targetOrigin);
        haBaseUrl = targetOrigin;
        return mountPanel();
      })
      .catch((err) => {
        oauthStatus = "unauthenticated";
        oauthError = err instanceof Error ? err.message : tr("exchangeFailed");
        renderSignIn();
      });
    return;
  }

  if (haBaseUrl && loadStoredOAuthTokens(haBaseUrl)) {
    void mountPanel();
  } else {
    renderSignIn();
  }
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootstrapPwa, { once: true });
  } else {
    bootstrapPwa();
  }
}
