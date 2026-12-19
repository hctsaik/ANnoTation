# 可重現的日常標註與模型接入驗收

## Why

驗收需要量出標註者能否獨立完成工作、是否更快、是否損失資料，以及開發者能否快速接入自己的演算法。僅通過元件測試無法回答這些問題。

## What Changes

- 先固定實作前的資料與基準，再以同一套流程量測完整版本。
- 量測 LabelMe 替代率、操作次數、換圖延遲、接入時間、人工時間與品質。
- 分開記錄瀏覽器、真實 NativeApp、真實模型及人工測試證據，明列未驗證項目。

## Capabilities

### New Capabilities

- `workflow-validation`: 可重現的日常標註與模型接入驗收。

### Modified Capabilities

無。這是 Annotation 首批 OpenSpec，既有功能以回歸情境描述。

## Impact

第 1 組在改功能前執行，其他組待對應功能完成。只使用隔離資料和測試環境，不自動更新正式 App、不引入遠端追蹤。
