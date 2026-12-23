# R2 用量超過 7 GB 時發 LINE 通知

## 需求
R2 使用量超過 7 GB 時,用現有的維運 LINE 通知。只通知,不禁止上傳。

## 已定案的設計
- **觸發**:`withMonitoring` 在每個 API 請求完成後呼叫一次檢查;記憶體節流,最多每 10 分鐘實際執行一次。不加外部排程(Render cron 要付費);網站沒有流量時不檢查,可接受。後台直接在 Cloudflare 上傳的檔案,下次檢查也會算到。
- **不影響請求**:`await` 不可拖慢回應,採 fire-and-forget,內部全部 try/catch。R2 或 LINE 設定不齊時直接略過,不呼叫 R2。
- **用量**:`ListObjectsV2` 分頁加總整個 bucket 的 `Size`。任何一頁失敗就放棄本次(不用部分值判斷)。未完成的分段上傳不計;只算本系統的 bucket,同帳號其他 bucket 不計。
- **門檻**:`R2_ALERT_GB`,預設 7;GB = 10^9 bytes(與 Cloudflare 計費一致)。非正數或非數字時用預設。「超過」才通知(大於,不含等於)。
- **重複通知**:超過期間每 24 小時一次。免費方案會休眠重啟,記憶體狀態會消失,所以把上次通知時間記在 R2 物件 `_ops/r2-usage-alert`(空內容,用 `HeadObject` 的 `LastModified` 判斷),不新增資料表。該物件在公開 bucket 中,不含任何資訊。LINE 送出成功才寫入;送失敗則下次重試。讀標記遇 404 視為沒通知過,其他錯誤放棄本次。
- **訊息**:系統名稱、目前用量、門檻、免費額度 10 GB、時間(台灣)。
- **檢查失敗**:用既有 `reportError` 回報(本身有 10 分鐘去重與每小時上限)。

## 修改
- 新增 `lib/r2Usage.js`:`maybeCheckR2Usage({ notify })`,只依賴 `lib/r2.js`,避免與 monitoring 循環匯入。
- `lib/monitoring.js`:`sendLine` 改為回傳是否成功;`withMonitoring` 呼叫檢查並注入 `notify`、錯誤回報。
- `.env.example`、`render.yaml`:加 `R2_ALERT_GB` 說明。

## 驗證
假的 S3 client 與 LINE:門檻邊界、分頁、節流、24 小時內不重複、LINE 失敗不寫標記、列表失敗不通知、設定不齊不呼叫;`npm run build`。真實 R2 只能部署後確認。

## 審查後補充(取代上文衝突處)
- 節流狀態(`lastCheckAt`、`inFlight`、`notifiedAt`、`markerPending`)放 `globalThis`(各 API 分開打包);第一個 `await` 之前完成判斷與更新,`finally` 解鎖。
- 順序:先看記憶體與 R2 標記,距上次通知未滿 24 小時就結束,不掃 bucket。
- LINE 成功後立即寫記憶體 `notifiedAt`;標記 `PutObject` 失敗時回報錯誤,之後的檢查優先補寫標記,不重送 LINE。程序重啟且標記仍未寫入時可能重複通知,接受此殘餘風險。
- R2 呼叫帶 `abortSignal`(每次 10 秒),避免鎖長時間不釋放。
- 訊息文字:「目前 bucket 用量:X GB」「告警門檻:7 GB」「R2 Standard 每月免費儲存額度:10 GB-month」。
- 追加測試:多路由同時觸發只執行一次;LINE 成功但標記寫入失敗不重送、之後補寫。

Codex 審查 2 輪,兩項必須修與三項建議全部採納,最終通過。

<!-- CODEX-REVIEW-APPROVED -->
