# 在原圖座標精修並無損保存像素遮罩

## Why

使用者需要直接在 Annotation 補塗或擦除像素。現行 Segmentation 交接回傳多邊形，對有孔洞或分離區域的遮罩，單靠輪廓不足以保證逐像素一致。

## What Changes

- 提供每一物件獨立的遮罩、筆刷、橡皮擦與復原。
- 新增裁切遮罩的驗證與 LabelMe mask 轉換，明確處理不支援的輸出格式。
- 讓後續 SAM、模型建議共用同一種像素表示。

## Capabilities

### New Capabilities

- `mask-editing`: 在原圖座標精修並無損保存像素遮罩。

### Modified Capabilities

無。這是 Annotation 首批 OpenSpec，既有功能以回歸情境描述。

## Impact

P0 手動編輯，依賴 add-workspace-foundation、add-shape-editing 的 P0 選取及幾何能力。涉及畫布、Python 編解碼、回存與匯出預檢。模型推論由 add-inline-sam 負責。
