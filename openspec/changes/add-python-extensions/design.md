# Python 擴充 v1

## Context

先讀 `annotation_web/service.py` 的 `store_python_script`、`_configured_python`、`check_model_setup`，以及 `annotation_web/prelabel.py` 的 `predict_with_python`、`python_interpreter`。既有 `provider=python` 使用 `--image`、stdout JSON 與 `trust_local_script`。新介面由使用者選擇「加入擴充」，不猜測、不改寫舊腳本。

## Goals / Non-Goals

目標為單檔外掛、無 React 修改、每個外掛可選不同 Python 環境。v1 不提供套件市場、自動安裝相依、網路下載或任意目錄掃描。參數只接受純資料。分開程序可隔離相依與故障，**無法限制受信任腳本的作業系統權限**。

## Decisions

### EXT-1 先讀宣告，再決定是否執行

以一個 UTF-8 `.py` 檔完成最小擴充。下例是給未來實作者的介面樣本。

```python
PLUGIN = {"api_version": 1, "id": "demo.bright", "version": "1.0",
          "name": "亮度", "kind": "enhance",
          "parameters": {"offset": {"type": "integer", "min": -50,
                                    "max": 50, "step": 1, "default": 10}}}

def enhance(image, offset=10):
    return image.point(lambda v: max(0, min(255, v + offset)))
```

- 使用既有 `POST /api/models/python` 匯入單檔。選本機擴充資料夾時以 `pickDirectory` 和 `resolve_directory(..., require_grant=True)` 選定根目錄，僅列該層一般 `.py` 檔，不跟隨符號連結，不掃影像資料夾。NativeApp 只傳 `folder_grant_id`，列出的檔案由後端產生短期 `source_id`。兩條路徑都借用現有 256 KiB、UTF-8、雜湊保存檢查。只複製使用者選定且明確加入的檔案。相依由使用者安裝在指定環境。
- `POST /api/extensions/discover` 僅列檔；`POST /api/extensions/register` 接受 `{script_ref|source_id,python_path?}` 二選一。限單一模組頂層字面常數 `PLUGIN`，用受限 AST 讀取，禁匯入、呼叫和求值表達式。驗證同名頂層同步函式及參數相容，回傳 `{extension_id,digest,manifest,environment_label}`。以應用資料目錄中的登錄表保存選定的腳本副本識別碼和直譯器路徑。相同 id 與 digest 冪等。內容不同必須確認更新，原配方不得自動改用新版。
- `GET /api/extensions` 回傳登錄資訊，不含絕對路徑、授權或原始碼；`POST /api/extensions/remove` 只解除登錄與執行許可，不刪使用者原檔。所有路由沿用 `make_handler` 的本機工作階段授權。
- 必填 `api_version=1`、`id`（英數字開頭，允許 `._-`，最多 64 字元）、`name`、`version`、`kind=enhance|predict|inspect`、`parameters`。空參數用 `{}`；`predict` 另需 `task=detection|classification`。至多 32 個參數，名稱為有效 Python 識別字，排除 `image`、`annotation`。支援 `integer/number`（min、max、正 step）、`boolean`、`enum`（非空相異字串 choices）。每項都有合法 default；拒絕未知欄位、缺值、非有限數與型別混用。UI 及後端都驗證範圍和步進。

### EXT-2 信任與試跑

1. 顯示名稱、作者宣告版本、指紋、環境及本機權限。勾選後以 `POST /api/extensions/authorize` 傳 `{extension_id,digest,trust_local_script:true}`。後端比對檔案並綁定目前工作階段、擴充 id、檔案 SHA-256 與直譯器身份，回傳短期 `permit_id`。UI 僅保存在記憶體；重啟、切換環境、移除、更新、撤銷即失效。後端每次執行都重查，未授權 403、版本衝突 409。直譯器保留虛擬環境啟動器原始路徑，檢查檔案身份；不接受啟動參數字串。
2. 工作台試跑統一用 `POST /api/manifests/{manifest_id}/items/{item_id}/extensions/preview`，傳 `{extension_id,digest,permit_id,params,revision}`，由服務依授權項目讀圖及已存標註，拒絕任意路徑與過期版本。試跑唯讀，回傳 `{kind,revision,result}`，只在相同影像與版本顯示。強化預覽用受授權的暫存 PNG 識別碼取得影像。正式強化、模型預覽、品質檢查共用同一執行器，試跑結果無法拿去套用。
3. 專用 runner 以選定直譯器、參數陣列、`shell=False` 啟動新程序。提供暫存副本與 JSON 參數，移除主機授權憑證等無關環境變數。工作目錄為每次獨立的暫存目錄，結果限指定檔案，檢查一般檔案、大小與影像尺寸再讀取。沿用執行上限 60 秒、stdout/stderr 各 512 KiB，結果 JSON ≤ 4 MiB。取消、超時、例外時終止程序與清除暫存。通過驗證的預覽才移至獨立快取，關閉或 15 分鐘到期清除。錯誤回應含可採取的動作，不回傳絕對路徑或完整 stderr。

### EXT-3 函式及結果契約

輸入是 `oriented_prediction_image` 轉正後的獨立 Pillow RGB 影像。宿主以參數名稱傳值，不傳原圖路徑。執行器的回傳檔案格式與 Python 作者介面分開，作者不需撰寫命令列解析器。

| kind | 唯一入口 | Python 回傳值與檢查 |
|---|---|---|
| enhance | `enhance(image, **params)` | 同尺寸 Pillow RGB 或 L，L 轉 RGB。不得變動座標、旋轉或裁切。以無損 PNG 暫存。 |
| predict | `predict(image, **params)` | 偵測為 `{"predictions":[{"label":"scratch","score":0.55,"shape_type":"rectangle","points":[[1,2],[8,9]]}]}`，分類為 `{"classification":{"label":"OK","score":0.98}}`。重用既有驗證器，空陣列或空分類有效。候選下限與完整性可另附 `candidate_floor`、`coverage`，未提供為 null、unknown。其餘擴充格式見 `add-model-assistance`。 |
| inspect | `inspect(image, annotation, **params)` | 輸入已存 LabelMe 文件副本。回傳 `{"issues":[{"code":"tiny","severity":"warning","message":"框太小","shape_index":0}]}`。severity 限 info、warning、error。可省略零起算的 shape_index 表示整張；索引越界、空訊息、超過 500 項均拒絕。 |

## Risks / Trade-offs

初版每次使用獨立程序，重模型重載可能較慢。先量測啟動與推論分段耗時，再考慮常駐 worker。外掛只能承諾保留幾何；相同尺寸的鏡像等無法由尺寸偵測，範例與作者說明須明示。移除外掛時保留既有配方設定並顯示缺少步驟，禁止無聲略過。
