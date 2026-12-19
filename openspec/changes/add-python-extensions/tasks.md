# Python 擴充交付順序

先完成 `add-workspace-foundation` 中的授權與 revision 契約。逐項執行，先讀同編號情境，先加入對應測試再實作。下列新檔案由首個引用它的任務建立。命令在 repo 根目錄執行。

## 1. 靜態登錄

驗證用 `python -m pytest tests/test_python_extensions.py -q`。

- [x] 1.1 在 `annotation_web/extensions.py` 建 `read_manifest`，測 `tests/test_python_extensions.py` 的頂層標記、動態宣告與不支援版本均未執行腳本（EXT-1a、EXT-1b）。
  - EXT-1a、1b　先重現缺少模組。pytest tests/test_python_extensions.py 19/19，頂層寫檔及不存在的 import 未執行，動態、重複、巢狀、不同步、參數不符、非法版本與編碼均拒絕。
- [x] 1.2 在同檔建 `validate_params`，用設計中的亮度及布林、選項、小數測群確認預設值與輸入同規則，布林不得冒充整數（EXT-1c）。
  - EXT-1c　先重現 15 個失敗。pytest 34/34。宣告預設值及試跑輸入共用規則；0.3 適用 0.1 步進、0.35 拒絕，超範圍、未知欄位、布林冒充整數、非有限數字及重複選項都拒絕。
- [x] 1.3 在 `annotation_web/service.py` 加 `discover_extensions` 與 `register_extension`，重用 `resolve_directory` 與腳本副本機制，測原生授權、連結、過期 source_id 與重複 id（EXT-1a、EXT-1b、EXT-1c）。
  - EXT-1a–1c　先重現缺少探索與登錄方法。pytest 36/36。模擬 NativeApp 授權撤銷、短期識別過期、選取後被換成連結均拒絕。列目錄不複製，加入才複製單檔，重複加入冪等，內容變更須確認；原檔不變。
- [x] 1.4 在 `annotation_web/server.py` 接 discover、register、list、remove，測無 session 被拒，刪除登錄不刪原檔，重啟只還原靜態資訊（EXT-1a、EXT-1c）。
  - EXT-1a、1c　先確認探索 API 404。pytest 全組 37/37。HTTP 以兩個 handler 及重啟服務驗證四條路由 401、跨工作階段拒絕取得來源、僅還原靜態資料、移除後舊清單同步消失，原檔位元組一致且頂層標記不存在。

## 2. 執行與驗證

依賴第 1 組。驗證用 `python -m pytest tests/test_python_extensions.py tests/test_annotation_model_preview.py -q`。

- [x] 2.1 在 `extensions.py` 實作 session 許可表、撤銷與每次執行前的指紋比對，接 server 的 authorize 路由。測替換腳本、撤銷與直譯器切換均不能沿用許可（EXT-2a）。
  - EXT-2a　先重現缺少許可方法和授權路由。pytest 39/39。未信任、逾時、跨 session、服務重啟、撤銷或移除重加均不可用；已存腳本被替換、digest 不符、直譯器連結重建回 409。重授權保留所選虛擬環境啟動器路徑，清單沒有許可。
- [x] 2.2 在 `annotation_web/extension_runner.py` 建獨立 worker 與暫存協定，使用 `prelabel.py` 的 timeout/程序清理原則。測取消、短逾時、超量輸出、缺套件後重試（EXT-2b）。
  - EXT-2b　先重現缺少執行器。pytest 46/46，真實獨立 Python 程序測執行中取消、短逾時、stdout/stderr 各超出 512 KiB、缺套件及例外，六種失敗後均可重試，工作目錄清空、原像素未動、主機憑證未傳入。另拒絕超量 JSON 和連結輸出。
- [x] 2.3 在 `extensions.py` 驗證三類結果，為 `inspect` 限定已存副本和圖形索引；測 RGB、L、尺寸變更、無效 score 與索引（EXT-3a、EXT-3b）。
  - EXT-3a、3b　先重現缺少 execute。pytest 57/57，獨立程序驗證 32×24 的 L、RGB 和已存標註副本，原資料未動。尺寸錯誤、分數 1.2、任務不符、索引越界、空訊息、錯誤層級及 501 筆均拒絕並指出欄位。
- [x] 2.4 在 `service.py` 與 `server.py` 接唯讀試跑路由，測換圖、過期 revision、暫存預覽失效且不能經 prelabel/apply 寫入（EXT-2a、EXT-3a）。
  - EXT-2a、3a　先重現試跑路由 404。32×24 RGB 圖透過 HTTP 讀回亮度 +10 正確像素，其他項目、過期版本、傳路徑、缺授權、不同工作階段均拒絕。關閉及 901 秒後不可讀，試跑 ID 無法套用，來源未變。pytest 外掛 58/58，合併舊模型預覽 104/104 含 Torch。

## 3. 在工作台加入外掛

依賴第 2 組。驗證用 `npm --prefix web test -- src/ExtensionPanel.test.tsx`，最後跑 `npm --prefix web run e2e -- local-service.spec.ts -g 'extension v1|onboards a model|custom Python batch'`。

- [x] 3.1 在 `web/src/api.ts` 與新 `web/src/ExtensionPanel.tsx` 接單檔匯入、`host.ts` 目錄選擇、登錄與移除。從 `App.tsx` 的工作台設定進入，測取消與重新授權（EXT-1a、EXT-1b）。
  - EXT-1a、1b　先重現缺少面板。工作台設定加入 Python 擴充，沿用目錄選擇器，NativeApp 只傳 grant。Vitest 2/2，涵蓋取消、拒絕裸路徑、重新授權、需主動選檔、單檔更新確認與解除登錄。清除未用測試匯入後 tsc 通過。
- [x] 3.2 在 `web/src/ExtensionParameters.tsx` 將四類參數轉為具標籤欄位，回報欄位錯誤。以 `ExtensionPanel.test.tsx` 測鍵盤編輯不觸發畫布快捷鍵（EXT-1c）。
  - EXT-1c　先重現找不到 offset。Vitest 3/3、tsc 通過。實際鍵盤輸入驗證整數範圍、小數步進、Tab、空格切換布林及選項，欄位錯誤可見且修正後清除，未觸發畫布命令。
- [x] 3.3 在 `ExtensionPanel.tsx` 加執行環境、明確信任、單張試跑與重試，測重開後須重新授權、過期回應不覆蓋新圖（EXT-2a、EXT-2b）。
  - EXT-2a、2b　先重現缺少 authorize。Vitest 5/5，修正選取直譯器回傳型別後 tsc 通過。明確信任才可試跑，失敗可重試；切圖後延遲回傳不顯示。授權只放記憶體，重開或改直譯器後停用試跑。
- [x] 3.4 在 `web/src/samples/` 新增 `enhance_v1.py`、`predict_v1.py`、`inspect_v1.py` 與下載入口。於 `web/e2e/local-service.spec.ts` 新增 `extension v1` 測試，以離線測試圖逐一試跑並比較原圖和 JSON 雜湊，重跑舊 adapter 案例（EXT-3a、EXT-3b、EXT-3c）。
  - EXT-3a–3c　先修正測試進入資料集步驟，再重現缺下載連結。下載三個單檔後以真實 Chromium＋本機服務執行：32×24 原像素 (10,30,80) → (20,40,90)、scratch 0.55、提示原圖形 0。每步 PNG 與 JSON SHA-256 相同，重開三者均無授權。指定 E2E 3/3，含舊腳本入門及批次；ExtensionPanel 和 App 217/217、tsc 通過。
