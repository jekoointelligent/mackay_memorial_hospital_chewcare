// lib/r2Usage.js — R2 bucket 用量超過門檻時通知。僅限伺服器端匯入。
// 設計見 docs/plans/R2用量LINE告警.md。
import { HeadObjectCommand, ListObjectsV2Command, PutObjectCommand } from "@aws-sdk/client-s3";
import { getR2Client, getR2Config } from "./r2";

const CHECK_INTERVAL_MS = 10 * 60 * 1000;
const REPEAT_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 10000;
const MARKER_KEY = "_ops/r2-usage-alert"; // 空物件,LastModified 即上次通知時間
const DEFAULT_LIMIT_GB = 7;
const GB = 1e9;

// Next 會把各支 API 分開打包,狀態放在 globalThis 才會全站共用一份
const state = (globalThis.__chewcareR2Usage ||= {
  lastCheckAt: 0,
  inFlight: false,
  notifiedAt: 0,
  markerPending: false,
});

const send = (r2, command) => r2.send(command, { abortSignal: AbortSignal.timeout(TIMEOUT_MS) });

async function writeMarker(r2, bucket) {
  await send(r2, new PutObjectCommand({ Bucket: bucket, Key: MARKER_KEY, Body: "" }));
  state.markerPending = false;
}

async function readMarker(r2, bucket) {
  try {
    const head = await send(r2, new HeadObjectCommand({ Bucket: bucket, Key: MARKER_KEY }));
    return head.LastModified?.getTime() || 0;
  } catch (e) {
    if (e?.name === "NotFound" || e?.$metadata?.httpStatusCode === 404) return 0;
    throw e;
  }
}

async function bucketBytes(r2, bucket) {
  let total = 0;
  let token;
  do {
    const page = await send(r2, new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }));
    for (const item of page.Contents || []) total += item.Size || 0;
    // 分頁不完整時不可用部分總量判斷
    if (page.IsTruncated && !page.NextContinuationToken) throw new Error("R2 物件清單分頁不完整");
    token = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (token);
  return total;
}

// notify(text) 回傳是否送出成功。不會丟例外。
export async function maybeCheckR2Usage({ notify, onError }) {
  const now = Date.now();
  if (state.inFlight || now - state.lastCheckAt < CHECK_INTERVAL_MS) return;
  if (!process.env.OPS_LINE_CHANNEL_ACCESS_TOKEN || !process.env.OPS_LINE_ADMIN_USER_ID) return;
  state.inFlight = true;
  state.lastCheckAt = now;
  try {
    const { bucket, ready } = getR2Config();
    if (!ready) return;
    const r2 = getR2Client();
    const recentlyNotified = now - state.notifiedAt < REPEAT_MS;
    // 上次通知成功但標記沒寫進去,先補寫
    if (state.markerPending && recentlyNotified) await writeMarker(r2, bucket);
    if (recentlyNotified) return;

    const markedAt = await readMarker(r2, bucket);
    if (now - markedAt < REPEAT_MS) {
      state.notifiedAt = markedAt;
      state.markerPending = false;
      return;
    }

    const configured = Number(process.env.R2_ALERT_GB);
    const limitGb = Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_LIMIT_GB;
    const bytes = await bucketBytes(r2, bucket);
    if (bytes <= limitGb * GB) return;

    const sent = await notify([
      `${process.env.OPS_ALERT_SYSTEM_NAME || "咀嚼照護衛教平台"} R2 使用量提醒`,
      `目前 bucket 用量：${(bytes / GB).toFixed(2)} GB（${bytes.toLocaleString("en-US")} bytes）`,
      `告警門檻：${limitGb} GB`,
      "R2 Standard 每月免費儲存額度：10 GB-month",
      `檢查時間：${new Date(now).toLocaleString("sv-SE", { timeZone: "Asia/Taipei" }).slice(0, 16)}`,
    ].join("\n"));
    if (!sent) return;
    state.notifiedAt = now;
    state.markerPending = true;
    await writeMarker(r2, bucket);
  } catch (e) {
    onError(e);
  } finally {
    state.inFlight = false;
  }
}
