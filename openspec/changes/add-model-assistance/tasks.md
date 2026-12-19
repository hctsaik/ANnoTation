# 模型輔助交付順序

先完成 `add-workspace-foundation`。每次依情境新增測試再實作，全部命令從 repo 根目錄執行。未建立的模組和測試檔由首個引用其名稱的任務建立。第 1、2 組可使用現有 Python 模型和固定離線回應。

## 1. 候選與歷史

驗證用 `python -m pytest tests/test_prediction_runs.py tests/test_annotation_model_preview.py -q`。

- [x] 1.1 在 `annotation_web/prediction_runs.py` 定義 PredictionRun、驗證與 `list_runs`，新增 `tests/test_prediction_runs.py` 驗證跨資料集隔離、批次主鍵、重開及刪除（AI-1a、AI-1c）。
  - AI-1a、1c　先重現缺少 prediction_runs 模組。pytest tests/test_prediction_runs.py -q 17/17。驗證 SQLite 複合主鍵拒絕覆寫，重開保留四筆原始分數與對應，跨資料集、模型與批次查詢隔離，移除不動標註，拒絕多餘欄位、路徑、非法分數與不一致狀態。
- [x] 1.2 在 `prelabel.py` 及 `service.py/_model_preview_item` 分離精確候選與顯示建議，新增不透明 candidate_id，測 0.59999 不被當成 0.60（AI-1a）。
  - AI-1a　先重現 8 項失敗。收集下限 .25 保留 .40/.59999/.60/.95，顯示門檻 .60 只出現後兩筆，分類同樣不捨入，候選 ID 唯一。隔離環境 41 通過、2 缺 torch；載入既有 vision 相依後發現分類 flags 仍截位，修正後兩檔 43/43 含 TorchScript 和 ResNet50。
- [x] 1.3 在同一流程判定 floor 和 coverage，測缺欄位、top-K、未知類別涵蓋、跳過、錯誤、真正空結果及 demo（AI-1b）。
  - AI-1b　先重現 11 個缺少 run_status 的案例，補上來源資訊與實際下限。pytest 兩檔 54/54 含 Torch。區分低於顯示門檻但有候選、真正空結果、跳過、失敗與 demo。完整覆蓋需明示全部類別、相同後處理及下限，top-K、截斷、區域與額外排除為 partial，未知來源不借用請求值。
- [x] 1.4 在 `service.py/preview_model` 與 `server.py` 接批次建立及續批，測第 101 張、跨 manifest 拒絕、失效預覽與寫入失敗（AI-1c）。
  - AI-1c　先重現無工作階段與歷史入口。測試以固定離線 predictor 跑 100+1 張，重開有同批 101 筆精確分數，跨工作階段、跨 manifest、重複圖片、選項或腳本變更及預覽過期拒絕。注入寫入失敗逐圖提示且無虛構紀錄。含 service 回歸 165/165，排除模型讀取時間後兩檔 56/56。
- [x] 1.5 在 `server.py` 接 prediction-runs 清單、單張、對應表與移除。測類別對應不需寫入人工標註、未確認不可刪除（AI-1a、AI-1c）。
  - AI-1a、1c　先確認 HTTP 清單 404。補上授權清單、單圖、對應表和移除，真實 HTTP 1/1，含兩檔回歸 57/57。驗證原始四筆候選、跨資料集不可查、對應重開仍在、未確認不能刪、刪除撤銷預覽與續批；原始標註位元組不變。
- [x] 1.6 在 `web/src/modelPreview.ts`、`api.ts` 及 `ModelPanel.tsx` 顯示收集下限、顯示門檻、實際覆蓋與批次刪除確認。以 `npm --prefix web test -- src/ModelPanel.test.tsx` 測同一筆低分只在候選紀錄出現（AI-1a、AI-1b、AI-1c）。
  - AI-1a–1c　先重現缺少雙門檻和覆蓋資訊。ModelPanel 2/2，合併 App、api 227/227，tsc 通過；服務兩檔 57/57。確認 59.999% 不進畫布但可回查，未知下限、部分覆蓋和歷史保存失敗有提示，取消刪除不送請求，確認移除後關閉對應預覽。

## 2. 選擇與套用

依賴第 1 組。驗證用 `python -m pytest tests/test_annotation_model_preview.py -q`、`npm --prefix web test -- src/ModelPanel.test.tsx src/AnnotationCanvas.test.tsx`。

- [x] 2.1 在 `service.py/apply_model` 核對 selected_candidate_ids 與預覽，測跨圖、重複、未知、已消耗、demo、自帶座標都不寫入，舊請求仍可用（AI-2d）。
  - AI-2d　先重現非法選取未被拒絕。兩檔 58/58，逐一驗證跨圖、未知、缺少、重複、混入索引或座標、缺映射、示範和已消耗 ID。失敗時不寫入且合法預覽仍可用。舊版整圖與索引路徑通過。
- [x] 2.2 在 `service.py/_apply_model_item` 依候選選擇重建映射後集合，存來源與分類關聯。測同類二選一、skip、append 去重、拒絕全部及既有空結果明確覆蓋回歸（AI-2a、AI-2b）。
  - AI-2a、2b　先重現缺少來源及分類關聯。兩檔 62/62 含 Torch。人工框加同類兩候選只存第二框，保留 .95678 與原類別、模型和批次識別。重複追加去重，skip、拒絕全部、忽略映射不改舊檔；舊 API 經確認仍可覆蓋空結果。分類重開可查回採納 ID，flags 和幾何回歸通過。
- [x] 2.3 延伸 `tests/test_annotation_model_preview.py` 的已核准替換與變更衝突案例，確認每張結果、再審、備份失敗及版本衝突保留原檔（AI-2c）。
  - AI-2c　核准及衝突 pytest 3/3。三圖同批，第一張外部修改、第二張核准並備份後轉待審、第三張故意讓審核備份失敗。結果兩錯誤一成功，前後兩張保留原檔，第三張維持核准。只重試失敗兩張均成功，未動成功項。
- [x] 2.4 在 `web/src/modelPreview.ts` 增加單筆、全部、復原選擇與請求組裝，在 `ModelPanel.test.tsx` 驗證選項不跨圖、忽略映射及零採納禁止送出（AI-2a、AI-2b）。
  - AI-2a、2b　先重現缺少決策函式。ModelPanel 3/3、tsc 通過。單筆、單圖全選／拒絕、復原為待確認皆依預覽和圖片隔離，只送已採納的候選 ID，跨圖、過期、demo、無映射、全忽略或零採納無請求。
- [x] 2.5 在 `ModelPanel.tsx` 與 `AnnotationCanvas.tsx` 實作同步選取、待確認標記、結果計數與逐圖重試，測人工框不隨拒絕動作消失、未存與唯讀限制（AI-2a、AI-2c、AI-2d）。
  - AI-2a、2c、2d　先重現無待確認選擇和圖層同步。逐項預設未選，圖層與清單同步，顯示數量、既有圖形及覆蓋確認，分圖回報、重試，草稿或唯讀不能操作。pytest 模型預覽 46/46，ModelPanel、AnnotationCanvas、App 332/332，tsc 通過。Chromium 真實服務 5/5，含區域二選一、腳本載入、分批、只重試失敗圖、分類保留人工幾何。

## 3. 來源與預取

依賴第 2 組。驗證用 `python -m pytest tests/test_annotation_model_preview.py tests/test_prediction_runs.py -q`、`npm --prefix web test -- src/modelPrefetch.test.ts src/ModelPanel.test.tsx`。

- [x] 3.1 在 `prelabel.py/yolo_predictor` 與 `ModelPanel.tsx` 接可選 IoU，以假 YOLO spy 驗證傳值、非法範圍及其他來源隱藏（AI-3c）。
  - AI-3c：pytest 模型、紀錄與配方 107/107，Vitest ModelPanel 6/6、tsc 通過。YOLO spy 驗證未指定無覆寫，0、0.43、1 實傳且歷史一致。拒絕 8 組非法或不支援輸入，非偵測 YOLO 來源隱藏 NMS 控制。
- [x] 3.2 完成 `add-python-extensions` 與 `add-enhancement-recipes` 後，在 `service.py/_prediction_provider` 與模型面板接 extension，測指定參數、配方 digest、缺授權和失效配方（AI-3c）。
  - AI-3c：pytest 模型、紀錄及配方 108/108，Vitest ModelPanel 7/7、tsc 通過。實際兩個 Python 外掛讀原圖 20，配方加 10、指定參數加 7，輸出 37。驗證固定模型與配方 digest，缺許可、撤銷、舊版本及錯誤類型均拒絕，移除授權清除畫面。
- [x] 3.3 完成 `add-mask-editing` 後，在 `prelabel.py` 驗證 mask_patch，交由共用遮罩模組顯示、去重及保存。測越界、像素不合法及含孔洞資料讀回（AI-3a）。
  - AI-3a：pytest 模型、外掛、配方與遮罩 250/250，Vitest AnnotationCanvas、ModelPanel 124/124，tsc 通過。實際 predict 外掛回傳同框中空、實心及重複遮罩，兩輪追加後讀回兩個，中心為 0/255。尺寸、像素及越界不合法整張拒絕。
- [x] 3.4 在 `prelabel.py`、`server.py` 與 `AnnotationCanvas.tsx` 接唯讀熱圖預覽；測尺寸錯誤、透明度、關閉與 apply 不含熱圖（AI-3a）。
  - AI-3a：pytest 模型、外掛、配方、遮罩 251/251；Vitest AnnotationCanvas、ModelPanel 125/125，tsc 通過。實際外掛驗證同尺寸灰階、拒絕 RGB/16-bit/尺寸錯誤、跨 session 和套用後無法取圖；畫布可調至 75%、關閉即釋放，歷史與標註沒有熱圖。
- [x] 3.5 在 `web/src/modelPrefetch.ts` 建單工作佇列與失效鍵，在 `modelPrefetch.test.ts` 用可控 Promise 驗證 5 張上限、換序、快速切圖、過期與撤銷（AI-3b）。
  - AI-3b：Vitest modelPrefetch.test.ts 4/4、tsc 通過。可控 Promise 與時鐘驗證單工、目前圖加 5 張、略過草稿與核准、快速切圖與換序、同鍵命中、過期、撤銷及重試。
- [x] 3.6 在 `App.tsx`、`ModelPanel.tsx` 接明確啟用、取消與重試。測前景優先且切換模型後無舊結果，所有預取均未呼叫 apply（AI-3b）。
  - AI-3b：Vitest ModelPanel、modelPrefetch 13/13，tsc 與 pytest 模型、配方、外掛、遮罩 252/252。實測快速切圖、背景工作延遲、模型切換、取消、單張重試，預取無 apply；背景預覽與人工快取隔離，服務拒絕套用、replace 及過期模型／審核版本。
- [x] 3.7 在 `web/e2e/local-service.spec.ts` 加 `candidate review`，離線 Python 回傳兩框，測只存一框、重開仍能查兩候選及自動預覽不寫入。執行 `npm --prefix web run e2e -- local-service.spec.ts -g 'candidate review|custom Python batch|whole-dataset Python|whole-image classifier'`（AI-1a、AI-2a、AI-3b）。
  - npm --prefix web run e2e -- local-service.spec.ts -g 'candidate review|custom Python batch|whole-dataset Python|whole-image classifier' 4/4。唯讀預取零 apply，人工只採納第二框並對應 scratch，人工框原樣保留，重啟可查兩筆原始候選，原圖、審核未變。
