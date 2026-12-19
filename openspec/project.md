# Annotation 工程交接

## 範圍與版本

規劃時的基底是 `codex/react-web-annotation-rewrite` 的 `05c1693e` **加上當時工作樹內尚未提交的變更**。例如 `web/src/ConfidenceControls.tsx`、`web/src/segmentationHandoff.ts`、`annotation_web/segmentation_handoff.py`、`web/e2e/full-workflow-setup.ts` 當時尚未納入 Git。只有這份規格或只有該 commit，均不足以重現全部現況。新機先核對實際工作樹，若缺依賴，回報缺少的檔案與受影響項目。不可自行回退、清除、提交其他人的工作或用安裝版整包覆蓋。

優先處理 macOS NativeApp 與本機 Web。正式導覽保留「資料集」「標注工作台」「匯出」。分析、審核、影片、CIM、匯入舊版等隱藏頁維持現況。工作台的檢查和篩選由現有工作區進入。Windows、iWISC、CIM 新開發不在本次範圍。保留 LV、LabelMe、X-AnyLabeling、Segmentation 既有轉接行為。

## 程式定位

下列路徑從儲存庫根目錄起算。任務只寫檔名時先在同列目錄查找。設計文件中明示新增的模組尚未存在。

| 責任 | 優先查閱 |
|---|---|
| 工作區、導覽、換圖、草稿、鍵盤 | `web/src/App.tsx`、`web/src/host.ts`、`web/src/DirectoryPathField.tsx`、`web/src/api.ts` |
| 畫布、圖形與座標 | `web/src/AnnotationCanvas.tsx`、`web/src/annotationModel.ts`、`web/src/annotation-canvas-viewport.css`、`domain/image_coordinates.py` |
| 分數與預標註 | `web/src/ConfidenceControls.tsx`、`web/src/confidenceFilter.ts`、`web/src/ModelPanel.tsx`、`web/src/modelPreview.ts` |
| 本機 HTTP、授權、存檔、模型 | `annotation_web/server.py` 的 `make_handler`、`annotation_web/service.py` 的 `AnnotationService`、`annotation_web/prelabel.py` |
| 跨 App 轉交 | `web/src/segmentationHandoff.ts`、`annotation_web/segmentation_handoff.py`、`tests/test_annotation_segmentation_handoff.py` |
| 測試 | `tests/`、`web/src/*.test.ts(x)`、`web/e2e/`、`web/playwright.config.ts` |

先定位實際入口和其呼叫者。若 NativeApp 安裝版另有關閉握手、CV 工具或 provider 橋接，先查目前來源與宿主版本。缺少整合來源時，先完成可獨立驗證的介面和測試，真實整合保留未驗證。

## 各變更共用的設計契約

以下是預定介面。實作請按[順序表](README.md)，只引入當前任務需要的部分。欄位細節以連結中的設計及規格為準。

- [工作區](changes/add-workspace-foundation/design.md) 管理資料夾授權、文件和保存。受管環境以 grant 存取。`shapeIds` 僅用於編輯期間，與 `annotation.shapes` 同步排序，不能寫入 LabelMe。保留未編輯物件、未知欄位、相對順序與原圖。手勢結束才提交一次歷程。
- `image_revision` 綁定影像與項目，`revision` 再包含標註檔。新 React 保存必帶 `If-Match`，409 時保留草稿。[工作狀態](changes/add-review-states/design.md) 的 `work_revision` 再包含審核和分類，用於決策與匯出檢查。不要以路徑、清單快取或陣列索引替代版本。
- [工作台](changes/add-workbench-controls/design.md) 統一命令、焦點及畫布變換。保留 P/N 換圖、Shift+N 找下一張、B/V/H 工具、C 原圖、方向鍵微移。新工具不可搶用既有按鍵。篩選後目前影像可能不在清單內，須清楚提示並提供返回入口。
- [遮罩](changes/add-mask-editing/design.md) 的 `MaskPatch` 用轉正後像素、左上角與寬高，右下邊界不含。LabelMe 輸出需換算成含端點的座標。模型候選用 `mask_patch`，不在永久文件建立第二份遮罩。[SAM](changes/add-inline-sam/design.md) 區分框提示與點提示，框服務可用不能推定支援互動點或修正。
- [外掛](changes/add-python-extensions/design.md) 使用 `enhance`、`predict`、`inspect` 三種宣告。讀宣告不執行程式，執行前要核對本次信任與內容摘要。獨立 Python 程序仍有本機使用者權限。既有 Python 腳本介面繼續可用。
- [影像強化](changes/add-enhancement-recipes/design.md) 預設只改顯示，推論使用配方要另外選擇。[模型](changes/add-model-assistance/design.md) 的候選紀錄與人工標註分離，未選配方時 `recipe_digest=null`。不得在預取、拒絕建議或試跑時修改標註。
- [樣本佇列](changes/add-sample-queues/design.md) 區分「任一物件在區間」與「全圖依規則未警報」。例如 50% 和 95% 同圖，符合 40%～60% 區間，但 60% 警報規則已觸發。缺完整候選資料時顯示無法判定。判斷使用原始精度，明示 `>` 或 `≥`。

## 基準 1.1　只讀核對

在儲存庫根目錄執行。核對以下兩個 pytest 函式及一個 Playwright 測試。記錄實際基底、差異、環境與可用性，詳細欄位見[驗收設計](changes/add-workflow-validation/design.md)。此項無須安裝依賴、建置、執行產品測試或啟動應用。

```sh
git rev-parse HEAD
git status --short --branch
git diff --stat
git diff --cached --stat
rg -n 'def test_local_dataset_image_and_annotation_round_trip|def test_empty_sidecar_stays_pending_until_confirmed_as_negative' tests/test_annotation_web_service.py
rg -n 'labels six images without losing the canvas or its active class, and retries a failed save' web/e2e/labeling-studio.spec.ts
```

對實際變更及未追蹤的相關來源檔逐檔執行 `shasum -a 256 <相對檔名>`，排除測試資料、環境、相依套件和其他專案。把基準文件自身和本規劃目錄與產品差異分列。若測試更名，列出原名和找到的對應測試，不能只用檔案存在判為通過。

## 基準 1.3　回歸指令

在保有上述工作樹差異的隔離測試副本執行，使用臨時圖檔和全新測試資料目錄。記錄指令、實際匹配數、成功、失敗、略過與未執行原因。以下是基準範圍，後續每個 change 另有專用指令。

建議用 Node 24、隔離的 Python 3.11 環境與 Chromium。新測試環境可用 `python -m pip install -r requirements-web-test.txt` 和 `npm --prefix web ci`。後者會重建該副本的 node_modules。將 `ANNOTATION_PYTHON` 指向測試環境的 Python 執行檔，必要時以 `ANNOTATION_E2E_CHROME` 指向 Chromium。檢查 5173 連接埠未被非測試服務佔用，Playwright 會重用現有伺服器。不要結束使用者的程序。

```sh
python -m pytest -q tests/test_annotation_web_service.py tests/test_annotation_segmentation_handoff.py tests/test_confidence_preferences.py tests/test_annotation_model_preview.py tests/test_react_export_scope.py
npm --prefix web test -- src/annotationModel.test.ts src/AnnotationCanvas.test.tsx src/App.test.tsx src/ConfidenceControls.test.tsx src/confidenceFilter.test.ts
npm --prefix web run build
npm --prefix web run e2e -- labeling-studio.spec.ts -g 'labels six images|switches object labels'
npm --prefix web run e2e -- local-service.spec.ts -g 'inclusive custom score range|EXIF orientation|preserves existing polygons|custom Python batch|saves before dataset'
```

`web/e2e/full-workflow-setup.ts` 預設產生含隱藏功能的測試包。檢查正式導覽時先跑一般 build，再對使用 `--web-dir` 的本機服務案例指定正式輸出。例如 UI-01 案例在 `add-workbench-controls` 的 1.3 才建立。

```sh
ANNOTATION_E2E_WEB_DIST="$PWD/web/dist" npm --prefix web run e2e -- labeling-studio.spec.ts -g 'UI-01'
```

瀏覽器、自動化替身、真機、真人使用數據分列。真機只能使用隔離的測試 profile、store、應用程序和授權的資料副本。真實模型須記錄來源版本、輸入與結果。無宿主、無權重、無法隔離或無真人樣本，就將對應驗收保持未完成。

## 查詢 OpenSpec

規劃時驗證版本為 2.4.1。在儲存庫根目錄執行下列命令。若沒有全域 CLI，可用 `npm exec --yes --package=@fission-ai/openspec@2.4.1 -- openspec` 取代命令開頭的 `openspec`。只讀 Markdown 也可依 [README](README.md) 派工。

```sh
openspec list --json
openspec status --change add-workflow-validation --json
openspec instructions apply --change add-workflow-validation --json
openspec validate --all --strict --no-interactive
```

`status` 中的文件就緒只代表可以派工。實際進度以 `instructions apply` 的 `progress`、核取項目與驗收證據為準。此處的 `instructions apply` 僅列出指示，不會替你實作。
