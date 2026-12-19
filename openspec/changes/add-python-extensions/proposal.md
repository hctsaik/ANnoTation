# 讓使用者以單一 Python 檔擴充 Annotation

## Why

現有 `--image` 腳本已能回傳物件或分類，卻無法共用同一套設定介面做影像強化與檢查。希望作者只需提供一個函式與參數說明，即可在隔離的測試影像上試跑，不必修改 React。

## What Changes

- 新增可選的 v1 函式介面、靜態檢查、自動參數表單、個別直譯器與試跑結果。保留現有模型和命令列腳本。
- 明確區分「已加入」「已允許執行」「試跑成功」。選取資料夾、讀取設定或重啟不會觸發 Python。
- 提供三個可下載、可離線測試的單檔範例。工作台正式套用由各消費端規格負責。

## Capabilities

### New Capabilities

- `python-extensions` — 本機可信任 Python 擴充的登錄、參數、執行與驗證。

### Modified Capabilities

無。

## Impact

前置為 `add-workspace-foundation` 的資料夾授權、影像版本與原圖座標。影響本機 Python HTTP 服務、工作台設定、範例與測試。不變更標註檔格式，不主動載入使用者程式碼。
