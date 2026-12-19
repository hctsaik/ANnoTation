# 畫布、鍵盤與換圖任務

P0。依賴 add-workspace-foundation。先照目前快捷鍵錄下預期，再接入同一份命令清單。各組的瀏覽器測試在該組最後一項執行。

## 1. 布局

- [x] 1.1 在 `App.tsx` 與 `annotation-studio.css` 加入左右欄收合、窄版抽屜與專注還原。以 `App.test.tsx` 測三種狀態的選取及焦點（UI-01A）。
  - 隔離副本先重現 2 項缺少側欄控制，再重現窄版進入專注時誤關清單。修正後 `npm --prefix web test -- src/App.test.tsx -t UI-01A` 命中 3 項全過，完整 App 測試 71 項全過。驗證第 20 個物件與 110% 縮放不重設、左右欄獨立與重載偏好、跨斷點、專注還原、Esc 回到觸發按鈕、組字保護、Ctrl/⌘ K 與重選目前影像返回畫布。正式建置成功，Vite 主程式 514.01 kB 有大小提示。檢視隔離 Chromium 版面後將窄版抽屜移到影像標頭下，寬版物件尺寸移至類別下方。三視窗幾何及截圖驗收留給 1.3，既有縮圖比較測試在窄版需先開清單。未操作安裝版。
- [x] 1.2 將工具收進單一選單，保留外部編輯器與可用的交接動作，單測正式模式僅三個主導覽，整合環境既有 CV 動作不另起一排（UI-01B）。
  - 隔離副本先重現 6 項缺少「工具」選單，補測再找到選單開啟時 A 鍵失效。修正後 `npm --prefix web test -- src/App.test.tsx -t 'UI-01B|hands off the selected rectangle|warns before leaving during Segmentation'` 命中 6 項全過，連同 segmentationHandoff、ExternalToolControls、cvReview 共 77 項全過。正式模式單測核對 3 個主導覽、外部編輯器與 Esc、方向鍵、焦點及 A 鍵僅啟動一次。模擬 NativeApp 能力及 Segmentation 交接，CV 沿用同庫 15807620 的解析及比對，僅在 NativeApp 工具選單提供匯入，物件欄顯示判定。以合成內容驗證 SHA-256、錯圖、格式錯誤、重複對應及不改寫標註。`npm --prefix web run build` 成功，Vite 主程式 521.99 kB 有大小提示。檢視正式版 Chromium 選單，已更新 X-AnyLabeling 測試替身的入口，瀏覽器回歸留給 1.3，未操作安裝版或實際外部程式。
- [x] 1.3 於 `web/e2e/labeling-studio.spec.ts` 加 UI-01 三個視窗的幾何斷言與截圖，驗證可達性、縮放與欄位不重疊（UI-01A、UI-01B）。
  - 隔離 Chromium 先重現縮圖測試未開抽屜、390 寬首個物件超出視窗。補上抽屜開關並縮短手機版頁首後，含觸控和 X-AnyLabeling 替身的 8 項回歸全過。依下方指令執行 App 測試 72 項全過，正式建置成功（主程式 521.99 kB 有大小提示），UI-01 命中 3 項全過。三個視窗均只有三頁導覽，無橫向溢出、欄位重疊或頁首按鈕遮擋。驗證 9 個類別、原圖、復原、切圖及保存，收合與還原後保留第 20 個物件和 110% 縮放，回讀 20 框與微移 1 px。未操作安裝版或真實外部工具。
  - 合成圖截圖與畫布欄／工作區寬度為 [1440×900](../../../docs/validation/ui-01/UI-01-1440x900.png) 988.03／1408（70.17%）、[1280×800](../../../docs/validation/ui-01/UI-01-1280x800.png) 830／1248、[1024×768](../../../docs/validation/ui-01/UI-01-1024x768.png) 706.41／980，另見[開啟抽屜](../../../docs/validation/ui-01/UI-01-1024x768-drawer.png)。

執行 `npm --prefix web test -- src/App.test.tsx`。再從儲存庫根目錄分別執行 `npm --prefix web run build` 與 `ANNOTATION_E2E_WEB_DIST="$PWD/web/dist" npm --prefix web run e2e -- labeling-studio.spec.ts --grep "UI-01"`。以正式 build 驗證三頁主導覽，勿用預設的 full-workflow 判斷。

## 2. 鍵盤

- [x] 2.1 新增 `web/src/workbenchCommands.ts`，在 `App.test.tsx` 用表格測命令優先級、重複鍵、輸入與組字保護（UI-02A、UI-02C）。
  - 隔離副本先核對 9 項既有行為，再重現模組缺失。補測發現影像搜尋框 Esc、唯讀輪選、唯讀取消選取與原圖誤觸強化 4 項失敗，修正後 `npm --prefix web test -- src/App.test.tsx -t 'UI-02A / UI-02C'` 命中 73 項全過。涵蓋輸入、組字與 229、對話框、手勢、選框與平移優先順序、單次消費、按住重複、保留 Shift+Enter。TypeScript `tsc -b` 通過，`npm --prefix web test -- src/AnnotationCanvas.test.tsx src/App.test.tsx` 共 168 項全過。總覽的「C 原圖」與現行行為不同，依既有畫布測試和 add-enhancement-recipes 設計保留 C 切換強化。此項驗證共用命令，實際接線與瀏覽器驗收分別在 2.2、2.4。
- [x] 2.2 接上 `App.tsx`、`AnnotationCanvas.tsx` 的現有按鍵處理及焦點返回。測 N 不先按 Tab 也能用，選框方向鍵不換圖（UI-02A）。
  - 隔離副本先重現 3 項失敗（N 後未聚焦新畫布、清單換圖仍聚焦舊列、組字或彈窗期間誤換圖）。接上共用命令後，連同慢速載入不搶搜尋焦點，`npm --prefix web test -- src/App.test.tsx -t 'UI-02A (opens|keeps|distinguishes|does)'` 命中 4 項全過，完整 App 與 AnnotationCanvas 共 172 項全過。正式建置成功（Vite 主程式 525.35 kB 有大小提示），正式版 labeling-studio 既有 UI-01、FND-04、連續標注、類別與縮圖回歸 7 項全過。
  - 一次性 Chromium 驗證最初漏點「資料集」而逾時，補上入口後通過。開啟合成資料夾後焦點為 BODY，未按 Tab 或點畫布，N、P 後皆聚焦新畫布，僅讀取第 1、2、1 張。以 ] 選框，按住右方向鍵再 Ctrl+S，回讀 LabelMe 座標由 [[165,145],[425,330]] 變為 [[166,145],[426,330]]，僅右移 1 px。未操作安裝版，正式 UI-02 瀏覽器測試留給 2.4。
- [x] 2.3 在「設定」加綁定、重設與衝突提示。從同一處生成快捷鍵說明和 aria-keyshortcuts，測重載與非法設定（UI-02B）。
  - 隔離副本先重現 2 項找不到設定，補測發現衝突後直接按下一個字母會串接。修正輸入替換及建置型別錯誤後，`npm --prefix web test -- src/App.test.tsx -t UI-02B` 命中 13 項全過，含跨範圍衝突、版本及非法設定回退、儲存失敗、個別移除、重設、按鈕、說明與 ARIA。完整 App 和 AnnotationCanvas 共 185 項全過。正式建置成功（Vite 主程式 531.62 kB 有大小提示），既有正式版瀏覽器回歸 7 項全過，含 X-AnyLabeling 替身。
  - 一次性正式版 Chromium 測試通過。以合成影像驗證[輸入 P 顯示上一張影像並禁止套用](../../../docs/validation/ui-02/UI-02B-conflict.png)，接著直接按 G 綁定框選，[重載後 G 與 B 均保留](../../../docs/validation/ui-02/UI-02B-reloaded.png)。切換為選取後 G 可回到框選，恢復預設再重載，G 不切換且 B 仍有效。1440 和 1024 寬均無水平溢出。未操作安裝版。
- [x] 2.4 在 `labeling-studio.spec.ts` 增加 UI-02，實測搜尋、方向鍵、彈窗、手勢取消與切圖，檢查每個事件只改一次狀態（UI-02A、UI-02C）。
  - 初查 UI-02 為 0 項。新增 5 項正式版 Chromium 測試，重現衝突視窗按住 Enter 會連續啟動「重新載入」及「確認放棄草稿」。在 SaveConflictDialog 攔截重複 Enter 後，連發不再丟失草稿，Esc 保留選取與外部檔案，放開再按仍可確認。該項與 FND-03 連續版本回歸 2 項全過。
  - 隔離副本執行本組下列兩條指令，單測 185 項、E2E 6 項全過，無略過，另通過 `tsc -b`。未按 Tab，N 連發、P、清單 ↓ 依序只讀取第 1、2、1、2 張，選框持續按 → 只寫入一次，回讀座標 [[166,145],[426,330]]。Chromium CDP 中文組字確認 isComposing，完成後上下選「刮痕」，Enter 返回畫布。數字欄 Enter 只送一次偏好，畫到一半 Esc 只取消新框，再按才解除原選取，未誤寫分類或審核。未測 macOS 系統輸入法或安裝版 NativeApp。

執行 `npm --prefix web test -- src/AnnotationCanvas.test.tsx src/App.test.tsx` 及 `npm --prefix web run e2e -- labeling-studio.spec.ts --grep "UI-02|switches object labels"`。

## 3. 顯示與預載

- [x] 3.1 在 `AnnotationCanvas.tsx` 與 `annotation-canvas-viewport.css` 分離輪廓和原圖。測縮放、控制點及點擊落點，保留既有文字層與原圖畫布尺寸（UI-03A）。
  - 隔離副本先重現缺少向量層及 8 個控制點的 2 項失敗。改用與原圖同座標、指標穿透的單一 SVG，框線、建議虛線及十字線不再寫入點陣圖，保留 CSS 文字並將過長標籤限寬至 260 px，物件列可看全名。`npm --prefix web test -- src/AnnotationCanvas.test.tsx src/App.test.tsx` 187 項全過，正式建置成功（Vite 主程式 531.32 kB 有大小提示）。以正式建置跑 local-service 與 labeling-studio 的 `rectangle handles|UI-02|touch draws|labels six images|switches object labels` 共 9 項全過，含八方向拖曳、對稱縮放與平移。
  - 一次性正式版 Chromium 檢查 [全圖](../../../docs/validation/ui-03/UI-03A-fit.png) 及 [214% 平移選框](../../../docs/validation/ui-03/UI-03A-zoom.png)。首次量測將含描邊外框誤作本體，改用 SVG 幾何和螢幕矩陣分開確認本體 8 px、描邊 1.5 px。原圖維持 320×240，兩標籤 11 px，定位最大偏差 0.015 CSS px 以內。拖曳右下控制點後回讀左上仍是 [50,76]，右下距 [133,161] 不到 0.001 原圖像素。DPR 1/2、密集圖與 8K 正式驗收留給 3.2，未操作安裝版。
- [x] 3.2 在 `local-service.spec.ts` 新增 UI-03，擷取 DPR 1/2 及 250 框捲動截圖，核對定位、最大緩衝區與原圖切換（UI-03A、UI-03B）。
  - 初查 UI-03 為 0 項。新增 4 項隔離 Chromium 測試，修正量測記錄型別，並重現 8K 快速放大時中心物件離開視窗。AnnotationCanvas 改在更新版面時還原縮放定位，保留小數以避免連續捲動取整誤差。單測 App 與 AnnotationCanvas 187 項全過，`npm --prefix web run e2e -- local-service.spec.ts --grep "UI-03|rectangle handles"` 5 項全過。正式建置成功（Vite 主程式 531.68 kB 有大小提示），正式版連同 UI-01、觸控及連續標注共 10 項全過。未測實體螢幕或安裝版 NativeApp。
  - 320×240 原圖、11 px 文字，最大誤差 0.0142 CSS px，核對長名稱、省略、指標穿透、切原圖無殘留及返回標注。[DPR 1 數據](../../../docs/validation/ui-03/UI-03A-dpr1.json) 與 [全圖](../../../docs/validation/ui-03/UI-03A-dpr1-fit.png)、[214%](../../../docs/validation/ui-03/UI-03A-dpr1-zoom.png)、[平移](../../../docs/validation/ui-03/UI-03A-dpr1-pan.png)。[DPR 2 數據](../../../docs/validation/ui-03/UI-03A-dpr2.json) 與 [全圖](../../../docs/validation/ui-03/UI-03A-dpr2-fit.png)、[214%](../../../docs/validation/ui-03/UI-03A-dpr2-zoom.png)、[平移](../../../docs/validation/ui-03/UI-03A-dpr2-pan.png)。
  - 250 框於 985% 從[左上](../../../docs/validation/ui-03/UI-03B-250-start.png)移至[右下](../../../docs/validation/ui-03/UI-03B-250-finish.png)，新標籤可見、隱藏類別維持隱藏，恢復後可見。[8K 放至 4000%](../../../docs/validation/ui-03/UI-03B-8K-max.png) 逐步檢查畫布，只有一個 7680×4320 點陣緩衝區，最大 33,177,600 像素，中心偏移由 14.61、−27.15 降至 [−0.39、−0.15 CSS px](../../../docs/validation/ui-03/UI-03B-8K.json)。
- [x] 3.3 於 `api.ts` 讓 loadImageUrl 接受 AbortSignal，新增 `imagePrefetch.ts` 管理有界快取，在 `App.test.tsx` 用延遲回覆驗證取消和 URL 釋放（UI-04A）。
  - 隔離副本先重現取消後仍建立 URL、缺少版本及快取模組。清單未附版本，轉檔後的 PNG 也不能代替原始檔摘要，故在本機影像回應以同一份原始位元組產生 X-Image-Revision。只有與最新明細相符才交出 URL。當前圖由編輯器持有，預載只保留篩選清單前後各一張，按寬×高×4 預留合計 64 MiB，優先下一張，未知或超限略過。修正測試替身後 `npm --prefix web test -- src/App.test.tsx src/api.test.ts -t UI-04A` 命中 8 項全過，含延遲回覆、解碼中取消、切來源、篩選、版本失效、URL 釋放、損毀重試和預算邊界。
  - `python -m pytest -q tests/test_annotation_web_service.py` 71 項全過，前端 App、AnnotationCanvas、api、AnalysisImagePreview 共 205 項全過。正式建置成功（Vite 主程式 531.91 kB 有大小提示），既有格式、EXIF、縮圖、換圖及同名替換 E2E 5 項全過。另以一次性隔離 Chromium 實測快取模組及本機 HTTP，7 張合成圖停在第 2 張，僅第 1、3 張預解碼。替換第 1 張後舊版本未命中，第 3 張交出 URL 後清快取仍可解碼 960×640。工作台接線與完整 UI-04 驗收留給 3.4，未量測換圖延遲或操作安裝版。
- [x] 3.4 在 `App.tsx` 依 filteredItems 預載、顯示篩選外入口。新增 UI-04 E2E，檢查換圖版本、空清單、損毀影像及復原（UI-04A、UI-04B）。
  - 隔離 Chromium 先重現缺少「前往首張」。接入預載後，每次開圖均重讀明細，版本不符的快取會釋放，前景解碼與比對完成後才可編輯。UI-04 的 4 項 E2E 驗證相鄰圖命中只讀一次影像、同名替換與重掃後像素正確、快速 N/N/P 和切資料夾後的延遲回應不會覆蓋新圖。實際損毀合成 PNG 後手動開圖失敗，修復再原位重試成功。40% 圖套用 45%～55% 時保留畫面，保存失敗留草稿，重試成功依序到 45%、55%，空佇列無法跳出。
  - 下列兩組指令分別通過 195 及 9 項，另有 API 單測 10 項。修正先前假設圖片未載完即可改標籤、下一張一定未預載的測試，分別驗證載入期間禁止編輯、背景讀取保留草稿及前景讀取阻止關閉。正式建置成功（Vite 主程式 535.91 kB 有大小提示），正式版 UI-02、UI-04、FND-04 與分數區間共 11 項通過。跨頁測試沿用舊「AI 信心度」選項而逾時，更新至「物件模型分數」後，跨頁與切資料集保存 2 項全過。本項未量測換圖延遲或操作日常 NativeApp。

執行 `npm --prefix web test -- src/AnnotationCanvas.test.tsx src/App.test.tsx` 和 `npm --prefix web run e2e -- local-service.spec.ts --grep "UI-03|UI-04|rectangle handles"`。
