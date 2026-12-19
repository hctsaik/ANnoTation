# 在工作台逐一確認 AI 建議並保留候選資料

## Why

現有模型面板已能使用 YOLO、PyTorch 分類器及 Python 腳本，先預覽、對應類別再按影像套用。使用者還需要只保留其中幾個物件，並能回頭找出未達警報門檻的候選。只保存已接受的標註無法回答模型當時預測了什麼。

## What Changes

- 支援逐物件採納／拒絕、整張確認、遮罩及唯讀熱圖。使用者可選擇預先推論後續影像，背景操作永不寫入標註。
- 記錄實際模型、輸入配方、分數下限、完整度及原始候選，供品質檢查與困難樣本佇列使用。
- 保留既有工作階段驗證、整批確認、預覽時效、替換備份與已審核保護。

## Capabilities

### New Capabilities

- `model-assistance` — 可溯源的模型候選、逐物件採納、按需背景預測與安全套用。

### Modified Capabilities

無。

## Impact

基礎依賴 `add-workspace-foundation`。外掛、配方和遮罩分別依賴 `add-python-extensions`、`add-enhancement-recipes`、`add-mask-editing`。涉及既有 preview/apply API、服務端應用資料、模型面板與畫布。此變更不修改生產警報或自動訓練。
