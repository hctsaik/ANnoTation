# Annotation 工作台基準紀錄

## 執行環境與範圍

- 記錄日期：2026-12-19（Asia/Taipei）
- Git 基底：`codex/react-web-annotation-rewrite`，commit `05c1693e68704fada4f63a5b522a8157bde05886`
- 遠端：`origin` 指向 GitHub 的 Annotation 儲存庫；本紀錄沒有推送或改動遠端。
- 作業系統：macOS 15.7.3，build 24G419，Apple M4，arm64，16 GiB 記憶體。
- Python：3.10.12，已安裝 pytest 7.4.3。驗收設定建議 Python 3.11，測試相依要求 pytest 8 或更新版本，現有環境不符合該建議。
- Node.js：23.10.0，npm 10.9.2。工作台 `web/package.json` 宣告支援 Node 22.12、24、26 以上，不包含目前的 Node 23。
- 初始工作環境中的 Playwright 套件為 1.64.1。該環境所需 Chromium 執行檔路徑原本不存在，故未直接在工作環境跑瀏覽器測試。1.3 的隔離測試環境另安裝相符 Chromium，結果見下節。
- Web 相依：初始工作環境的 `web/node_modules` 存在，當時未確認鎖檔相符性。1.3 在隔離副本依 lockfile 執行 `npm ci`，未更動原工作環境。
- 畫面：E2E 設定目標 viewport 為 1440×900。沒有啟動瀏覽器，因此本次實際 DPR 與螢幕 viewport 未測量。
- NativeApp build：未啟動或檢查安裝版，實際 build 版號未知。
- 圖片：沒有讀寫使用者影像。下方測試名稱來自已追蹤的測試檔，固定測試輸入的內容摘要尚未建立，留待 1.3。

## Git 工作樹快照

本次核對時 HEAD 為上述 commit，分支為 `codex/react-web-annotation-rewrite`，與 `origin/codex/react-web-annotation-rewrite` 同步。工作樹有 28 個已追蹤檔案修改，`git diff --stat` 顯示 1,830 行新增與 798 行刪除。另有 45,133 個未追蹤檔案，包括尚未提交的來源碼、測試、OpenSpec 計畫，以及本機支援目錄。OpenSpec 計畫此時有 68 個檔案。

較大的未追蹤本機目錄摘要如下。未納入來源碼快照或產品變更範圍。

| 相對路徑 | 目錄大小 | 處理方式 |
|---|---:|---|
| `.lv-parity-test-deps/` | 約 3.2 GiB | 本機 QA 相依和應用 bundle，不追蹤其內容 |
| `LV/` | 約 431 MiB | 另一工作目錄與測試資料，不追蹤其內容 |
| `LV-parity-continuation/` | 約 267 MiB | 另一工作目錄與測試資料，不追蹤其內容 |

下表的 SHA-256 是核對時 28 個已修改追蹤檔案與 14 個未追蹤來源／測試檔案的內容摘要。路徑皆相對於 repository 根目錄。未列出 OpenSpec 文件、測試下載物、應用程式 bundle 或上述目錄內的檔案。此表可用於比對當前本機修改，不能由單一基底 commit 重建。

```text
550bfadf6b85f08e1d8ba1c401b61b88d9c81aaec85d92d2b06dcc7597081be6  annotation_web/segmentation_handoff.py
4df4e7e135bd6608a70aa6b0eb748045ce008b15b602ed8240d7f82adbff712e  annotation_web/server.py
f183da8e12b0d12cbc50ead9b00990761e890ff9b6be5994fbe3707b5a393524  annotation_web/service.py
a515c36e21362abbc5e39d49887b50879224303f98656a36aa5676a645fc02ca  tests/test_annotation_segmentation_handoff.py
7715c1cebb315e374fc479379e300e7a77ac264a9003c492940c087742c1aeac  tests/test_annotation_web_service.py
033ecf8dc8928fdf1940439b5b8f328773cf9afd0d6b44a1a17b16502f802d1f  tests/test_confidence_preferences.py
ffdbf6e26bfd4701009a912cfc3f82f262454fadf7be763ff24137e21a796d61  web/e2e/cim-service.spec.ts
53cc9593d590599c272c03f18f6c1db517186c2ae0d5b87a2c28e9d4be13b5f8  web/e2e/full-workflow-setup.ts
827b62d17a13d059315eb0cea155e5422e1415be8a330150ae6206821c5eee87  web/e2e/labeling-studio.spec.ts
e361cca661335b9883ec8b2e995d5fd4a3e1146bb64f4e0db4c2ac6f42b1838a  web/e2e/local-service.spec.ts
0aaf4e7e1f73c4abe57eba6d30837f6c233c913cd13fba1f4252345f0cd87616  web/e2e/video-workflow.spec.ts
bf2c8b01fff69ad90a3cc6483e8577ef6eeef65cda5a747e83a6353883ad4236  web/e2e/workflow.spec.ts
0caefa3e02482a65560235622f93abf14f5b61e1c8bc7b7967768a786a160754  web/e2e/xanylabeling.spec.ts
0786db05eb16e1b2447e581c6e4fa53b30865a679544242b80cbf050fc0e9d50  web/playwright.config.ts
d69b28a3b8f6ef1b37d17e33b324d33a2fbc8b2ac35193ba2d078b1158d2cbff  web/src/AnnotationCanvas.test.tsx
64485e25427bce23f209fec614f2a1a1cc9d90ecde63ac4eddd6b165c4cfb1e2  web/src/AnnotationCanvas.tsx
7e722de29a2b74cbc10094f47cb6561ad8048739dbd0348c71cde86ddc541275  web/src/App.test.tsx
f451f26948047e89e0ac6282972706e308ea35c9344c1065e9767b33ce295d59  web/src/App.tsx
e108174dadedd86dbb43ca839639d5f2fd4848fca6dff2c47fccfb073d4a0322  web/src/ConfidenceControls.test.tsx
73bdd9c010d74d9beb78717f5054783dd4ff3916c6b3b146cc88911ede427f24  web/src/ConfidenceControls.tsx
97352dadd441d8d71f18ab3882c77ca1b67fcca7c42e04b125b79175c0b23841  web/src/DatasetAnalysis.test.tsx
39f76b3d1878ef91a4f778a5f8a7097f8b42546a64dc7f668002bb917ca5f756  web/src/DatasetAnalysis.tsx
71b904779ff37e7dc9165fce91f3ed4b5e95942c4ac9d28c3b79021e6e30963e  web/src/ImageExtensions.tsx
7a974ab561e8a3aeaecd2682e5fb2be24ad4540b213492fc8854d0c01e014646  web/src/annotation-canvas-tools.css
8686e205f2a2403335f59c47f51af4b03a29c937729da44aa31438d0d901ef93  web/src/annotation-canvas-viewport.css
54960490a850376571978abf8d53a0d80cac2e70c3d761e9a72b587c0de0de4c  web/src/annotation-studio.css
e84a2610931f8262ac94c4f8d11a48f3717802a91b12886ffb32113800232d52  web/src/annotationModel.test.ts
8c07b5456b858df8915d073e10b3f462b02eb8332b6084f4a612f50681da3ba5  web/src/annotationModel.ts
d373bc05560763ad0d1c6ce428a660e5a70132bcc67ebc283e3eac105925df74  web/src/api.ts
ed731ea8983265ddca12560b9cc4a529fa5cf1b3df454cc6e1965535f7bdb72f  web/src/confidence-filter.css
dfe624d72429e106a3d3749dda9456cdc60325c578b6c60668e20be8d70d743f  web/src/confidenceFilter.test.ts
35adcbf6357595d4b26ecd37785fb66ddfca866767ef3258d9211219cfc40999  web/src/confidenceFilter.ts
71959454594348b3225aa0961a170ebc840c43edf8b5b11bbf4ec4bb04f3cb64  web/src/dataset-analysis-class-chart.css
19b259ae77ecf69e58aaafdb0b4be7bf4083065f66f92ddc89ecbe4b9e6d7abc  web/src/dataset-analysis.css
ea86db9f9d3255429b2e5573446ff393ec466fdf7b2787b05aad7b52572bcf5b  web/src/image-extensions.css
526e846247fa86de8c4f9ffedd0fea2ac2df0310080da2650a37e2e83a257053  web/src/model-inspector.css
a4b4407f4502bf8fc853f8976556eaeea99f4329f14cffe835f3d9b24ee490ef  web/src/review-gallery.css
b0bbad24852ee42a8711ce30af54ead324e6663c6d16d6dc4fb94472ee6bc191  web/src/review.css
3c7e80d50bf82598574ce56b935419a815a979bd50aa7de0d2e581083299466d  web/src/segmentationHandoff.test.ts
98ce38537da14f93f6cfe70c3df5c05a20260860b09a35f9cf9ec0ed6e818e31  web/src/segmentationHandoff.ts
0b28ac85def39063ff21c7abd0e75a0c48e4916a3e01734fe3d3cadf1ea122dd  web/src/styles.css
4117c6310182bf4784947a87ae91cb9d708a0e505ecd31be3f913cdc4b0fcb4b  web/vite.config.ts
```

此紀錄加入時另有 OpenSpec 規劃文件與本文件尚未追蹤，不能誤認為上列快照已存在於基底 commit。

## 已有回歸測試位置

以唯讀 `rg` 查找下列三個指定案例，均在當前來源找到。

| 類型 | 測試名稱 | 位置 | 查找結果 |
|---|---|---|---|
| Python 服務 | `test_local_dataset_image_and_annotation_round_trip` | `tests/test_annotation_web_service.py:142` | 找到 |
| Python 服務 | `test_empty_sidecar_stays_pending_until_confirmed_as_negative` | `tests/test_annotation_web_service.py:208` | 找到 |
| Playwright E2E | `labels six images without losing the canvas or its active class, and retries a failed save` | `web/e2e/labeling-studio.spec.ts:163` | 找到 |

這項基準工作只確認了名稱與位置，沒有執行測試。依賴版本目前不滿足建議設定，因此測試結果保持未測，不視為通過或失敗。

## 100 項工作樣本計畫

### 樣本來源與限制

這是固定的**模擬工作負載**，不是從使用者影像推導的代表性分布，也沒有測量任何使用者表現。選用下方分布是因 `add-workflow-validation/design.md` 允許在尚未取得實際工作分布時，用矩形 30、多邊形 20、遮罩 15、批次修改 10、分類及正常判定 10、模型校正 10、其他幾何 5 作為演練。取得去識別的真實分布後，必須先另存模擬版，按實際比例修訂並重新核准工作清單，才可開始正式量測。

基準來源是此文件記錄的 React 工作樹版本及其 hash 清單。比較建置的 commit、NativeApp 畫面版號和服務版本尚未存在，等變更實作並凍結 build 後記錄。測試輸入使用一次性隔離目錄內產生的合成 PNG 和固定的 LabelMe JSON 預期結果。任何使用真實影像的測試都須先取得授權的去識別副本。現在尚未產生或核准任何這類輸入，故輸入摘要和實際結果欄位待 1.3／後續實作階段填寫。

為避免不同 Python RNG 版本造成工作內容變動，工作識別與順序使用下列可重建規則。Seed 固定為 UTF-8 字串 `annotation-validation-v1|2026-12-19`。依表格的 ID 範圍建立唯一清單。每項變體值由 `SHA256(seed + "|" + case_id + "|" + field_name)` 的十六進位字串轉為整數，再對該欄位預先指定的選項數取餘數。影像像素只由該項的變體值及其明列於生成清單的原圖尺寸、背景色和簡單幾何圖元生成，不使用隱含亂數或現有使用者資料。實際生成時須將每項完整參數、gold JSON、PNG 和其 SHA-256 寫入隔離目錄的 manifest。1.3 未完成這些紀錄前，不得宣稱樣本已凍結或重建成功。

### 分布與固定識別碼

每列的起訖 ID 都包含在內。不同 ID 為 100 個獨立工作定義。每項都要由兩個工作流程各執行一次，因此配對比較最多有 200 筆執行紀錄。此 200 是執行次數，不能拿來當 95% 完成率的分母。

| ID 類別 | ID 範圍 | 項數 | 任務內容 |
|---|---|---:|---|
| R 矩形 | R001–R030 | 30 | 建立一或多個物件框、指定類別並保存 |
| P 多邊形 | P031–P050 | 20 | 建立單純多邊形、指定類別並保存 |
| M 遮罩 | M051–M065 | 15 | 建立二值物件遮罩並驗證前景像素回存 |
| B 批次修改 | B066–B075 | 10 | 對選定多物件批次改類別或位置，保留未選物件 |
| C 分類／正常判定 | C076–C085 | 10 | 保存影像級分類或明確正常判定 |
| A 模型校正 | A086–A095 | 10 | 審閱已存在的候選，接受正確候選或修正錯誤類別／位置 |
| G 其他幾何 | G096–G100 | 5 | 點、線、圓或旋轉框。尚未支援時必須留在分母並記錄外部工具使用或未完成 |
| **合計** | — | **100** | 每一項一個固定 case_id |

### 配對及順序分組

每個 case_id 均使用 A 和 B 兩種流程，清理各自獨立的標註副本後重做。A 是在 Annotation 內手動標註。B 是模型建議加人工審閱及必要修正，模型、版本、權重摘要、建議和等待時間都要記錄。若真實模型不可用，B 保留為 not_run 或依預先定義的任務狀態記錄，不可用假候選冒充真實效益。

AB 組先做 A 再做 B，BA 組先做 B 再做 A。依各類別 ID 範圍內排序的 SHA-256 值分配，排序鍵為 `SHA256(seed + "|" + case_id + "|order")`。每類別各取前列出的 AB 數量，其餘為 BA。這使每項都配對且順序總數平衡。

| 類別 | AB | BA | 小計 |
|---|---:|---:|---:|
| R | 15 | 15 | 30 |
| P | 10 | 10 | 20 |
| M | 8 | 7 | 15 |
| B | 5 | 5 | 10 |
| C | 5 | 5 | 10 |
| A | 5 | 5 | 10 |
| G | 2 | 3 | 5 |
| **合計** | **50** | **50** | **100** |

此順序控制只平衡先後，不能消除同一工作重複操作的學習效應。正式使用者測試須記錄參與者識別碼、同意與先前工具熟悉度，按參與者再反平衡任務順序。沒有獨立使用者執行時只算工程自測。

### 每個 case 的結果欄位與分母

1. 以固定清單的 100 個 case_id 為分母。分開計算 A 與 B 的完成率，各為該流程中成功儲存、重新載入後符合預期，且沒有切換外部標註器的 case 數除以 100。
2. 失敗、放棄、超時、無法判定、模型失敗、需要 LabelMe／X-AnyLabeling／Segmentation，以及功能尚未支援的 case 都保留在各自流程的分母。另列原因與外部工具次數。不可把 missing、not_run 或 unsupported 從分母移除，也不可將它們算成成功。
3. 若某 case 沒有真實模型而 B 無法啟動，B 的總分母仍為 100，已確認未執行列入未完成數，另揭露「模型不可用」數。只有實際完成的配對樣本可算配對時間節省，配對時間結果須同時列出完成配對數與原定 100 的覆蓋率。
4. 每次執行記錄 `case_id | build | mode | input_digest | expected | actual | result | elapsed_seconds | external_tool | evidence | blocker`。`result` 僅能是 pass、fail、blocked、not_run。重試另外加列並關聯原始 case，不刪失敗紀錄。
5. 完成率達標是每個預先聲明的分析流程都至少 95/100，且沒有非預期資料遺失。不能以平均、另一流程高分或只選可支援子集補足未達標流程。

依 VAL-02A 核對：94 個 pass、4 個需要外部編輯器、2 個失敗，仍是 100 個分母，完成率為 94/100。95 個 pass 時是 95/100，仍須另確認沒有非預期資料遺失。各流程及每個 build 分開計算。

### 品質判定

對每次保存後重新開啟的資料，獨立核對影像 hash、物件總數與順序、類別、shape type、座標、遮罩像素和預期狀態。預先存在但未選取的物件、未知 LabelMe 欄位及影像內容需保持不變。保存失敗、版本衝突、重開、匯出各記錄是否保住資料。非預期資料遺失任一次即為整體品質閘門失敗。

合成圖的幾何與遮罩應以生成時的 gold 座標及像素圖比對，禁止把輸出由同一個被測編碼器自行產生後當成獨立真值。類別和圖形型別必須正確。模型建議不能替代人工 gold。真實使用者影像的允許邊界誤差、遮罩 IoU 門檻、類別同義詞及審核爭議規則目前沒有由領域專家確認，正式收樣前必須預先定義並由盲測覆核人一致採用。沒確認前只報連續幾何指標和爭議，不將主觀判定算作品質通過。

AI 輔助節省率依同一完成配對的總秒數計算 `1 - B秒數 / A秒數`，涵蓋模型等待、審閱、重試及返工。未完成配對不得默默剔除，須另報覆蓋。只有節省至少 50%、盲測品質沒有下降且全程零非預期資料遺失，才達成相應驗收目標。若模型不可用、未完成配對或無盲測覆核，結果為未驗證。

### 尚缺樣本與證據

- 使用者實際工作分布、常用類別和每項任務頻率。當前分布只是可重演的演練假設。
- 經授權、去識別的代表性原圖與經領域人員確認的 LabelMe gold，尤其是遮罩含孔、多物件同類、空白負樣本、低對比及極小目標。
- 真實 YOLO 或自訂模型權重、預測批次、原始信心分數及模型版本摘要。模擬候選不得用於效能或準確度宣稱。
- 可用的真實 SAM 模型、NativeApp 隔離 build、獨立工作 profile 與可重複的授權影像資料夾。
- 至少一位不知 A/B 順序的合格影像覆核人、參與者同意與執行紀錄，以及領域核准的真實資料幾何容差。
- 當前沒有舊 Streamlit build 與同一組 fixture 的比較紀錄。兩版比較需先確認可重現舊版且明列版本，不能拿別人的主觀記憶補成基準。

缺少上述資料時，1.3 可建立並測試合成樣本及記錄可用自動化基準，但代表性分布、真實模型、真人效率和 NativeApp 整合維持 not_run。模擬資料通過不得標記為使用者驗收通過。

## 重建時已執行的唯讀查核

```sh
git rev-parse HEAD
git status --short --branch
git diff --stat
git diff --cached --stat
git diff --name-only
git ls-files --others --exclude-standard
rg -n 'def test_local_dataset_image_and_annotation_round_trip|def test_empty_sidecar_stays_pending_until_confirmed_as_negative' tests/test_annotation_web_service.py
rg -n 'labels six images without losing the canvas or its active class, and retries a failed save' web/e2e/labeling-studio.spec.ts
python3 --version
node --version
npm --version
python3 -c 'import pytest; print(pytest.__version__)'
node -e "console.log(require('./web/node_modules/playwright/package.json').version)"
```

基底 commit、測試來源、分支和所有應用相關本機差異的 SHA-256 已記錄。瀏覽器 binary 不存在、Node 版本不在支援範圍、pytest 低於要求，均是建立隔離測試環境前須處理的缺口。本項未安裝相依、未啟動 App、未執行產品測試，也未變更產品檔案。

## 1.3 隔離回歸基準結果

### 隔離方式與版本

在本機暫存目錄建立目前工作樹的隔離副本，來源由 Git 追蹤檔及未忽略檔組成，共 442 個檔案。排除 `.lv-parity-test-deps/`、`LV/`、`LV-parity-continuation/` 三個大型本機目錄以及 Git metadata。原始工作樹和日常 NativeApp 均未用作測試資料來源。各服務案例使用測試程式產生的暫存影像及新 app-data 目錄；執行時先確認 5173 無監聽程序。

| 元件 | 隔離測試版本 |
|---|---|
| macOS / CPU | 15.7.3 / Apple M4 arm64，16 GiB |
| Python / pytest | 3.11.9 / 9.2.0 |
| Pillow / respx | 13.0.0 / 0.23.1 |
| Node.js / npm | 24.24.0 / 10.9.2 |
| Playwright | 1.64.1 |
| Chromium for Testing | 156.0.8078.4，Playwright revision 1248 |
| Web viewport | 1440×900，Playwright Desktop Chrome，device scale factor 1 |
| build | Vite 6.4.5，正式一般模式 |

隔離副本先以 `npm ci` 安裝 lockfile 指定相依，Playwright Chromium 安裝到同一個暫存根目錄。npm 安裝摘要報出 3 個 audit findings，分別為 1 moderate、1 high、1 critical。此基準工作未自動更新套件或修補 lockfile。

### 回歸指令及結果

所有命令均在隔離副本的 repository root 執行。E2E 使用測試本身建立的圖片與獨立 app-data，不包含使用者原圖。

| 命令 | 結果 |
|---|---|
| `python -m pytest -q tests/test_annotation_web_service.py tests/test_annotation_segmentation_handoff.py tests/test_confidence_preferences.py tests/test_annotation_model_preview.py tests/test_react_export_scope.py` | 101 passed、2 skipped，7.46 秒，0 failed |
| `npm --prefix web test -- src/annotationModel.test.ts src/AnnotationCanvas.test.tsx src/App.test.tsx src/ConfidenceControls.test.tsx src/confidenceFilter.test.ts` | 5 個測試檔、72 tests passed，Vitest 4.01 秒 |
| `npm --prefix web run build` | TypeScript 與正式 Vite build 成功，Vite build 0.668 秒 |
| `npm --prefix web run e2e -- labeling-studio.spec.ts -g 'labels six images|switches object labels'` | 2 passed，6.6 秒 |
| `npm --prefix web run e2e -- local-service.spec.ts -g 'inclusive custom score range|EXIF orientation|preserves existing polygons|custom Python batch|saves before dataset'` | 5 passed，6.0 秒 |
| `openspec validate --all --strict --no-interactive` | 13 changes passed，0 failed |

為取回 skip 原因，以同一 Python 測試組合另外執行 `python -m pytest -q -rs ...`。結果為 101 passed、2 skipped，5.42 秒。兩項略過皆在 `tests/test_annotation_model_preview.py`，原因是未安裝 `torch`。這是可選模型相依未安裝，並非測試失敗。兩次執行時間分開保留，不取平均。

完整輸出保存在該次暫存環境的 `logs/python-baseline.log`、`logs/python-skip-reasons.log`、`logs/web-unit.log`、`logs/web-build.log`、`logs/e2e-labeling.log`、`logs/e2e-service.log`。該暫存環境不是版控交付物。可依上述 442 檔隔離來源、版本表及命令重跑。

### 可量測項目與未取得證據

這些時間是測試指令及 build 用時，不能當成標注者完成速度、影像切換延遲或推論效能。現有案例沒有執行 100 張已預載影像的可操作畫面 p95 量測，故 p95 基準尚未取得，後續需先建立並記錄量測案例。100 個模擬 case 的影像及預期標註也尚未實際生成。

沒有獨立 NativeApp 測試 build/profile、真實 YOLO、自訂模型或 SAM 權重，亦沒有使用者時間、外部工具次數或盲測幾何覆核。這些值維持 not_run，不由假模型、瀏覽器測試或規格文件推算。初始工作樹本身的 pytest、Node 版本不符合建議，因此以上結果只代表隔離環境中的目前程式快照。
