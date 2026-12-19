# 在工作台直接編輯 LabelMe 圖形

## Why

目前 `AnnotationCanvas` 只把矩形轉為可編輯的 `Box`。多邊形雖有線條卻不能修頂點，單點不顯示，圓會被畫成一條線。使用者為了修一處輪廓就得切換到外部工具。

## What Changes

- P0 讓既有與新建多邊形都能選取、閉合、改點、移動、改類別、刪除、復原及保存。
- P1 在同一工具列補旋轉框與物件屬性。P2 再補點、線、圓。尚未支援的圖形以唯讀方式保留。
- 不改模型推論、遮罩格式或外部工具啟動方式。此變更不涵蓋資料格式批次轉換。

## Capabilities

### New Capabilities

- `shape-editing` — 在原圖座標上建立、修改並安全保存多種幾何形狀。

### Modified Capabilities

無。

## Impact

依賴 `add-workspace-foundation` 的編輯文件、歷程、儲存，以及 `add-workbench-controls` 的共用指令與向量圖層（至任務 3.1）。修改 React 畫布與物件清單、Python 的 `save_annotation` 驗證和消費物件索引的 Segmentation 交接。沿用現有 LabelMe JSON 寫入路徑，無資料遷移。
