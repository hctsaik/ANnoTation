# 強化配方交付順序

以前置 `add-workspace-foundation` 的像素和版本為準。P1 先做 1.1～1.3 和第 2 組。P2 完成 `add-python-extensions` 後回來做 1.4 和第 3 組。先加入情境測試，再做對應改動。首度引用的新模組及測試檔在該任務建立。命令從 repo 根目錄執行。

## 1. 確定像素運算

驗證用 `python -m pytest tests/test_enhancement_recipes.py -q`。

- [x] 1.1 在 `annotation_web/enhancement.py` 建 `validate_recipe` 與 digest 函式，測非法值、停用步驟、改名、改序與相同參數正規化後的 digest（ENH-1a、ENH-1b）。
  - ENH-1a、1b　先重現缺少 enhancement 模組。python -m pytest tests/test_enhancement_recipes.py -q 23/23。展開預設、整數和浮點同值正規化、略過停用步驟但保留設定，改名不影響識別、順序有影響，超界、步距、非有限值、非布林與額外欄位均拒絕。
- [x] 1.2 同檔實作 `apply_recipe` 的亮度、反相、gamma、對比、銳利與飽和，對固定 RGB 圖逐一斷言輸出像素與原圖雜湊（ENH-1a）。
  - ENH-1a　先重現缺少 apply_recipe。pytest tests/test_enhancement_recipes.py -q 31/31。固定圖驗亮度上下限、反相、gamma、對比、銳利、飽和，灰階值 20 依序得到 225、245、30，原圖像素與 PNG SHA-256 相同，無啟用步驟不轉換。
- [x] 1.3 加入灰階、均衡、Gaussian、邊緣與可選 CLAHE，測同尺寸 RGB、固定圖和缺少 OpenCV 的提示（ENH-1a、ENH-1b）。
  - ENH-1a、1b　先重現 3 個失敗。固定圖逐像素檢查灰階、亮度均衡、Gaussian、邊緣與 RGB 尺寸。pytest tests/test_enhancement_recipes.py -q 在無 OpenCV 的 Python 3.11 為 34/34，缺相依指出步驟與處理方式。另用 Python 3.10 + OpenCV 4.10.0 為 34/34，96×64 彩圖的 8×8 Lab CLAHE 與獨立計算逐像素相同。
- [x] 1.4 完成 `add-python-extensions` 後才接 `kind=enhance`。測過期許可、中間步驟失敗、暫存清理與同尺寸檢查（ENH-1b）。
  - ENH-1b：pytest tests/test_enhancement_recipes.py 在 Python 3.11、3.10 各 42/42 通過。真實外掛第 2 步得到 222，跨工作階段、過期、尺寸錯誤及例外均停在第 2 步，來源與暫存檢查通過。Vitest EnhancementPanel、AnnotationCanvas 119/119，tsc 通過。

## 2. 保存與顯示

內建流程依賴 1.1～1.3。驗證用 `python -m pytest tests/test_enhancement_recipes.py -q` 及 `npm --prefix web test -- src/EnhancementPanel.test.tsx src/AnnotationCanvas.test.tsx`。

- [x] 2.1 在 `annotation_web/service.py` 建配方儲存，並由 `server.py` 暴露清單及保存路由。測相同資料夾重開、不同資料夾隔離、原子更新及舊版衝突（ENH-2b、ENH-2c）。
  - ENH-2b、2c　先重現清單 404 和保存方法缺漏。pytest tests/test_enhancement_recipes.py -q 37/37，舊分數設定回歸 1/1。相同資料夾跨 manifest 還原、跨資料夾隔離，兩服務並寫同版僅一方成功，另一方 409，另存不丟失。模擬 os.replace 失敗後舊檔位元組不變且無暫存。
- [x] 2.2 在上述兩檔加入預覽與 PNG 讀取，測跨項目、錯誤 image_revision、過期或無權限請求不可讀，快取數量不超限（ENH-2b）。
  - ENH-2b　先重現預覽路由 404 及缺少工作階段快取。pytest tests/test_enhancement_recipes.py -q 39/39。驗證 PNG 實際像素、序號與版本、16-bit 提示、別張圖或另一個 handler 不能讀取、未授權及撤銷拒絕、原圖變更回 409、第四張淘汰第一張及 15 分鐘失效。
- [x] 2.3 在 `web/src/EnhancementPanel.tsx`、`api.ts`、`App.tsx` 接編輯、排序、開關、保存與載入，測鍵盤重排、缺少相依、重設和另存（ENH-1b、ENH-2b、ENH-2c）。
  - ENH-1b、2b、2c　先重現缺少 EnhancementPanel。整合輔助及設定側欄，最多 16 步，鍵盤排序保留焦點、可調整、停用、刪除與重設，缺 OpenCV 停用 CLAHE，衝突保留草稿可另存。EnhancementPanel、AnnotationCanvas、App 326/326，補測側欄後 -t ENH- 3/3（324 未匹配），tsc 通過。
- [x] 2.4 在 `AnnotationCanvas.tsx` 的 `paint` 切換背景，測 C、原圖、快速換圖與回應順序相反時不留下舊像素或 Blob URL（ENH-2b、ENH-2c）。
  - ENH-2b、2c　先重現缺少預覽 API。畫布沿用原圖方向，150 ms 防抖，按版本、序號與取消訊號淘汰舊結果。EnhancementPanel、AnnotationCanvas、App 329/329、tsc 通過。驗反序、換圖、C 切換、失敗保留原圖與重試、唯讀原圖、轉換提示、關閉及卸載釋放 URL，未觸發標註修改。
- [x] 2.5 在 `AnnotationCanvas.tsx` 及 `annotation-canvas-viewport.css` 增加雙欄同步，測縮放、平移、右側落筆、離開比較及復原紀錄（ENH-2a）。
  - ENH-2a　先確認缺少比較按鈕。Chromium 以 320×240 圖驗證雙欄游標、左側唯讀平移、200% 右側落筆、C 退出維持中心及字級、一次復原／重做及存檔讀回 (10,20)–(40,60)。補測等候實際縮放完成後取點。ENH-2a、UI-01、GEO-01A 5/5，pytest 39/39，EnhancementPanel 與 AnnotationCanvas 117/117，tsc 通過。

## 3. 推論輸入

依賴第 2 組，含 Python 的驗收另需 1.4。驗證用 `python -m pytest tests/test_enhancement_recipes.py tests/test_annotation_model_preview.py -q` 與 `npm --prefix web run e2e -- local-service.spec.ts -g 'enhancement recipe|EXIF orientation'`。

- [x] 3.1 擴充 `service.py` 的 `_model_preview_item`，以暫存無損輸入串接已驗證配方，使用讀取像素的測試 predictor 證明原圖、配方、失效版本三條路徑（ENH-3a、ENH-3b）。
  - ENH-3a/b：pytest tests/{test_enhancement_recipes,test_prediction_runs,test_annotation_model_preview}.py 含 Torch 共 106/106。離線 Python 依序讀到 20、30、30，核對預覽和歷史 digest，四種失效快照、無授權均不呼叫模型，原始檔與 JSON 不變，暫存已清除。
- [x] 3.2 在 `web/src/ModelPanel.tsx` 和 `modelPreview.ts` 增加獨立選項與回傳 digest，切換配方時清舊建議，選錯版本可重新選取（ENH-3a、ENH-3b）。
  - ENH-3a/b：Vitest ModelPanel、EnhancementPanel 8/8，App 212/212，tsc 通過。原圖請求不含配方，改選後清掉建議，版本失效時停用執行，digest 錯誤拒收，重選 v2 成功。
- [x] 3.3 在 `web/e2e/local-service.spec.ts` 新增 `enhancement recipe`，用固定 PNG、EXIF 圖和離線 Python 範例驗證比較、切圖、重開與推論分離，檢查原始圖及標註（ENH-2a、ENH-2b、ENH-3a）。
  - Playwright local-service.spec.ts、labeling-studio.spec.ts -g 'enhancement recipe|ENH-2a|extension v1' 3/3。實際匯入外掛、左右比對、PNG 切至 EXIF 6 圖、離線模型讀到轉正 28×40 像素 20/30/30。換埠重啟恢復配方、許可須重授、推論回原圖；影像及人工 JSON 雜湊一致，空圖不產生 JSON。
