// 接收瀏覽器端的錯誤回報。不需登入(登入前的畫面也可能出錯),所以要限制來源、大小與頻率。
import { reportError } from "../../lib/monitoring";
import { scrub } from "../../lib/scrub";

export const config = { api: { bodyParser: { sizeLimit: "8kb" } } };

const WINDOW_MS = 10 * 60 * 1000;
const TOTAL_LIMIT = 60; // x-forwarded-for 可偽造,全域上限才是保證
const PER_IP_LIMIT = 10;
const MAX_IPS = 500;
const hits = new Map();
let total = { start: 0, n: 0 };

function allowed(ip) {
  const now = Date.now();
  if (now - total.start >= WINDOW_MS) total = { start: now, n: 0 };
  if (++total.n > TOTAL_LIMIT) return false;
  let h = hits.get(ip);
  if (!h || now - h.start >= WINDOW_MS) {
    if (hits.size >= MAX_IPS) {
      for (const [k, v] of hits) if (now - v.start >= WINDOW_MS) hits.delete(k);
      if (hits.size >= MAX_IPS) hits.clear();
    }
    hits.set(ip, (h = { start: now, n: 0 }));
  }
  return ++h.n <= PER_IP_LIMIT;
}

function sameOrigin(req) {
  try { return new URL(req.headers.origin).host === req.headers.host; }
  catch { return false; }
}

export default function handler(req, res) {
  if (req.method !== "POST") return res.status(405).end();
  if (!sameOrigin(req)) return res.status(403).end();
  const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim().slice(0, 64) || req.socket?.remoteAddress || "unknown";
  if (!allowed(ip)) return res.status(429).end();

  const { message, stack, path } = req.body || {};
  if (typeof message !== "string" || !message) return res.status(400).end();

  const error = new Error(scrub(message).slice(0, 500));
  error.name = "BrowserError";
  error.stack = typeof stack === "string" ? scrub(stack).slice(0, 4000) : undefined;
  // 只接受站內路徑的字元,其他一律當作首頁
  const clean = typeof path === "string" ? path.split(/[?#]/)[0] : "";
  const where = /^\/(?!\/)[A-Za-z0-9_\-./[\]]{0,100}$/.test(clean) ? clean : "/";
  reportError(where, error, { source: "browser" });
  return res.status(204).end();
}
