# 標註文件與工作階段任務

P0。先執行 add-workflow-validation 第 1 組取得基準。各組依序進行。測試用暫存資料夾，禁止對使用者的標註檔測試錯誤注入。

## 1. 資料夾來源

- [x] 1.1 在 `annotation_web/server.py` 的 session 公開 requires_folder_grant，於 `tests/test_annotation_web_service.py` 模擬有無 resolver，確認 true/false 且裸路徑仍被擋（FND-01A、FND-01C）。
  - `test_session_folder_grant_requirement_matches_local_access` 的三種模式及既有選擇器契約在新增欄位前均失敗，修改後 4 項全過。實際本機 HTTP 測試以暫存的兩張 PNG 驗證獨立模式回傳 false 並接受路徑，模擬受管模式回傳 true，預覽及開啟裸路徑均回 403、未建立資料集，合法 grant 或 LV 交接均可讀取兩張圖。執行 `python -m pytest -q tests/test_annotation_web_service.py tests/test_annotation_folder_picker.py tests/test_annotation_nativeapp_folders.py -ra` 共 41 項通過，無略過。此項只驗證服務端。
- [x] 1.2 在 `web/src/api.ts` 暴露 session 能力給 `App.tsx`，在 `DirectoryPathField.tsx` 加受管唯讀顯示。測未選取、等待中、重選取消，獨立 Web 仍可輸入（FND-01B、FND-01C）。
  - 新測試先重現 4 個唯讀狀態失敗。修正後 7 個欄位案例均通過，涵蓋等待、失敗重試、取消保留原授權、舊宿主僅回傳路徑及獨立 Web。隔離副本執行 `npm --prefix web test -- src/host.test.ts src/App.test.tsx src/UnifiedAssetQueue.test.tsx` 共 54 項通過。正式 build 成功，使用該 build 跑 `local-service.spec.ts` 的 `recovers from empty imports` 與 `opens a local dataset through the NativeApp same-origin folder bridge` 共 2 項通過。另以 Chromium、受管本機服務及模擬選擇器確認只取一次 session、拒絕裸路徑、取消後仍顯示先前選擇。尚未驗證真機。
- [x] 1.3 讓 `App.tsx` 的 previewLocalFolder 與開啟資料夾共用授權判斷，`App.test.tsx` 斷言過期可重選且 LV 交接不送路徑（FND-01A、FND-01B、FND-01C）。
  - 新測試先重現預覽及開啟遭拒後無法正確重選、同路徑 LV 選錯批次共 3 項失敗。修正後下列兩組指令分別通過 31 與 53 項，含授權過期、取消、無效授權、獨立 Web 手填路徑及 LV 兩請求僅以所選 ID 指定來源。隔離副本 `npm --prefix web run build` 成功，`local-service.spec.ts` 的 `recovers from empty imports` 及 `opens a local dataset through the NativeApp same-origin folder bridge` 2 項均過。另以 Chromium、實際本機服務和模擬宿主驗證預覽 403 → 重選預覽 200 → 開啟 403 → 重選預覽 200 → 開啟 201，五次均以 grant 指定目錄，保留取消遞迴及移除 JPG 的設定，工作台顯示兩張 PNG。未操作日常 NativeApp。

執行 `python -m pytest -q tests/test_annotation_web_service.py` 和 `npm --prefix web test -- src/host.test.ts src/App.test.tsx`。

## 2. 文件及歷程

- [x] 2.1 新增 `web/src/editorDocument.ts` 的建檔、依 ID 取代、移除和插入，測交錯順序和未知鍵留存（FND-02A）。
  - 隔離副本中先重現舊 `replaceRectangles` 將 A、B、C 改排為 A、C、B。新增文件操作後，`npm --prefix web test -- src/annotationModel.test.ts` 11 項全過，含 3 項新測試，涵蓋交錯圖形、依 ID 編輯及插刪、失效 ID 和原文件不變。`web/node_modules/.bin/tsc --noEmit -p web/tsconfig.json` 通過。另將 C 右移 1 原圖像素，僅將 annotation 寫入暫存 JSON 並重新載入，比對確認 A、B、C 順序及其他欄位完全相同，編輯器 ID 未寫入且重開後重新分配。本項驗證文件層，畫布接線留給 2.2。
- [x] 2.2 將 `AnnotationCanvas.tsx` 的矩形編輯及移層接到文件操作，測修改第二個同類矩形、原物件 ID 與交接索引（FND-02A）。
  - 新增 4 項畫布及交接測試先重現順序、欄位、頂點和交接索引問題，另重現水平移動時 Y 值 3.9 被重算為 3.9000000000000004。修正後隔離副本執行 `npm --prefix web test -- src/annotationModel.test.ts src/AnnotationCanvas.test.tsx src/App.test.tsx` 共 78 項通過，`npm --prefix web run build` 成功。用正式建置跑 `local-service.spec.ts` 的 `reopens interleaved shapes`、`preserves existing polygons`、`covers rectangle handles` 共 3 項全過。Chromium 與本機服務實測 A、未知形狀 B、同類矩形 C，右移 C 一像素後比對整份暫存 JSON 並重新載入，順序及其他資料不變。移層只交換矩形位置，選取 ID 不變。以模擬 Segmentation API 驗證保存後交接索引為 2，移至底層後為 0。尚未測真機交接。
- [x] 2.3 把 `undoRef/redoRef` 換成文件快照，測長拖曳只一筆、取消、重做、歷程上限與換圖重設（FND-02B）。
  - 新增畫布測試先重現 4 項失敗，既有 50 筆上限測試通過。改用完整文件快照後，隔離副本執行 `npm --prefix web test -- src/annotationModel.test.ts src/AnnotationCanvas.test.tsx src/App.test.tsx` 共 84 項全過，驗證 ID、未改欄位引用、51 次編輯可復原 50 次、新操作清除重做、取消保留重做、換圖與外部文件重設。正式建置成功，Vite 提示主程式 500.11 kB。用該建置跑 `local-service.spec.ts` 的 `FND-02B`、`reopens interleaved shapes`、`preserves existing polygons`、`covers rectangle handles` 共 4 項全過。Chromium 搭配本機服務實測 30 次移動只需一次復原，重做後取消另一拖曳不增加紀錄，換圖後不可復原上一張且未寫入第二張 JSON。畫布已提供手勢狀態回呼，外層關閉保護留給 4.1。
- [x] 2.4 在 `annotation_web/service.py` 處理受保護的舊形狀與內嵌影像，`tests/test_annotation_web_service.py` 驗證拒寫時檔案 SHA-256 不變（FND-02C）。另跑 `python -m pytest -q tests/test_annotation_web_service.py`。
  - 隔離副本先重現內嵌影像被清空、舊圖形可被刪改、四角框頂點重排、其他寫入途徑繞過保護及唯讀檔顯示「已同步」。修正後 22 項專測全過，涵蓋拒寫前後 SHA-256、符號連結、損毀及錯圖、EXIF、未知圖形順序、合法多邊形和矩形混存。上述服務測試共 53 項通過，下列畫布指令 35 項通過，另跑 `npm --prefix web test -- src/App.test.tsx` 49 項通過。正式 build 成功，Vite 提示主程式 500.31 kB。Chromium 搭配本機服務及正式建置執行 `local-service.spec.ts` 的 `FND-02B|FND-02C|reopens interleaved shapes|preserves existing polygons|covers rectangle handles` 共 5 項通過，確認顯示唯讀原因、不能加框、換圖恢復可編輯，原檔雜湊不變。完整流程建置另跑 `displayed EXIF orientation` 1 項通過。附加回歸 `python -m pytest -q -rs tests/test_annotation_segmentation_handoff.py tests/test_annotation_external_tools.py tests/test_annotation_model_preview.py` 52 項通過，因未安裝 torch 略過 2 項選用模型測試，與基準一致。未操作日常 NativeApp。

執行 `npm --prefix web test -- src/annotationModel.test.ts src/AnnotationCanvas.test.tsx`。

## 3. 條件儲存

- [x] 3.1 於 `service.py` 的 item_detail 新增兩個版本值，測缺檔、同名來源被替換、只改 JSON、只改 review 時各版本是否正確改變（FND-03A）。
  - 隔離副本以 `python -m pytest -q tests/test_annotation_web_service.py -k item_revisions` 先重現 5 項失敗，修改後 5 項通過。驗證同圖不同項目、缺檔與空標註、同名同大小同時間換圖、只改 JSON 或審核、清單不計算版本及讀取中變更。模型預覽仍檢查審核檔。另跑 `python -m pytest -q tests/test_annotation_web_service.py tests/test_annotation_segmentation_handoff.py --tb=short -ra` 共 89 項通過，無略過。實際本機 HTTP GET 6 次 200、1 次 409，確認同大小同時間改 JSON 只更新 revision，持續變更時重讀一次後回報衝突，檔案穩定後可重載，回應未含私人路徑。本項只驗收讀取，PUT 條件儲存留給 3.2。
- [x] 3.2 在 `server.py` 接上 If-Match 與 CORS，在 `save_annotation` 鎖內核對，測舊版 PUT 為 409、已寫入的 JSON 原封不動、正常回覆新版本（FND-03A）。
  - 隔離副本先以 `python -m pytest -q tests/test_annotation_web_service.py -k conditional_annotation` 重現 10 項失敗，兩個用戶端同版 PUT 都回 200。修改並加入寫後競爭與磁碟錯誤案例後 12 項全過。本機 HTTP 驗證預檢、拒絕無效或重複標頭、相容無標頭請求、連續保存回傳實際寫入版本、過期 PUT 回 409 且原檔逐位元組不變。另模擬 fsync 後換圖或修改 JSON，確認拒絕替換並清除暫存檔。雙用戶端同步保存另跑 10 次均為一個 200、一個 409。服務與 Segmentation 測試 101 項全過。附加回歸缺 cv2 曾略過 1 項，在隔離副本離線補入 OpenCV 和 NumPy 後以 `python -m pytest -q tests/test_annotation_web_service.py tests/test_annotation_segmentation_handoff.py tests/test_annotation_external_tools.py tests/test_annotation_asset_queue.py -ra --tb=short` 重跑 113 項全過，無略過。服務鎖無法排除外部程序在最後檢查與替換之間寫入。React 接線留給 3.3。
- [x] 3.3 在 `api.ts` 的 request 保留 HTTP status，detail 讀取 revision，saveAnnotation 傳送 If-Match 並接收新版。測正常連續保存、409 與 5xx 有不同的錯誤代碼（FND-03A、FND-03B）。
  - 隔離副本的 `src/api.test.ts` 新增 8 項先失敗，Chromium 也重現 PUT 缺少版本標頭。修正後 `npm --prefix web test -- src/api.test.ts src/App.test.tsx` 57 項全過，確認 409 與 500、502、503、504 分開保留，無效版本不發送，缺少回傳版本不當作成功。`npm --prefix web run build` 成功，Vite 提示主程式 500.76 kB。正式建置跑 `labeling-studio.spec.ts` 的 `FND-03|labels six images` 2 項通過。實際本機服務連續兩次 200，下一次沿用前次版本，外部更改後 409，未無條件重送且原檔不變。另驗證模擬 503 後手動重試。完整流程建置跑 `local-service.spec.ts` 的 `saves before dataset or stage changes` 和模擬 API 的 `workflow.spec.ts` 的 `draws, saves, and reopens` 2 項通過。延遲回覆及衝突操作介面留給 3.4、3.5。未操作日常 NativeApp。
- [x] 3.4 在 `App.tsx` 的 persistCurrentAnnotation 記錄送出時的項目與編輯序號。延遲測試 v1 回覆不清空 v2，換圖後舊回覆不污染新圖（FND-03C）。
  - 隔離副本先重現保存時無法繼續編輯、換圖後仍顯示保存中。修正後 `npm --prefix web test -- src/App.test.tsx -t FND-03C` 命中 5 項全過，含模擬佇列切圖、同 ID 跨資料集、舊請求失敗及新圖同時保存。回歸時發現資料夾測試在頁籤尚未啟用時點擊，改為等待啟用後，重跑 App 54 項及 api、App、AnnotationCanvas 合計 85 項全過。第 3 組 Python 測試 101 項全過。`npm --prefix web run build` 成功，主程式 501.25 kB 有大小提示。Chromium 正式建置 `labeling-studio.spec.ts` 的 `FND-03|labels six images` 4 項全過，實際本機 PUT 延遲回覆期間手動與自動保存均可改類別，舊回覆後新草稿仍未同步，下次沿用新版且磁碟為新類別。完整流程建置 `local-service.spec.ts` 的 `saves before dataset or stage changes|reopens interleaved shapes|FND-02B` 3 項全過。未操作日常 NativeApp。
- [x] 3.5 在 `App.tsx` 對 409 提供差異與有確認的重載，修正 afterSavingAnnotation 只在最新草稿寫入後離開。測寫入失敗後手動再試一次（FND-03A、FND-03B）。
  - 隔離副本先重現 3 項失敗（缺少差異檢視、換圖失敗後自動多寫一次）。修正後 `npm --prefix web test -- src/App.test.tsx` 58 項全過，含 4 項 FND-03A/B，驗證選取、取消、比對後再次變更、重載失敗及換圖途中仍有編輯。連同 api 與 AnnotationCanvas 共 89 項全過。下列 Python 指令 101 項全過。`npm --prefix web run build` 成功，主程式 509.03 kB 有大小提示。正式建置 Chromium `labeling-studio.spec.ts -g 'FND-03|labels six images'` 6 項全過。外部改 JSON 或替換同名圖皆回 409，確認重載後直接查畫布像素（初次以瀏覽器回應內容比對取到空資料）。暫停測試目錄寫入權限後回 500，兩秒內只有一次 PUT，原 JSON 可解析且位元組不變，恢復權限手動重試回 200、只前進一張、回到原圖可見新框。完整流程 `local-service.spec.ts -g 'saves before dataset or stage changes'` 1 項通過。另以隔離腳本檢查窄視窗及損毀影像回應保留草稿。未操作日常 NativeApp。

執行 `python -m pytest -q tests/test_annotation_web_service.py tests/test_annotation_segmentation_handoff.py` 和 `npm --prefix web test -- src/App.test.tsx`。

## 4. 離開與回歸

- [x] 4.1 於 `web/src/App.tsx` 和新增 `closeGuard.ts` 分離暫時載入與未儲存原因，接上手勢及交接狀態。測載入結束只清除載入提示（FND-04A、FND-04B）。
  - 隔離副本先重現 6 項缺少保護或原因提示，再重現啟動至讀圖期間提示過早消失。修正後 `npm --prefix web test -- src/App.test.tsx -t FND-04` 命中 7 項全過，含過期讀取、讀圖失敗、手勢取消、寫入失敗後讀圖完成仍保留錯誤與草稿、跨圖審核備註、模擬 Segmentation 傳送與取消。連同 segmentationHandoff、AnnotationCanvas 的完整測試 88 項全過。`npm --prefix web run build` 成功，Vite 主程式 510.59 kB 有大小提示。Chromium 正式建置 `labeling-studio.spec.ts -g 'FND-04|FND-03C|labels six images'` 4 項全過，另以隔離腳本實際關閉分頁，取消 beforeunload 後保留草稿，儲存再關閉無第二次提示，磁碟保留 1 框。完整流程建置 `local-service.spec.ts -g 'saves before dataset or stage changes|rapid review follows|FND-02B'` 3 項全過。已核對宿主 close_prompt 契約，React 目前沒有 NativeApp 關閉監聽器，留給 4.2，未操作日常 NativeApp。
- [x] 4.2 接入或調整唯一 NativeApp 關閉監聽器。`App.test.tsx` 模擬錯誤來源、合法要求及完成後重試，核對 request_id 與 allow，獨立 Web 仍有保護（FND-04A、FND-04B）。
  - 先重現 6 項未宣告能力或未回覆，再於 App 共用 Segmentation 監聽器與父視窗驗證。聚焦測試 13 項通過，含不可信來源、無效 ID、重試、卸載及 StrictMode。下列單元測試 69 項全過，加入 host 與 AnnotationCanvas 共 98 項全過。建置成功，Vite 主程式 511.06 kB 有大小提示。Chromium 獨立 Web `labeling-studio.spec.ts -g FND-04` 1 項及下列 local-service 4 項全過。另用 NativeApp 啟動器與原始 host-bridge.js 在隔離 Chromium 測 file 和本機 HTTP 宿主，HTTP 模擬路由遭瀏覽器阻擋後改用本機伺服器。兩者各宣告 1 次，載入、完成、未存、已存各收到唯一對應 ID 回覆，依序拒絕、允許、拒絕、允許，無備援對話框。未操作安裝版 NativeApp。
- [x] 4.3 在 `web/e2e/local-service.spec.ts` 加 FND 案例。兩個編輯器讀同一項目，先後儲存與重開服務，檢查衝突、圖形順序和原圖雜湊（FND-02A、FND-03A、FND-03B）。
  - 隔離 Chromium 與本機 Python 服務，原有單頁重載案例 1 項先通過。擴充為兩頁同項目同版本，矩形 C 分別右移及左移 1 像素，先存回 200，後存回 409 且未重送。核對選取、草稿、座標差異與確認重載。重啟服務後版本一致，整份 JSON 只有 C 的座標變動，保留 A、未知形狀 B、C 順序與擴充欄位。另將臨時資料夾設為唯讀，換圖回 500，兩秒內只有一次 PUT，草稿仍在，原 JSON 位元組不變且可解析。恢復權限後手動重試回 200，僅前進一張，重啟服務可讀回修改。兩例所有原圖 SHA-256 不變。`npm --prefix web run build` 成功，Vite 主程式 511.06 kB 有大小提示。正式建置 `local-service.spec.ts -g 'FND-02A|FND-03B'` 2 項通過，下列單元測試 69 項、完整流程建置 E2E 6 項全過。僅改測試，未操作日常 NativeApp。

執行 `npm --prefix web test -- src/App.test.tsx src/segmentationHandoff.test.ts` 及 `npm --prefix web run e2e -- local-service.spec.ts --grep "FND|saves before dataset|EXIF orientation"`。
