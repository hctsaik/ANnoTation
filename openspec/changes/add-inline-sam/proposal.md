# 在工作台用 SAM 提示建立和修正遮罩

## Why

使用者想在標註當下用框或正負點取得遮罩，能修正不合意的結果，只有進階需求才切換到 Segmentation。現有整張圖交接與模型推論是兩種不同能力。

## What Changes

- 按實際能力提供框選、點選與反覆修正。保留原生 Segmentation 交接。
- 先顯示候選，明確接受才改草稿。無效點、失敗、取消與過期回覆不覆蓋既有編輯。
- 用隔離 NativeApp 和真實模型驗證，測試替身僅用於日常回歸。

## Capabilities

### New Capabilities

- `inline-sam`: 在工作台用 SAM 提示建立和修正遮罩。

### Modified Capabilities

無。這是 Annotation 首批 OpenSpec，既有功能以回歸情境描述。

## Impact

P1，依賴 add-mask-editing。使用已授權的 NativeApp provider 或相容的本機 SegVision 後端。外部依賴分開驗證，不要求把權重或其他專案複製到儲存庫。
