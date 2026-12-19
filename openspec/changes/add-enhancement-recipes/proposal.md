# 可重現的影像強化配方

## Why

工作台目前的 `C` 只切換固定對比與飽和度。檢查低對比瑕疵時，需要對同一批圖片反覆套用處理步驟，也需要知道模型實際吃到哪一版影像。

## What Changes

- 工作台提供可調、可排序和可保存的強化流程，支援原圖、強化與同步比較。
- 將顯示配方與推論配方分開選擇。原始檔不動，所有標註仍以轉正後的原圖像素表示。
- 內建濾鏡可獨立使用，已授權 Python 強化步驟沿用 `add-python-extensions`。

## Capabilities

### New Capabilities

- `enhancement-recipes` — 配方編輯與保存、畫布預覽及獨立的推論前處理。

### Modified Capabilities

無。

## Impact

前置為 `add-workspace-foundation`，自訂步驟另需 `add-python-extensions`。涉及畫布、工作台側欄、服務端圖片處理與模型預覽入口。外部工具的既有工作副本、匯出影像與 Segmentation 傳送契約維持原狀。
