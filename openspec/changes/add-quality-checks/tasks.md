# 標註品質檢查任務

## 1. 基本規則（依賴 add-review-states、add-shape-editing）

以新檔 `tests/test_quality_checks.py` 的暫存資料測試，每項執行 `python -m pytest tests/test_quality_checks.py -q`。

- [x] 1.1 新增 `annotation_web/quality_checks.py` 的單圖幾何規則，沿用圖形驗證，補上過小、越界、自交與未支援案例，精確比對原 shapes 索引（QC-01A、QC-01B）。
  - pytest tests/test_quality_checks.py 1/1。QC-01A/B 的 12 物件混合樣本精確核對原索引、2/3 px、越界、自交、零面積、非法座標、四角及未涵蓋幾何，原陣列未改動。
- [x] 1.2 在 `annotation_web/quality_checks.py` 新增合法矩形 IoU 和無序配對，測試三框、剛好 0.90、低於門檻及無重疊，結果不重複（QC-01A）。
  - QC-01A：pytest tests/test_quality_checks.py 2/2，三框只列 1 組 duplicate 和 2 組 class_conflict，IoU 0.90 入列、0.89999 排除、無重疊不報。浮點計算值用 1e-14 容差，門檻命中結果精確比對。
- [x] 1.3 在 `annotation_web/service.py` 及 `server.py` 接入分批 check，測試 1、100、101 個 ID、跨 manifest、損壞檔與隔離錯誤，確認整批來源雜湊不變（QC-01B、QC-03B）。
  - QC-01B、QC-03B：pytest tests/test_quality_checks.py 3/3。真實 HTTP 測 1、100 張保持順序，拒絕 101、空集、重複、跨 manifest 及非法參數。損壞 JSON 單獨 error、未支援幾何 partial、越界框仍定位；整批來源 SHA-256 未變。

## 2. 比較證據（依賴 1，2.1 需 add-model-assistance，2.3 需 add-python-extensions）

沿用第 1 組指令及 `python -m pytest tests/test_annotation_web_service.py tests/test_annotation_model_preview.py -q`。使用固定批次與外掛替身，不下載模型。

- [x] 2.1 在 `quality_checks.py` 新增可重用矩形一對一配對與模型比較。測試相同 IoU 平手、空預測、截斷、過期、不同類別及未檢查空圖（QC-02A、QC-02B）。
  - QC-02A/B：pytest tests/test_quality_checks.py 5/5，驗證同 IoU 按人工索引與候選 ID 唯一占用，0.59999 排除、0.60 納入，完整空批與未檢查空圖分開，四種問題及缺分、截斷、版本失效、空對應皆涵蓋。
- [x] 2.2 在 `service.py` 將 `_duplicate_handoff_context` 已解析的配對傳入 LV 規則。測試類別集合差異、缺少另一端與非法配對，不寫 answers.csv（QC-02B）。
  - QC-02B：pytest -k 'qc0 or lv_duplicate' 7/7。真實交接檔解析 embedding 距離 0.0125，類別集合相同不提示，另一端缺標註、自己配對、負距離、布林及陌生 SHA 均不比較；answers.csv 不變。
- [x] 2.3 在 `quality_checks.py` 轉換受信任 inspect 回應。測試未啟用、越界索引與逾時，確認內建結果保留（QC-02B）。
  - QC-02B：pytest tests/test_quality_checks.py 7/7。真實 Python inspect 驗證儲存快照、索引與外掛命名。未啟用、越界、額外寫入指令及 200 ms 測試逾時保留內建 tiny，來源檔雜湊未變。

## 3. 人工處理（依賴 1、2）

執行第 1 組指令、`npm --prefix web test -- src/QualityPanel.test.tsx` 及 `npm --prefix web run e2e -- local-service.spec.ts -g 'QC-'`。

- [x] 3.1 在 `service.py` 建立穩定 issue ID、應用資料區忽略紀錄及 `server.py` disposition 路由。測試重啟後重新檢查並還原、跨圖隔離、過期拒絕與未觸碰訓練名單（QC-03A）。
  - QC-03A：pytest tests/test_quality_checks.py 8/8。忽略持久化，重啟重查後可還原，跨圖與同圖不同問題隔離。參數及原檔變更後舊 ID 回 409；前後完整 YOLO 匯出預覽及來源雜湊一致。
- [x] 3.2 在 `web/src/api.ts` 與新 `QualityPanel.tsx` 提供工作台內的規則選擇、進度、取消、原因及定位。以 `QualityPanel.test.tsx` 模擬換圖及逾期回應，確認不選錯框（QC-03A、QC-03B）。
  - QC-03A/B：Vitest QualityPanel.test.tsx 3/3 與 tsc 通過，先驗證版本再以原索引定位 s2，切圖後舊 detail 不觸發定位，草稿阻擋定位，101 張完成 100 張後取消保留未完成計數。
- [x] 3.3 於 `web/src/App.tsx` 接入面板與既有 flag 動作。在 `web/e2e/local-service.spec.ts` 新增 `QC-` 案例，驗證 101 張分批取消、定位、忽略與明確轉交，排除非預期檔案變更（QC-03B）。
  - QC-03B：修正跨圖時先讀到上一張物件清單的時序後，Playwright 1/1。101 張只送 100 張，跨圖定位第二框 x=21，忽略及還原前後 102 個來源檔 SHA-256 一致，明確轉交僅一次 flag 且只新增目標 review。pytest 8/8，Vitest 335/335 與 tsc 通過。
