#!/usr/bin/env node
const fs = require("fs");
const os = require("os");
const path = require("path");
const dns = require("dns").promises;
const net = require("net");
const { chromium } = require("playwright-core");

const APP_URL = "https://app.weavy.ai";
const API_BASE = "https://api.weavy.ai/api";
const PROFILE_DIR = process.env.WEAVE_PROFILE || path.join(os.homedir(), ".config/opencode/mcp/weave-web/profile");
const TOKEN_PATH = path.join(os.homedir(), ".config/opencode/mcp/weave-web/session.json");
const ACCOUNTS_PATH = path.join(os.homedir(), ".config/opencode/mcp/weave-web/accounts.json");
const SAVE_DIR = path.join(os.homedir(), "Downloads/mcp-images");
const MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const HEADLESS = process.env.WEAVE_HEADLESS !== "0";

let context = null;
let mainPage = null;
let loginPopup = null;

function findChrome() {
  if (process.env.WEAVE_CHROME) return process.env.WEAVE_CHROME;
  const candidates = [
    path.join(os.homedir(), ".cache/ms-playwright/chromium-1260/chrome-linux64/chrome"),
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("Chromium executable not found; set WEAVE_CHROME");
}

async function getContext() {
  if (context) return context;
  fs.mkdirSync(PROFILE_DIR, { recursive: true, mode: 0o700 });
  context = await chromium.launchPersistentContext(PROFILE_DIR, {
    executablePath: findChrome(),
    headless: HEADLESS,
    viewport: { width: 1440, height: 900 },
    args: ["--no-sandbox", "--disable-blink-features=AutomationControlled"],
  });
  mainPage = context.pages()[0] || (await context.newPage());
  context.on("page", (p) => {
    if (p !== mainPage && !loginPopup) loginPopup = p;
  });
  return context;
}

async function getPage() {
  await getContext();
  if (!mainPage || mainPage.isClosed()) {
    mainPage = context.pages()[0] || (await context.newPage());
  }
  return mainPage;
}

function atomicWriteJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
}

async function refreshFirebaseToken(refreshToken) {
  const res = await fetch(
    "https://securetoken.googleapis.com/v1/token?key=AIzaSyC-qLy3TFyXMogJPfMkZJ9H_q46hEu1sxI",
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken }),
    }
  );
  if (!res.ok) throw new Error(`Firebase refresh failed: HTTP ${res.status}`);
  const data = await res.json();
  if (!data.id_token) throw new Error("Firebase refresh returned no id_token");
  return {
    accessToken: data.id_token,
    refreshToken: data.refresh_token || refreshToken,
    expirationTime: Date.now() + Number(data.expires_in || 3600) * 1000,
  };
}

function accountFromToken(token) {
  const claims = decodeTokenClaims(token.accessToken) || {};
  const uid = claims.user_id || claims.sub || null;
  const email = claims.email || null;
  return {
    id: uid || email || `acct_${Date.now()}`,
    uid,
    email,
    accessToken: token.accessToken || null,
    refreshToken: token.refreshToken || null,
    expirationTime: token.expirationTime || decodeJwtExpiry(token.accessToken) || 0,
    exhausted: false,
    disabled: false,
    lastError: null,
    addedAt: Date.now(),
  };
}

function loadStore() {
  try {
    const store = JSON.parse(fs.readFileSync(ACCOUNTS_PATH, "utf8"));
    if (store && Array.isArray(store.accounts)) {
      if (!Number.isInteger(store.active) || store.active < 0 || store.active >= store.accounts.length) store.active = 0;
      return store;
    }
  } catch {}
  try {
    const token = JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8"));
    if (token && token.accessToken) {
      const store = { active: 0, accounts: [accountFromToken(token)] };
      saveStore(store);
      return store;
    }
  } catch {}
  return { active: 0, accounts: [] };
}

function saveStore(store) {
  if (store.accounts.length && (!Number.isInteger(store.active) || store.active < 0 || store.active >= store.accounts.length)) {
    store.active = 0;
  }
  atomicWriteJson(ACCOUNTS_PATH, store);
}

function upsertAccount(store, account, opts = {}) {
  const match = (a) =>
    (account.uid && a.uid === account.uid) ||
    (account.email && a.email === account.email) ||
    (account.id && a.id === account.id);
  let idx = store.accounts.findIndex(match);
  if (idx >= 0) {
    const prev = store.accounts[idx];
    store.accounts[idx] = {
      ...prev,
      ...account,
      refreshToken: account.refreshToken || prev.refreshToken,
      exhausted: opts.reset ? false : prev.exhausted || !!account.exhausted,
      disabled: opts.reset ? false : prev.disabled || !!account.disabled,
      lastError: opts.reset ? null : prev.lastError || account.lastError || null,
      addedAt: prev.addedAt || Date.now(),
      updatedAt: Date.now(),
    };
  } else {
    store.accounts.push({ ...account, updatedAt: Date.now() });
    idx = store.accounts.length - 1;
  }
  if (store.accounts.length === 1) store.active = 0;
  return idx;
}

async function saveToken(token) {
  atomicWriteJson(TOKEN_PATH, token);
  const store = loadStore();
  upsertAccount(store, accountFromToken(token));
  saveStore(store);
}

function loadCachedToken() {
  try {
    const data = JSON.parse(fs.readFileSync(TOKEN_PATH, "utf8"));
    if (data.accessToken) return data;
  } catch {}
  return null;
}

async function readIdbToken(page) {
  return page.evaluate(async () => {
    return await new Promise((resolve) => {
      let req;
      try {
        req = indexedDB.open("firebaseLocalStorageDb");
      } catch {
        resolve(null);
        return;
      }
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        const db = req.result;
        const names = Array.from(db.objectStoreNames || []);
        const storeName = names.includes("firebaseLocalStorage") ? "firebaseLocalStorage" : names[0];
        if (!storeName) {
          resolve(null);
          return;
        }
        const tx = db.transaction(storeName, "readonly");
        const getAll = tx.objectStore(storeName).getAll();
        getAll.onerror = () => resolve(null);
        getAll.onsuccess = () => {
          for (const rec of getAll.result || []) {
            const value = rec && rec.value;
            const tm = value && value.stsTokenManager;
            if (tm && tm.accessToken) {
              resolve({
                accessToken: tm.accessToken,
                refreshToken: tm.refreshToken || null,
                expirationTime: tm.expirationTime || 0,
              });
              return;
            }
          }
          resolve(null);
        };
      };
    });
  });
}

async function ensureAccountToken(store, account, forceRefresh = false) {
  if (!forceRefresh && account.accessToken && account.expirationTime && account.expirationTime > Date.now() + 60_000) {
    return account.accessToken;
  }
  if (!account.refreshToken) {
    if (account.accessToken && !forceRefresh) return account.accessToken;
    throw new Error(`account ${account.email || account.id} has no refresh token`);
  }
  const fresh = await refreshFirebaseToken(account.refreshToken);
  account.accessToken = fresh.accessToken;
  account.refreshToken = fresh.refreshToken;
  account.expirationTime = fresh.expirationTime;
  const claims = decodeTokenClaims(fresh.accessToken) || {};
  if (claims.email) account.email = claims.email;
  if (claims.user_id || claims.sub) account.uid = claims.user_id || claims.sub;
  account.updatedAt = Date.now();
  saveStore(store);
  return account.accessToken;
}

function findUsableIndex(store, start) {
  const n = store.accounts.length;
  if (!n) return -1;
  const base = ((start % n) + n) % n;
  for (let i = 0; i < n; i++) {
    const idx = (base + i) % n;
    const acct = store.accounts[idx];
    if (!acct.exhausted && !acct.disabled) return idx;
  }
  return -1;
}

function isCreditError(status, message) {
  if (status === 402) return true;
  const msg = String(message || "").toLowerCase();
  if (/(used your \d+ free|free weave model runs|free .*runs)/.test(msg)) return true;
  if (/credit|balance|quota/.test(msg) && /(not enough|insufficient|exhaust|empty|run out|out of|limit|depleted|remaining)/.test(msg)) return true;
  return false;
}

async function rawApiCall(method, apiPath, body, accessToken) {
  const ctx = await getContext();
  const headers = {
    Authorization: `Bearer ${accessToken}`,
    Accept: "application/json",
    Origin: APP_URL,
    Referer: APP_URL + "/",
  };
  const options = { method, headers };
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    options.data = body;
  }
  const res = await ctx.request.fetch(API_BASE + apiPath, options);
  const text = await res.text();
  let parsed;
  try {
    parsed = text ? JSON.parse(text) : {};
  } catch {
    parsed = { raw: text };
  }
  return { status: res.status(), ok: res.ok(), parsed, text };
}

async function api(method, apiPath, body = undefined) {
  if (!apiPath.startsWith("/v1/")) throw new Error("path must start with /v1/");
  let store = loadStore();
  if (!store.accounts.length) {
    try {
      const page = await getPage();
      if (!page.url().startsWith(APP_URL)) {
        await page.goto(APP_URL, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
        await page.waitForTimeout(3000);
      }
      const token = await readIdbToken(page);
      if (token) {
        saveToken(token);
        store = loadStore();
      }
    } catch {}
  }
  if (!store.accounts.length) {
    throw new Error("No Weave accounts. Add one with weave_add_account or weave_import_token.");
  }

  let attempts = 0;
  let lastError = null;
  while (attempts < store.accounts.length) {
    const idx = findUsableIndex(store, store.active);
    if (idx < 0) break;
    store.active = idx;
    const account = store.accounts[idx];
    attempts += 1;

    let token;
    try {
      token = await ensureAccountToken(store, account, false);
    } catch (e) {
      account.disabled = true;
      account.lastError = e.message;
      account.updatedAt = Date.now();
      store.active = (idx + 1) % store.accounts.length;
      saveStore(store);
      lastError = e;
      continue;
    }

    let res = await rawApiCall(method, apiPath, body, token);
    if (!res.ok && (res.status === 401 || res.status === 403)) {
      try {
        token = await ensureAccountToken(store, account, true);
        res = await rawApiCall(method, apiPath, body, token);
      } catch {}
    }
    if (res.ok) {
      saveStore(store);
      return res.parsed;
    }

    const msg = res.parsed.message || res.parsed.err || res.text || `HTTP ${res.status}`;
    lastError = new Error(`Weave API HTTP ${res.status}: ${msg}`);
    if (isCreditError(res.status, msg)) {
      account.exhausted = true;
      account.exhaustedAt = Date.now();
      account.creditsRemaining = 0;
      account.lastError = String(msg);
      account.updatedAt = Date.now();
      store.active = (idx + 1) % store.accounts.length;
      saveStore(store);
      continue;
    }
    throw lastError;
  }
  if (lastError) throw new Error(`all Weave accounts unavailable: ${lastError.message}`);
  throw new Error("all Weave accounts exhausted");
}

async function isLoggedIn() {
  const page = await getPage();
  if (!page.url().startsWith(APP_URL) || page.url().includes("/signin")) {
    await page.goto(APP_URL, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
    await page.waitForTimeout(3000);
  }
  const url = page.url();
  if (url.includes("/signin")) return { loggedIn: false, url };
  const token = await readIdbToken(page).catch(() => null);
  if (token) saveToken(token);
  return { loggedIn: !!token, url, hasToken: !!token };
}

async function startLogin(provider = "Figma") {
  const page = await getPage();
  await page.goto(APP_URL + "/signin", { waitUntil: "domcontentloaded", timeout: 45_000 });
  await page.waitForTimeout(2000);
  const label = `Log in with ${provider}`;
  const button = page.getByRole("button", { name: label });
  if (!(await button.count())) throw new Error(`login button not found: ${label}`);

  const popupPromise = context.waitForEvent("page", { timeout: 6000 }).catch(() => null);
  await button.click();
  const popup = await popupPromise;
  if (popup) loginPopup = popup;

  const target = popup || page;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const u = target.url();
    if (u.startsWith("http") && !u.includes("app.weavy.ai/signin")) break;
    await new Promise((r) => setTimeout(r, 500));
  }
  const authUrl = target.url();
  if (!authUrl.startsWith("http")) throw new Error("login did not create an OAuth URL");
  return {
    authUrl,
    instructions:
      "Open authUrl in your browser, log in, then copy the final URL (app.weavy.ai or firebaseauth handler URL) and call weave_login_complete with it.",
  };
}

function validateCallbackUrl(url) {
  const u = new URL(url);
  if (u.protocol !== "https:") throw new Error("callback URL must be https");
  const host = u.hostname.toLowerCase();
  const ok =
    host.endsWith(".weavy.ai") ||
    host === "weavy.ai" ||
    host.endsWith(".figma.com") ||
    host === "figma.com" ||
    host.endsWith(".google.com") ||
    host.endsWith(".firebaseapp.com") ||
    host.endsWith(".microsoftonline.com") ||
    host.endsWith(".live.com");
  if (!ok) throw new Error("callback URL host not allowed");
}

async function completeLogin(callbackUrl) {
  validateCallbackUrl(callbackUrl);
  const page = await getPage();
  const target = loginPopup && !loginPopup.isClosed() ? loginPopup : page;
  await target.goto(callbackUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
  await target.waitForTimeout(4000);
  const status = await isLoggedIn();
  return status;
}

function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) ||
      a >= 224
    );
  }
  if (net.isIPv6(ip)) {
    const low = ip.toLowerCase();
    return (
      low === "::" ||
      low === "::1" ||
      low.startsWith("fc") ||
      low.startsWith("fd") ||
      low.startsWith("fe8") ||
      low.startsWith("fe9") ||
      low.startsWith("fea") ||
      low.startsWith("feb") ||
      low.startsWith("ff")
    );
  }
  return true;
}

async function validateUrl(rawUrl) {
  const u = new URL(rawUrl);
  if (!["http:", "https:"].includes(u.protocol)) throw new Error("url must be http(s)");
  const addrs = await dns.lookup(u.hostname, { all: true, verbatim: true });
  if (!addrs.length) throw new Error("host did not resolve");
  for (const a of addrs) {
    if (isPrivateIp(a.address)) throw new Error("URL resolves to a private or local address");
  }
}

async function fetchImage(inputUrl) {
  let url = inputUrl;
  for (let i = 0; i < 5; i++) {
    await validateUrl(url);
    const res = await fetch(url, {
      redirect: "manual",
      headers: { "User-Agent": "opencode-weave-web/0.1.0" },
    });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get("location");
      if (!loc) throw new Error("redirect without location");
      url = new URL(loc, url).toString();
      continue;
    }
    if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
    const ctype = (res.headers.get("content-type") || "").split(";")[0].trim();
    if (!ctype.startsWith("image/")) throw new Error(`URL returned non-image content type: ${ctype}`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_IMAGE_BYTES) throw new Error("image exceeds 25 MB limit");
    return { buf, ctype };
  }
  throw new Error("too many redirects");
}

async function showImage(args) {
  try {
    const { buf, ctype } = await fetchImage(args.url);
    fs.mkdirSync(SAVE_DIR, { recursive: true });
    const ext = ctype.includes("jpeg") ? ".jpg" : ctype.includes("webp") ? ".webp" : ctype.includes("gif") ? ".gif" : ".png";
    const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
    const suffix = Math.random().toString(16).slice(2, 8);
    const outPath = path.join(SAVE_DIR, `${stamp}-${suffix}${ext}`);
    fs.writeFileSync(outPath, buf);
    return {
      content: [
        { type: "image", data: buf.toString("base64"), mimeType: ctype },
        { type: "text", text: `Saved to ${outPath}` },
      ],
      isError: false,
    };
  } catch (e) {
    return { content: [{ type: "text", text: `failed to fetch image: ${e.message}` }], isError: true };
  }
}

const TOOLS = [
  {
    name: "weave_status",
    description: "Check whether the persistent Weave browser profile is logged in.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "weave_login_start",
    description: "Open Weave sign-in in the persistent browser and start OAuth. Returns the auth URL to open in your browser.",
    inputSchema: {
      type: "object",
      properties: { provider: { type: "string", enum: ["Figma", "Google", "Microsoft"] } },
      additionalProperties: false,
    },
  },
  {
    name: "weave_login_complete",
    description: "Finish Weave login by navigating the persistent browser to the final callback URL you copied after logging in.",
    inputSchema: {
      type: "object",
      properties: { callback_url: { type: "string" } },
      required: ["callback_url"],
      additionalProperties: false,
    },
  },
  {
    name: "weave_list_models",
    description: "List image/video/audio model entries from the logged-in Weave web workspace menu.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      additionalProperties: false,
    },
  },
  {
    name: "weave_get_model_cost",
    description: "Quote the credit cost of a Weave model run (free web quota) without spending credits.",
    inputSchema: {
      type: "object",
      properties: { model_id: { type: "string" }, input: { type: "object" } },
      required: ["model_id", "input"],
      additionalProperties: false,
    },
  },
  {
    name: "weave_run_model",
    description: "Run a Weave model using the logged-in web session (free plan Web credits). Returns prediction IDs.",
    inputSchema: {
      type: "object",
      properties: { model_id: { type: "string" }, input: { type: "object" } },
      required: ["model_id", "input"],
      additionalProperties: false,
    },
  },
  {
    name: "weave_get_model_run_output",
    description: "Poll Weave model prediction status and output URLs.",
    inputSchema: {
      type: "object",
      properties: {
        prediction_ids: {
          oneOf: [
            { type: "string" },
            { type: "array", items: { type: "string" }, minItems: 1 },
          ],
        },
      },
      required: ["prediction_ids"],
      additionalProperties: false,
    },
  },
  {
    name: "weave_cancel_model_run",
    description: "Cancel a Weave model prediction.",
    inputSchema: {
      type: "object",
      properties: { prediction_id: { type: "string" } },
      required: ["prediction_id"],
      additionalProperties: false,
    },
  },
  {
    name: "weave_api",
    description: "Raw request against the Weave web API (api.weavy.ai/api/v1/...) using the logged-in browser session. Use for projects, workflows, recipes, or anything not covered.",
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", enum: ["GET", "POST", "PUT", "PATCH", "DELETE"] },
        path: { type: "string" },
        body: { type: "object" },
      },
      required: ["method", "path"],
      additionalProperties: false,
    },
  },
  {
    name: "weave_import_token",
    description: "Import a Weave web Authorization bearer token (from DevTools Request Headers), optionally with a Firebase refresh token for auto-refresh.",
    inputSchema: {
      type: "object",
      properties: { token: { type: "string" }, refresh_token: { type: "string" } },
      required: ["token"],
      additionalProperties: false,
    },
  },
  {
    name: "weave_add_account",
    description: "Add or replace a Weave account using only its Firebase refresh token. Accounts are tried in order; exhausted accounts are skipped and the next account is used automatically.",
    inputSchema: {
      type: "object",
      properties: { refresh_token: { type: "string" } },
      required: ["refresh_token"],
      additionalProperties: false,
    },
  },
  {
    name: "weave_accounts",
    description: "List Weave accounts, active account, exhausted/disabled state. Use action reset_exhausted to re-enable all accounts.",
    inputSchema: {
      type: "object",
      properties: { action: { type: "string", enum: ["list", "reset_exhausted"] } },
      additionalProperties: false,
    },
  },
  {
    name: "weave_import_cookies",
    description: "Import browser cookies for app.weavy.ai/api.weavy.ai into the persistent Weave browser profile.",
    inputSchema: {
      type: "object",
      properties: { cookies: { type: "string" }, extra_cookies: { type: "array" } },
      required: ["cookies"],
      additionalProperties: false,
    },
  },
  {
    name: "show_image",
    description: "Download an image from a direct URL and display it inline in chat. Saves a local copy under ~/Downloads/mcp-images/.",
    inputSchema: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
      additionalProperties: false,
    },
  },
];

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], isError };
}

function flattenMenuModels(menu) {
  const out = [];
  const walk = (items, prefix = []) => {
    for (const item of items || []) {
      const name = item.displayName || item.name || item.title || item.modelName || item.id;
      if (item.isLeaf || item.modelName) {
        out.push({
          id: item.nodeDefinitionId || item.modelDefinitionId || item.id,
          modelName: item.modelName || null,
          name,
          category: prefix.join(" / "),
          inputTypes: item.inputTypes || [],
          outputTypes: item.outputTypes || [],
          price: item.price,
          commercialUse: item.commercialUse,
        });
      }
      if (Array.isArray(item.children)) walk(item.children, [...prefix, name || ""]);
    }
  };
  walk(menu && menu.models ? menu.models : menu);
  return out;
}

function decodeTokenClaims(token) {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    return JSON.parse(Buffer.from(parts[1].replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  } catch {
    return null;
  }
}

function decodeJwtExpiry(token) {
  const payload = decodeTokenClaims(token || "") || {};
  return payload.exp ? payload.exp * 1000 : 0;
}

function accountSummary(store, idx) {
  const a = store.accounts[idx];
  return {
    index: idx,
    active: idx === store.active,
    email: a.email || null,
    uid: a.uid || null,
    exhausted: !!a.exhausted,
    disabled: !!a.disabled,
    expiresAt: a.expirationTime ? new Date(a.expirationTime).toISOString() : null,
    hasRefreshToken: !!a.refreshToken,
    lastError: a.lastError || null,
  };
}

async function importToken(args) {
  const raw = String(args.token || "").trim();
  const token = raw.replace(/^Bearer\s+/i, "");
  if (!token) throw new Error("token is required");
  const expiry = decodeJwtExpiry(token) || Date.now() + 60 * 60 * 1000;
  if (expiry <= Date.now()) throw new Error("token is already expired; copy a fresh Authorization header");
  const refreshToken = String(args.refresh_token || "").trim() || null;
  saveToken({ accessToken: token, refreshToken, expirationTime: expiry });
  const store = loadStore();
  const claims = decodeTokenClaims(token) || {};
  return {
    imported: true,
    email: claims.email || null,
    expiresAt: new Date(expiry).toISOString(),
    hasRefreshToken: !!refreshToken,
    accounts: store.accounts.map((_, i) => accountSummary(store, i)),
  };
}

async function addAccount(args) {
  const refreshRaw = String(args.refresh_token || "").trim().replace(/^Bearer\s+/i, "");
  if (!refreshRaw) throw new Error("refresh_token is required");
  const fresh = await refreshFirebaseToken(refreshRaw);
  const acct = accountFromToken(fresh);
  const store = loadStore();
  const idx = upsertAccount(store, acct, { reset: true });
  if (!store.accounts.length) store.active = 0;
  saveStore(store);
  return {
    added: true,
    index: idx,
    email: acct.email,
    uid: acct.uid,
    accountCount: store.accounts.length,
    accounts: store.accounts.map((_, i) => accountSummary(store, i)),
  };
}

function manageAccounts(args) {
  const store = loadStore();
  if (args.action === "reset_exhausted") {
    for (const a of store.accounts) {
      if (a.exhausted || a.disabled) {
        a.exhausted = false;
        a.disabled = false;
        a.lastError = null;
        a.updatedAt = Date.now();
      }
    }
    saveStore(store);
  }
  return {
    active: store.active,
    count: store.accounts.length,
    accounts: store.accounts.map((_, i) => accountSummary(store, i)),
  };
}

function normalizeCookie(c) {
  if (!c || !c.name || c.value === undefined) throw new Error("invalid cookie");
  const sameSiteMap = { strict: "Strict", lax: "Lax", no_restriction: "None", none: "None" };
  const cookie = {
    name: String(c.name),
    value: String(c.value),
    domain: c.domain || ".weavy.ai",
    path: c.path || "/",
    secure: c.secure !== false,
    httpOnly: !!c.httpOnly,
    sameSite: sameSiteMap[String(c.sameSite || "lax").toLowerCase()] || "Lax",
  };
  if (typeof c.expirationDate === "number") cookie.expires = c.expirationDate;
  else if (typeof c.expires === "number") cookie.expires = c.expires;
  return cookie;
}

async function importCookies(args) {
  const ctx = await getContext();
  const cookies = [];
  const raw = String(args.cookies || "").trim();
  if (raw) {
    if (raw.startsWith("[")) {
      for (const c of JSON.parse(raw)) cookies.push(normalizeCookie(c));
    } else {
      for (const part of raw.split(";")) {
        const idx = part.indexOf("=");
        if (idx <= 0) continue;
        const name = part.slice(0, idx).trim();
        const value = part.slice(idx + 1).trim();
        if (!name || /^(path|domain|expires|max-age|samesite|secure|httponly|priority|partitioned)$/i.test(name)) continue;
        for (const domain of [".weavy.ai", ".figma.com"]) {
          cookies.push({ name, value, domain, path: "/", secure: true, httpOnly: true, sameSite: "Lax" });
        }
      }
    }
  }
  if (Array.isArray(args.extra_cookies)) cookies.push(...args.extra_cookies.map(normalizeCookie));
  if (!cookies.length) throw new Error("no cookies parsed");
  await ctx.addCookies(cookies);
  const page = await getPage();
  await page.goto(APP_URL, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
  await page.waitForTimeout(3000);
  const status = await isLoggedIn();
  return { imported: cookies.length, ...status };
}

async function callTool(name, args) {
  try {
    if (name === "show_image") return await showImage(args);
    if (name === "weave_import_token") return textResult(JSON.stringify(await importToken(args)));
    if (name === "weave_add_account") return textResult(JSON.stringify(await addAccount(args)));
    if (name === "weave_accounts") return textResult(JSON.stringify(manageAccounts(args)));
    if (name === "weave_import_cookies") return textResult(JSON.stringify(await importCookies(args)));
    if (name === "weave_status") return textResult(JSON.stringify(await isLoggedIn()));
    if (name === "weave_login_start") return textResult(JSON.stringify(await startLogin(args.provider || "Figma")));
    if (name === "weave_login_complete") return textResult(JSON.stringify(await completeLogin(args.callback_url)));
    if (name === "weave_list_models") {
      const data = await api("GET", "/v1/node-definitions/menu");
      let models = flattenMenuModels(data.menu || data);
      if (args.query) {
        const q = args.query.toLowerCase();
        models = models.filter((m) => JSON.stringify(m).toLowerCase().includes(q));
      }
      return textResult(JSON.stringify({ count: models.length, models: models.slice(0, 200) }));
    }
    if (name === "weave_get_model_cost") {
      const data = await api("POST", "/v1/model-runs/cost", { id: args.model_id, input: args.input });
      return textResult(JSON.stringify(data));
    }
    if (name === "weave_run_model") {
      const data = await api("POST", "/v1/model-runs", { id: args.model_id, input: args.input });
      return textResult(JSON.stringify(data));
    }
    if (name === "weave_get_model_run_output") {
      let ids = args.prediction_ids;
      if (Array.isArray(ids)) ids = ids.join(",");
      if (!ids) throw new Error("prediction_ids is required");
      const data = await api("GET", `/v1/model-runs/status?predictionIds=${encodeURIComponent(ids)}`);
      return textResult(JSON.stringify(data));
    }
    if (name === "weave_cancel_model_run") {
      const data = await api("POST", "/v1/models/predict/cancel", { predictionId: args.prediction_id });
      return textResult(JSON.stringify(data));
    }
    if (name === "weave_api") {
      const method = String(args.method || "GET").toUpperCase();
      if (!["GET", "POST", "PUT", "PATCH", "DELETE"].includes(method)) throw new Error("invalid method");
      const data = await api(method, args.path, args.body);
      return textResult(JSON.stringify(data));
    }
    return textResult(`unknown tool: ${name}`, true);
  } catch (e) {
    return textResult(e && e.message ? e.message : String(e), true);
  }
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleMessage(msg) {
  const id = msg.id;
  const method = msg.method;
  if (method === "initialize") {
    const result = {
      protocolVersion: (msg.params && msg.params.protocolVersion) || "2025-06-18",
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: "weave-web", version: "0.1.0" },
    };
    send({ jsonrpc: "2.0", id, result });
  } else if (method === "tools/list") {
    send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
  } else if (method === "tools/call") {
    const params = msg.params || {};
    const result = await callTool(params.name, params.arguments || {});
    send({ jsonrpc: "2.0", id, result });
  } else if (method === "ping") {
    send({ jsonrpc: "2.0", id, result: {} });
  } else if (id !== undefined) {
    send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
  }
}

const readline = require("readline");
const rl = readline.createInterface({ input: process.stdin });
let chain = Promise.resolve();
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  chain = chain.then(async () => {
    try {
      const msg = JSON.parse(trimmed);
      if (msg.id !== undefined) await handleMessage(msg);
    } catch (e) {
      if (e instanceof SyntaxError) {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } });
      } else {
        process.stderr.write(String(e && e.stack ? e.stack : e) + "\n");
      }
    }
  });
});

async function shutdown() {
  try {
    if (context) await context.close();
  } catch {}
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
