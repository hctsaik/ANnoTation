# 以人工判讀處理標註品質提示

## Why

資料科學家需要知道哪張圖可能漏標、重複標註或類別不一致，並能看見證據。自動修正會把模型的猜測混進人工標註，尤其不應把低分、漏檢或未推論誤認為正常樣本。

## What Changes

- 於工作台提供可取消的唯讀檢查、原因與物件定位。基本幾何檢查無須模型。
- 可選用固定的模型推論批次、LV 相似影像及已明確啟用的檢查外掛。可忽略特定版本的提示，或明確轉為待確認。

## Capabilities

### New Capabilities

- `quality-checks`：有版本與證據的標註品質提示及人工處理。

## Impact

依賴 `add-review-states` 的 work_revision 和 flag，幾何沿用 `add-shape-editing`。選用模型／外掛時分別依賴 `add-model-assistance` 與 `add-python-extensions`。使用既有 LV 配對資料，不要求 LV 同時執行。不恢復頂部審核或分析頁，不自動改框或啟動訓練。
