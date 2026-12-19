# 強化配方與座標

## Context

`web/src/AnnotationCanvas.tsx` 的 `makeEnhancedImage`、`onContrastShortcut` 和 `paint` 已能以固定值預覽；`annotation_web/service.py` 的 `_model_preview_item` 已用 `oriented_prediction_image` 校正方向。基於這兩處整合，避免另外實作一套影像座標或模型管線。

## Goals / Non-Goals

原圖永遠可回復，顯示、推論分別選擇，標註和輸出維持原圖座標。v1 只做同尺寸、保留幾何的像素轉換。裁切、縮放、旋轉、鏡射及覆寫原圖均不支援。

## Decisions

### ENH-1 可重現步驟

服務層 `annotation_web/enhancement.py` 提供 `validate_recipe` 與 `apply_recipe`，預覽及推論共用。輸入先轉正、再以 8-bit RGB 處理；非 8-bit 原圖在介面註明預覽轉換，使用者仍能查看原圖。每步檢查寬高及型別。原圖模式及未選擇推論配方時不新增任何像素轉換。

| 內建 op | 參數範圍、預設與演算法 |
|---|---|
| brightness | offset 整數 −100～100，預設 0。各通道加 offset 後截到 0～255。 |
| contrast、sharpness、saturation | factor 0～4，步進 0.1，預設 1。分別使用 Pillow Contrast、Sharpness、Color。 |
| gamma | gamma 0.1～3，步進 0.1，預設 1。通道值為 round(255 × (v/255)^gamma)。 |
| grayscale、equalize、invert、edges | 無參數。分別使用 Pillow 灰階、亮度直方圖均衡、RGB 反相、灰階 FIND_EDGES。灰階結果轉回 RGB。 |
| gaussian | radius 0～10，步進 0.5，預設 1。Pillow GaussianBlur。 |
| clahe | clip_limit 1～8，步進 0.5，預設 2。OpenCV 對 Lab 亮度通道作 8×8 分區 CLAHE。缺少 OpenCV 時停用並提示相依。 |
| python | 引用 `kind=enhance` 外掛及固定 digest。每次執行查許可，禁止由配方提供程式碼或路徑。 |

配方例，名稱只用於清單顯示，不參與演算法識別。

```json
{"schema":1,"name":"暗部檢查","steps":[
  {"op":"brightness","enabled":true,"params":{"offset":10}},
  {"op":"invert","enabled":true,"params":{}}
]}
```

最多 16 步。Python 步另帶 `extension_id`、`digest`，許可只隨本次請求傳送。後端展開預設值後，對 schema、演算法版本、依序啟用的步驟與雜湊做穩定 JSON 序列化並計算 SHA-256 得 `recipe_digest`。無啟用步驟視為原圖，digest 為 null。相同數值型別須先正規化。保存時保留關閉的步驟，編輯產生新版，不改動既有推論快照。

### ENH-2 工作台與持久性

- 在原有「輔助」提供「影像強化」，打開可收合的側欄。可拖曳或用上下按鈕重排、逐步開關、刪除、重設、另存與載入。保留 `C` 快捷鍵。未選配方時沿用原有 2.2 對比／1.8 飽和度顯示；選定後切換該顯示配方。原圖檢視維持目前唯讀語意。
- 以 `/api/manifests/{manifest_id}/enhancements` 的 GET 列出、POST 儲存。服務端在 `data_dir` 依 `_confidence_preferences_path` 同款穩定資料夾識別分區，使用獨立檔案、原子寫入及版本衝突檢查。保存 `recipe_id,version,recipe_digest` 和完整內容，不保存 session、許可或絕對路徑。重開同資料夾可恢復顯示選擇，推論一律預設原圖。
- `POST .../items/{item_id}/enhancements/preview` 傳 `{image_revision,recipe,permits}` 及請求序號，回傳 `{image_revision,recipe_digest,preview_id}` 與原序號；以同一 session 的 `GET .../items/{item_id}/enhancements/{preview_id}` 取 PNG。限制同時保留最近 3 張、每張最多 15 分鐘；取消、換圖及卸載時撤銷 Blob URL。滑桿防抖 150 ms，丟棄過期版本或序號回應，失敗顯示原圖與原因，允許重試。
- 左右比較共用縮放、平移和游標位置，左側原圖唯讀，右側沿用畫布工具。強化只替換背景，標籤、框與遮罩由原有圖層繪製。改參數不影響選取、撤銷紀錄及待存草稿。切回單圖後保留可見區中心。

### ENH-3 推論輸入

模型面板顯示「推論輸入」及目前選擇，預設原圖。選取已存配方才在既有 `prelabel/preview` 增加 `inference_recipe:{recipe_id,version,recipe_digest}` 和必要的暫時許可。服務端重新解析與核對配方，從轉正原圖產生暫存無損影像，傳給現有 predictor，結束後清除。回傳實際 digest 供 `add-model-assistance` 記錄。相依不存在或失去授權時停在失敗步驟，不得改用原圖繼續推論。顯示設定永遠不隱式改變模型輸入。

## Risks / Trade-offs

Python 處理可能超過互動等待時間。先顯示進度、允許取消與切圖，保留標註能力。測試以固定輸入驗證像素值，CLAHE 在可用環境另測，只缺相依的情境不可當成功處理。
