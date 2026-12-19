# 同張批改與跨圖複製

## Why

同一張影像常有多個需要一起改類別的物件，相鄰工件的瑕疵區域也可能相似。目前畫布只有單一選取索引，切圖後畫布元件會重建，無法帶著一組標註到下一張微調。

## What Changes

- P0 在畫布及物件清單共用多選狀態，支援批次改類別、平移、刪除、復原及重做。
- P0 整合既有隱藏與單獨顯示，補上類別鎖定與可見的選取數量。
- P0 在同一工作區跨圖複製矩形與一般多邊形，顯示貼上預覽與尺寸差異。P1/P2 依形狀工具的可用性補齊其他向量圖形。

## Capabilities

### New Capabilities

- `batch-labeling` — 安全地多選、一次編輯，並將指定物件帶到另一張影像供人工確認。

### Modified Capabilities

無。

## Impact

依賴 `add-workspace-foundation`、`add-workbench-controls` 至 3.1 及 `add-shape-editing` 第 1–3 組。P0 不依賴 `add-mask-editing`，兩者可先後任意執行。沿用現行儲存 API、單圖文件歷程及 LabelMe sidecar。剪貼內容留在本工作區記憶體，無新增持久化格式。整個資料夾的自動複製、跨專案搬移、AI 批次預測及遮罩複製不在此範圍。
