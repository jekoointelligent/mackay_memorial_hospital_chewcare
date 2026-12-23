# 錯誤追蹤(Sentry)與維運 LINE 告警 — 實作計劃

## 目標
伺服器端與瀏覽器端發生錯誤時記到 Sentry,並即時推播 LINE 給維運人員。
參考 `Shareholder_Affairs_SAAS_Platform` 的 `src/config/sentry.js`、`src/services/opsAlertService.js`、
`src/middleware/errorHandler.js`。使用者已同意範圍(含瀏覽器端)。

## 現況
- Next.js 14.2.5 pages router,Render 以 `next start` 常駐執行,`NODE_VERSION=20`。
- `pages/api/` 36 支,皆為 `export default (async) function handler`。多數自行 `res.status(500)`,不丟例外;不少查詢沒有檢查 Supabase `error`。
- 只有一個 Supabase client:`lib/supabase.js`。
- 沒有自動測試。改動前 `npm run build` 通過,`npm run lint` 有 4 個既有警告。
- 目前安裝的是 `@sentry/node@^11.29.0`,實作時改為 `^10`(見下)。

## 改動
| 檔案 | 內容 |
|---|---|
| 新增 `lib/monitoring.js` | `scrub`、`reportError(context, error, source)`、`withMonitoring(handler)`、`monitoredFetch` |
| 新增 `pages/api/client-error.js` | 接收瀏覽器錯誤回報 |
| 新增 `lib/clientErrors.js` | 監聽 `error`、`unhandledrejection` 並送出 |
| 新增 `lib/ErrorBoundary.js` | 渲染錯誤回報,顯示「重新整理」畫面 |
| `pages/_app.js` | 掛上監聽與 ErrorBoundary |
| `pages/api/**`(36 支) | 只改匯出:`export default withMonitoring(handler)`,handler 內容不動 |
| `lib/supabase.js` | `global: { fetch: monitoredFetch }` |
| `.env.example`、`render.yaml` | 新增 `SENTRY_DSN/ORG/PROJECT`、`OPS_LINE_CHANNEL_ACCESS_TOKEN`、`OPS_LINE_ADMIN_USER_ID`、`OPS_ALERT_SYSTEM_NAME` |

## 設計
### 通用
- 沒設定 `SENTRY_DSN` 就不載入 Sentry;沒設定 LINE 兩個變數就不推播。回報不丟例外、呼叫端不 await,不改變回應,也不修改原始 Error 或回應物件。
- 狀態(節流紀錄、AsyncLocalStorage、Sentry 物件)放 `globalThis`。
- 套件改用 `@sentry/node@^10`(engines 含 Node 18 以上),不更動 Render 的 Node 版本。以 `require` 在 DSN 條件內載入並包 try/catch,載入失敗只停用 Sentry,LINE 仍運作。只有伺服器模組會匯入它。

### 個資(採保守做法)
- **資料庫錯誤只送:HTTP method、資料表路徑(不含 query)、HTTP 狀態、錯誤碼。不送 message、details、hint。**
- **回應的 `error` 欄位一律不直接當告警內容。** 只有完全符合白名單的固定前綴(如「伺服器例外」「更新失敗」「R2 上傳準備失敗」)才送出該前綴(不含其後文字),其餘只送 HTTP 狀態與資料庫錯誤碼。
- 其他錯誤訊息與堆疊經 `scrub`:Email、8 位以上數字串(含空格與連字號)、引號內文字、網址(query/hash 移除)、長度 24 以上的類金鑰字串、控制字元。先遮蔽再截斷。
- LINE 與 Sentry 共用同一份遮蔽後資料。
- Sentry:`defaultIntegrations:false`、`sendDefaultPii:false`、`maxBreadcrumbs:0`;`beforeSend` 刪除 request、user、extra、contexts,並遮蔽所有 `exception.values`。

### 上限(每個程序各自計算,重新部署後歸零)
- LINE:相同事件 10 分鐘一次;每小時伺服器 20、瀏覽器 10。
- Sentry:每小時伺服器 100、瀏覽器 100。

### withMonitoring
- 每個請求一個 AsyncLocalStorage context,保存資料庫失敗(最多 10 筆)。
- 只暫時包 `res.json`:以原參數與 `this` 呼叫、回傳原結果,`finally` 還原;不動 headers、status、cookie、`res.send`(CSV)。
- handler 的例外原樣 rethrow。
- **一個請求最多送一則**:有例外或 `statusCode>=500` 時,以該最終錯誤為主,附上資料庫錯誤碼;否則若有未恢復的資料庫失敗(即使回 200)則送資料庫失敗。不做任何「已回報就抑制」。

### monitoredFetch
- `input`、`init` 原樣傳入;只讀 `response.clone()`,HEAD、非 JSON、解析失敗時只記狀態碼;監控自身錯誤全部吞掉。
- 網路例外原樣 rethrow,AbortError 不記錄。
- postgrest-js 只會自動重試 GET/HEAD/OPTIONS(503、520、網路錯誤)。**只有這三種讀取方法的上述暫時性失敗**,在同一請求內同 method+完整網址後續成功時移除;POST/PATCH/PUT/DELETE 的失敗永遠不因後續成功而清除。完整網址只當記憶體內的 key,不送出。
- 分類規則只在「請求最終沒有例外且 `statusCode<500`」時套用;**最終例外或 5xx 一律通報,附上所有記到的錯誤碼,不受以下排除影響。**
  - 不通報:寫入 `course_categories`、`groups`、`users` 等回 `23505` 且 handler 最終回 4xx(已告知使用者資料重複);回 200 時的 `23505` 照常通報。
  - `PGRST116`:只有讀取(GET/HEAD)且回應內容表示 0 筆時不通報,其他照常通報。
  - `42703`、`PGRST204`:同一請求內對同一資料表後續以同 method 成功(fallback 成功)時只記 Sentry、不推播;否則照常通報。
  - 其他錯誤碼照常通報。
- 不在請求 context 內的呼叫直接回報。

### /api/client-error
- 只收 POST;`Origin` 必須存在且主機等於 `Host`;`bodyParser.sizeLimit: "8kb"`;欄位需為字串並限長。
- 先檢查全域上限(10 分鐘 60 次)再查每 IP 上限(10 分鐘 10 次);IP 表過期清理、最多 500 筆。`x-forwarded-for` 可偽造,所以全域上限才是保證。
- 來源由伺服器固定為 browser,訊息標示「(瀏覽器)」,網址移除。拒絕請求不產生告警。

### 前端
- 監聽與 ErrorBoundary 共用同一套去重與限額(每次整頁載入 5 則);effect 回傳清除函式;回報用的 fetch 自行 catch。
- ErrorBoundary 在 pathname 改變時解除錯誤狀態。

## 風險與限制
- 姓名等沒有固定格式的個資無法用規則完全遮蔽,所以資料庫 message 一律不送。
- `.maybeSingle()` 取得多筆時由 SDK 內部產生錯誤,fetch 層看不到。
- 不在 handler 內的程序層級例外不通報(未啟用 Sentry 預設整合)。
- 前端堆疊是壓縮後的;前端自行 catch 的錯誤不回報;網站整個當掉無法自行通報。

## 驗證
1. `npm run lint`、`npm run build` 與改動前比較。
2. 端到端:把專案複製到暫存資料夾(**不複製任何 .env**),用假設定建置並 `next start`,本機假 Supabase、假 Sentry(解析 gzip envelope),preload 腳本攔截 `api.line.me`。不影響正式建置產物。
3. 案例:200/401/403 回應與改動前一致、登入 cookie、CSV 位元組與 headers、500/503、handler 丟例外、503 後成功不告警、POST 失敗後同網址成功仍告警、42703 fallback 成功與失敗兩種情境、連續 503 告警一則、HEAD/HTML 錯誤頁、23505+4xx 不告警、23505+200 告警、500 回應含資料庫訊息時告警內不含該訊息、23503 即使回 200 也告警、並行請求不串資料、節流、LINE 逾時、敏感字串不出現在 envelope 與 LINE、client-error 的來源/大小/頻率限制、沒設監控變數時無對外呼叫。
4. ErrorBoundary 的實際瀏覽器行為與真實 LINE/Sentry 收訊,由使用者填入憑證後確認。

## 復原
單一 commit,`git revert` 即可;或清空上述環境變數停用通報。

## 審查紀錄
Codex 審查 3 輪。主要修正:資料庫錯誤訊息一律不送、回應訊息改白名單、資料庫重試與錯誤碼分類、每請求只送一則且不抑制最終錯誤、公開端點限流、改用 @sentry/node 10。

<!-- CODEX-REVIEW-APPROVED -->
