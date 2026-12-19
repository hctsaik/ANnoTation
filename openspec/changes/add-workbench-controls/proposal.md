# 以畫布為主的版面、鍵盤與快速換圖

## Why

標註者在畫布、搜尋框、類別及影像佇列之間移動時，方向鍵的作用不易預測。縮放小圖時文字和框線的清晰度也需要分開驗收。

## What Changes

- 保留常用快捷鍵，集中處理焦點、手勢優先順序、說明與自訂按鍵。
- 讓左右欄分開收合，常用操作留在第一層，外部工具放入單一選單。
- 在不同像素密度下驗證原圖、標籤、框線與游標一致，加入有界的下一張預載。

## Capabilities

### New Capabilities

- `workbench-controls`: 以畫布為主的版面、鍵盤與快速換圖。

### Modified Capabilities

無。這是 Annotation 首批 OpenSpec，既有功能以回歸情境描述。

## Impact

P0，依賴 add-workspace-foundation。調整現有工作台與設定，不重開隱藏導覽，不變更現有外部編輯器或模型執行方式。
