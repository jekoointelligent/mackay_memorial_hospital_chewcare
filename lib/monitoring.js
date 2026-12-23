// lib/monitoring.js — 錯誤追蹤(Sentry)＋維運 LINE 即時告警。僅限伺服器端匯入。
// 設計與取捨見 docs/plans/錯誤追蹤與LINE告警.md。
// 原則:沒設定環境變數就靜默跳過;回報不丟例外、不等待、不改變任何回應;資料庫的錯誤訊息一律不送出。
import { AsyncLocalStorage } from "async_hooks";
import { scrub } from "./scrub";
import { maybeCheckR2Usage } from "./r2Usage";

const LINE_PUSH_URL = "https://api.line.me/v2/bot/message/push";
const REPEAT_WINDOW_MS = 10 * 60 * 1000; // 相同事件 10 分鐘內只推播一次
const HOUR_MS = 60 * 60 * 1000;
// 每小時上限(每個程序各自計算)。瀏覽器分開計,避免用掉伺服器告警的額度
const LINE_LIMIT = { server: 20, browser: 10 };
const SENTRY_LIMIT = { server: 100, browser: 100 };
const MAX_DB_FAILURES = 10;
// 這些資料表寫入時遇到資料重複,handler 會直接告知使用者
const DUPLICATE_TABLES = new Set(["users", "groups", "course_categories", "admin_users"]);
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const MISSING_COLUMN = new Set(["42703", "PGRST204"]);
// 回應 error 欄位只有符合這些固定開頭時才送出,且只送開頭,不送冒號後的內容
const SAFE_PREFIXES = ["伺服器例外", "更新失敗", "寫入失敗", "建立失敗", "R2 上傳準備失敗", "R2 簽章失敗", "R2 尚未設定", "統計查詢失敗"];

// Next 會把各支 API 分開打包,狀態放在 globalThis 才會全站共用一份
const state = (globalThis.__chewcareMonitoring ||= {
  requests: new AsyncLocalStorage(),
  lastSent: new Map(),
  counters: {},
  sentry: undefined,
});

function getSentry() {
  if (state.sentry !== undefined) return state.sentry;
  state.sentry = null;
  if (!process.env.SENTRY_DSN) return null;
  try {
    const Sentry = require("@sentry/node");
    Sentry.init({
      dsn: process.env.SENTRY_DSN,
      environment: process.env.NODE_ENV || "development",
      defaultIntegrations: false,
      skipOpenTelemetrySetup: true,
      registerEsmLoaderHooks: false,
      sendDefaultPii: false,
      maxBreadcrumbs: 0,
      beforeSend(event) {
        delete event.request;
        delete event.user;
        delete event.extra;
        delete event.contexts;
        for (const ex of event.exception?.values || []) ex.value = scrub(ex.value);
        if (event.message) event.message = scrub(event.message);
        return event;
      },
    });
    state.sentry = Sentry;
  } catch (e) {
    console.error("[monitoring] Sentry 初始化失敗:", e.message);
  }
  return state.sentry;
}

function underHourlyLimit(key, limit) {
  const now = Date.now();
  let c = state.counters[key];
  if (!c || now - c.start >= HOUR_MS) c = state.counters[key] = { start: now, n: 0 };
  return ++c.n <= limit;
}

function sentryLink(eventId) {
  const { SENTRY_ORG: org, SENTRY_PROJECT: project } = process.env;
  if (!org || !project || !eventId) return null;
  return `https://${org}.sentry.io/issues/?project=${project}&query=id%3A${eventId}`;
}

async function sendLine(text) {
  const token = process.env.OPS_LINE_CHANNEL_ACCESS_TOKEN;
  const to = process.env.OPS_LINE_ADMIN_USER_ID;
  if (!token || !to) return false;
  try {
    const res = await fetch(LINE_PUSH_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ to, messages: [{ type: "text", text }] }),
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) console.error(`[monitoring] LINE 推播失敗 (HTTP ${res.status})`);
    return res.ok;
  } catch (e) {
    console.error("[monitoring] LINE 推播例外:", e.message);
    return false;
  }
}

// context:出錯位置。source:"server" 或 "browser"。push=false 只記 Sentry。不會丟例外。
export async function reportError(context, error, { source = "server", push = true } = {}) {
  try {
    // 瀏覽器內容來自外部,一併移除網址,避免通知裡出現可點的連結
    const clean = (v) => {
      const t = scrub(v);
      return source === "browser" ? t.replace(/(\b[a-z][a-z0-9+.-]*:\/\/|\/\/|\bwww\.)\S+/gi, "[url]") : t;
    };
    const name = process.env.OPS_ALERT_SYSTEM_NAME || "咀嚼照護衛教平台";
    const message = clean(error?.message || error).slice(0, 500);
    const where = clean(context).replace(/\s+/g, " ").slice(0, 200);

    let eventId = null;
    const Sentry = getSentry();
    if (Sentry && underHourlyLimit(`sentry:${source}`, SENTRY_LIMIT[source])) {
      const safe = new Error(message);
      safe.name = error?.name || "Error";
      if (error?.stack) safe.stack = scrub(error.stack).slice(0, 4000);
      eventId = Sentry.captureException(safe, { tags: { system: name, source, where } });
    }
    if (!push) return;

    const now = Date.now();
    const key = `${source}|${where}|${message}`;
    if (now - (state.lastSent.get(key) || 0) < REPEAT_WINDOW_MS) return;
    if (!underHourlyLimit(`line:${source}`, LINE_LIMIT[source])) return;
    if (state.lastSent.size > 500) state.lastSent.clear();
    state.lastSent.set(key, now);

    const lines = [
      `${name}發生錯誤${source === "browser" ? "(瀏覽器)" : ""}`,
      `錯誤時間：${new Date().toLocaleString("sv-SE", { timeZone: "Asia/Taipei" }).slice(0, 16)}`,
      `發生位置：${where}`,
      `錯誤內容：${message.replace(/\s+/g, " ").slice(0, 150)}`,
    ];
    const link = sentryLink(eventId);
    if (link) lines.push(`在此查看詳細記錄：${link}`);
    await sendLine(lines.join("\n"));
  } catch (e) {
    console.error("[monitoring] 回報錯誤時發生例外:", e.message);
  }
}

const describe = (f) => `${f.method} ${f.path} ${f.status ? `HTTP ${f.status}` : "連線失敗"}${f.code ? ` 代碼 ${f.code}` : ""}`;
// 未恢復的排前面、越新的越前面,訊息被截短時保留最可能造成失敗的那筆
const listFailures = (failures) => {
  const ordered = [...failures].reverse().sort((x, y) => !!x.recovered - !!y.recovered);
  return [...new Set(ordered.map(describe))].join("；");
};

function databaseError(failures) {
  const error = new Error(`資料庫請求失敗：${listFailures(failures)}`);
  error.name = "DatabaseError";
  error.stack = undefined;
  return error;
}

// 請求結束時決定要不要通報;一個請求最多一則
function finalize(context, store, status, thrown, responseError) {
  const { failures } = store;
  if (thrown || status >= 500) {
    const codes = failures.length ? `（資料庫 ${listFailures(failures)}）` : "";
    let error;
    if (thrown) {
      error = new Error(`${thrown.message || thrown}${codes}`);
      error.name = thrown.name || "Error";
      error.stack = thrown.stack;
    } else {
      const text = typeof responseError === "string" ? responseError : "";
      const prefix = SAFE_PREFIXES.find((p) => text.startsWith(p));
      error = new Error(`HTTP ${status}${prefix ? ` ${prefix}` : ""}${codes}`);
      error.name = "ServerError";
      error.stack = undefined;
    }
    reportError(context, error);
    return;
  }

  const remaining = failures.filter((f) => {
    // 資料重複且已用 400/409 告知使用者
    if (f.code === "23505" && (status === 400 || status === 409) && !READ_METHODS.has(f.method) && DUPLICATE_TABLES.has(f.path.split("/").pop())) return false;
    if (f.code === "PGRST116" && f.zeroRows && READ_METHODS.has(f.method)) return false; // 單純查無資料
    return true;
  });
  const urgent = remaining.filter((f) => !f.recovered);
  if (urgent.length) reportError(context, databaseError(urgent));
  else if (remaining.length) reportError(context, databaseError(remaining), { push: false });
}

// 包住 API handler:丟出的例外、自行回傳的 5xx、沒被檢查的資料庫錯誤都回報,回應內容不變
export function withMonitoring(handler) {
  return function monitored(req, res) {
    const store = { failures: [], done: false };
    return state.requests.run(store, async () => {
      const context = `${req.method} ${String(req.url || "").split("?")[0]}`;
      let responseError;
      const originalJson = res.json;
      res.json = function (...args) {
        responseError = args[0]?.error;
        return originalJson.apply(this, args);
      };
      let thrown = null;
      try {
        return await handler(req, res);
      } catch (e) {
        thrown = e;
        throw e; // 維持 Next 原本的行為
      } finally {
        res.json = originalJson;
        store.done = true;
        try {
          finalize(context, store, res.statusCode, thrown, responseError);
        } catch (e) {
          console.error("[monitoring] 整理錯誤時發生例外:", e.message);
        }
        // 不等待:用量檢查不能拖慢回應
        maybeCheckR2Usage({ notify: sendLine, onError: (e) => reportError("R2 用量檢查", e) });
      }
    });
  };
}

function recordFailure(failure) {
  const store = state.requests.getStore();
  if (!store || store.done) return reportError(`資料庫 ${failure.method} ${failure.path}`, databaseError([failure]));
  store.failures.push(failure);
  if (store.failures.length > MAX_DB_FAILURES) {
    // 先淘汰已恢復或之後可能被抵銷的讀取失敗,寫入失敗才不會被暫時性錯誤擠掉
    const i = store.failures.findIndex((f) => f.recovered || READ_METHODS.has(f.method));
    store.failures.splice(Math.max(i, 0), 1);
  }
}

function recordSuccess(method, key, path) {
  const store = state.requests.getStore();
  if (!store) return;
  // 只有讀取的暫時性失敗(SDK 會自動重試)能被後續成功抵銷;寫入失敗永遠保留
  if (READ_METHODS.has(method)) {
    store.failures = store.failures.filter((f) => !(f.key === key && [0, 503, 520].includes(f.status)));
  }
  for (const f of store.failures) {
    if (MISSING_COLUMN.has(f.code) && f.method === method && f.path === path) f.recovered = true;
  }
}

// 只保留資料表/函式名稱與操作類別;Storage 路徑含使用者的檔名,不可送出
function safePath(pathname) {
  const rest = pathname.match(/^\/rest\/v1\/(rpc\/)?[A-Za-z0-9_]+/);
  if (rest) return rest[0];
  const storage = pathname.match(/^\/storage\/v1\/(object\/upload\/sign|object\/sign|object\/list|object|bucket)(\/|$)/);
  if (storage) return `/storage/v1/${storage[1]}`;
  return "/" + (pathname.split("/")[1] || "");
}

// 給 Supabase client 用的 fetch:很多查詢沒有檢查 error,在這裡統一記錄失敗的請求
export async function monitoredFetch(input, init) {
  let method = "GET", key = "", path = "";
  try {
    const url = typeof input === "string" ? input : input.url || String(input);
    method = String(init?.method || input?.method || "GET").toUpperCase();
    key = `${method} ${url}`; // 完整網址只留在記憶體內比對,不送出
    path = safePath(new URL(url).pathname);
  } catch { /* 監控本身不能影響請求 */ }

  let res;
  try {
    res = await fetch(input, init);
  } catch (e) {
    if (e?.name !== "AbortError") {
      try { recordFailure({ method, key, path, status: 0, code: "" }); } catch {}
    }
    throw e;
  }

  try {
    if (res.status < 400) recordSuccess(method, key, path);
    else {
      // 只讀複本;details 只用來判斷是否 0 筆,不送出
      const info = method === "HEAD" ? {} : await res.clone().json().catch(() => ({}));
      const code = /^[A-Za-z0-9_]{1,12}$/.test(info?.code || "") ? info.code : "";
      recordFailure({ method, key, path, status: res.status, code, zeroRows: /\b0 rows\b/.test(info?.details || "") });
    }
  } catch { /* 監控本身不能影響請求 */ }
  return res;
}
