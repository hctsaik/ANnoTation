# 樣本佇列與警報門檻任務

## 1. 可信的門檻佇列（依賴 add-review-states、add-model-assistance）

每項以 `python -m pytest tests/test_sample_queues.py tests/test_confidence_preferences.py -q` 檢查。用本機固定推論記錄及暫存資料夾，不呼叫生產模型。

- [x] 1.1 在新 `annotation_web/sample_queues.py` 建純函式處理數值、閉區間與 gt/gte。於新 `tests/test_sample_queues.py` 固定 design A～H 和小數邊界，精確斷言順序（QUE-01A、QUE-01B）。
  - QUE-01A/B：pytest test_sample_queues + test_confidence_preferences 23/23。A～H 原始分數 gt 為 BDA、gte 為 DA，G/H 無法判定。另驗 20%～35%、浮點容差、空值與非法範圍。
- [x] 1.2 在 `annotation_web/sample_queues.py` 增加批次證據檢查，讀 `prediction_runs.py/list_runs`，把未推論、截斷、過期、缺值與 empty 分開，測試跨模型或跨批次不能拼湊（QUE-02A、QUE-02B）。
  - QUE-02A/B：pytest 24/24。暫存 SQLite 依 manifest / 批次讀取，拒絕混合模型。區別失敗、跳過、過期、缺分、覆蓋不足、未推論、空候選及真實 0 分。
- [x] 1.3 在 `annotation_web/service.py`、`server.py` 接入 POST 查詢，先實作 near_threshold、empty_run、unlabeled。拒絕無效參數和跨 manifest 查詢，確認沒有呼叫推論或寫入偏好（QUE-01B、QUE-02B）。
  - QUE-01B/02B：pytest 25/25。HTTP 真服務 101 張，1 張已標空候選、96 張未推論，0 分仍有候選，略過類別 95% 仍觸警。自訂 20～35% 僅取 24%。非法或跨資料集查詢 400。無推論、偏好及來源改寫。

## 2. 人工處理優先順序（依賴 1，2.2 另需 add-quality-checks）

沿用第 1 組指令，加跑 `python -m pytest tests/test_annotation_web_service.py tests/test_lv_handoff_closeout.py -q`。

- [x] 2.1 於 `sample_queues.py` 按不同影像數統計稀有類別。測試同圖重複框、多個稀有類別、排除圖和相同計數的排序（QUE-03B）。
  - QUE-03B：四組 pytest 152/152。同圖五個 A 算一張，A/B 同圖只列一次，排除圖不計數，等頻率依原順序，上限拒絕小數、布林及零。
- [x] 2.2 於 `annotation_web/sample_queues.py` 共用 QC 的推論比較、忽略紀錄及配對函式。測試三種品質佇列、模型 A/B 類別衝突、缺一批和不同覆蓋下限（QUE-03A）。
  - QUE-03A：四組 pytest 153/153。實際忽略後誤報不再入列，漏檢與漏標各自有證據，異類配對和未配對差異按 2、1 排序。單邊缺批次及 floor 過高均不可判定，兩批皆空不入列，來源雜湊未變。
- [x] 2.3 在 `service.py` 沿用 LV 已解析配對，加上選用離群資料的嚴格讀取。測試缺欄位、重複 SHA、未知圖片、缺分與合法排序，不寫入交接資料（QUE-03B）。
  - QUE-03B：四組及 QC pytest 162/162。離線 LV 同端去重取最小距離，標明部分涵蓋。缺欄、缺分、重複或未知 SHA、非有限分數、符號連結都停用離群，合法同分依原順序取前二，交接檔逐位元不變。未連線真實 LV 供應端。

## 3. 工作台與回歸（依賴 1、2）

執行 `npm --prefix web test -- src/SampleQueues.test.tsx src/confidenceFilter.test.ts src/ConfidenceControls.test.tsx` 和 `npm --prefix web run e2e -- local-service.spec.ts -g 'QUE-|inclusive custom score range'`。

- [x] 3.1 在 `web/src/api.ts` 與新 `SampleQueues.tsx` 建查詢表單，區間與門檻一次套用，顯示來源、運算符、命中證據和缺資料理由。於 `SampleQueues.test.tsx` 驗證輸入中及無效值不觸發查詢（QUE-01B、QUE-02A）。
  - QUE-01B/02A：SampleQueues、confidenceFilter、ConfidenceControls 共 14/14，tsc 通過。輸入中無查詢，一次送 20、35、≥35%；缺值及反向範圍保留前次結果，顯示批次下限、最高分與逐張原因。切資料集丟棄逾期回應。
- [x] 3.2 於 `web/src/App.tsx` 接入工作台清單、分頁與鍵盤導覽。模擬較慢的舊查詢、保存失敗和退出，斷言名單、選圖、草稿與既有偏好一致（QUE-04A）。
  - QUE-04A：App、SampleQueues 與原分數測試 229/229，tsc 通過。第 20 張按 N 到 21/21 與第 2 頁，重查舊回應無效，搜尋與結果交集正確。寫入失敗保留 dent 草稿及篩選之外，退出還原區間且零偏好寫入。
- [x] 3.3 在 `web/e2e/local-service.spec.ts` 加 `QUE-` 案例，對 A～H 比對三種模式，另以超過一頁資料跨頁、定位、切換資料集。確認 LabelMe 檔、推論記錄及原分數偏好未改（QUE-01A、QUE-04A）。
  - QUE-01A/04A：Playwright 2/2、Vitest 14/14、tsc 通過。隔離歷史直接植入規格固定資料（含 D 低於 floor 及 G 缺分，不放寬正式寫入驗證），瀏覽器三模式 ABCDGH、BDA、DA，另 22 張按 N 跨頁後切回。原圖、LabelMe、推論 SQLite 及分數偏好雜湊一致。
