# 可靠地開啟、編輯及保存本機標註

## Why

資料夾授權、改圖、離開保護與文件順序會被所有工具共用。目前手動路徑可能在受管環境被拒，矩形併回文件可能移動其他圖形，手動儲存也需要偵測外部修改。

## What Changes

- 先讓使用者選資料夾就能工作，取消或授權失效時仍可回到原工作。
- 將影像、標註版本與草稿分開追蹤，拒絕過期寫入，區分載入中與未儲存。
- 統一矩形與後續圖形的識別、座標、保存與復原規則。

## Capabilities

### New Capabilities

- `workspace-foundation`: 可靠地開啟、編輯及保存本機標註。

### Modified Capabilities

無。這是 Annotation 首批 OpenSpec，既有功能以回歸情境描述。

## Impact

P0，先依 `add-workflow-validation` 第 1 組記錄基準，無前置產品變更。涉及 React 工作台、原有 HTTP 服務、NativeApp 關閉握手與 LabelMe 回存。保留原路由和既有非 React 呼叫。沒有新增圖形工具。
