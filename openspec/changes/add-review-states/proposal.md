# 分辨未標註、負樣本與已驗證資料

## Why

只有空白圖形無法判斷使用者是否檢查過這張圖。現有三種審核狀態與負樣本版本記錄可沿用，但工作台仍須分清「檢查過且正常」、「已驗證的負樣本」及「明確排除」。

## What Changes

- 在標注工作台提供六種互斥工作狀態、原因、篩選和核驗後前進。保留原本分類欄位、審核 API 和既有側車檔。
- 人工判定須對應正確影像及標註版本。匯出預覽、真正輸出的名單與排除原因共用同一判定。

## Capabilities

### New Capabilities

- `review-states`：本機影像工作狀態、人工決策與訓練資料資格。

## Impact

依賴 `add-workspace-foundation` 的版本與讀寫保護，以及 `add-workbench-controls` 的鍵盤命令入口。修改範圍為 React 工作台、Python service、既有審核側車與 React 匯出規劃。不新增頂部審核入口，不變更外部任務、多人權限、訓練程式或 Streamlit 本身。
