// lib/clientErrors.js — 把瀏覽器端的錯誤送到 /api/client-error。不可匯入任何伺服器端模組。
import { scrub } from "./scrub";

// 網路中斷、瀏覽器外掛這類不是網站本身的問題,不回報
const IGNORE = /ResizeObserver loop|^Script error\.?$|Failed to fetch|Load failed|NetworkError|AbortError|管理員登入狀態已失效/i;
const MAX_PER_PAGE_LOAD = 5;
const MAX_BYTES = 7500; // 伺服器上限 8KB,中文一個字占 3 bytes,要用位元組算
const sent = new Set();

export function reportClientError(error, fallbackMessage) {
  try {
    // 超長內容整段捨棄:遮蔽在主執行緒同步執行,而先截斷又可能留下半截個資
    const rawMessage = String(error?.message || fallbackMessage || error || "");
    const rawStack = String(error?.stack || "");
    const message = rawMessage.length > 4000 ? "Error: 錯誤訊息過長,已省略" : scrub(rawMessage).slice(0, 500);
    if (/(chrome|moz|safari-web)-extension:/.test(rawStack)) return; // 要在捨棄超長堆疊之前判斷
    const stack = rawStack.length > 8000 ? "" : rawStack;
    if (!message || IGNORE.test(message)) return;
    if (sent.has(message) || sent.size >= MAX_PER_PAGE_LOAD) return;
    sent.add(message);
    const payload = { message, stack: scrub(stack).slice(0, 3000), path: window.location.pathname.slice(0, 100) };
    const size = () => new TextEncoder().encode(JSON.stringify(payload)).length;
    while (payload.stack && size() > MAX_BYTES) payload.stack = payload.stack.slice(0, Math.floor(payload.stack.length * 0.8));
    fetch("/api/client-error", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: true,
    }).catch(() => {});
  } catch { /* 回報本身不能再造成錯誤 */ }
}

export function installClientErrorReporting() {
  const onError = (e) => reportClientError(e.error, e.message);
  const onRejection = (e) => reportClientError(e.reason);
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);
  return () => {
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}
