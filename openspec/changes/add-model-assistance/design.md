# 預測、確認與寫入的界線

## Context

沿用 `annotation_web/prelabel.py` 的 `ModelPreview`、`PreviewItem`、`ImageRevision`，`service.py` 的 `preview_model`、`apply_model` 和 `_apply_model_item`，及 `web/src/modelPreview.ts` 與 `ModelPanel.tsx`。目前預覽每批最多 100 張、4 MiB、15 分鐘、同時 12 份；現有偵測驗證器會把分數四捨五入到小數點後四位。完整候選必須在捨入和顯示篩選之前保留。

## Goals / Non-Goals

不離開畫布即可挑選建議。模型資料可以獨立用於分析，只有合法且明確確認的預覽可以寫入。v1 不做訓練、雲端推論或逕自修改警報設定。保留舊版整批套用，背景預取不得呼叫直接寫檔的 `run_yolo` 或既有 `runDataset`。

## Decisions

### AI-1 一次推論，兩種生命週期

沿用 `POST /api/manifests/{manifest_id}/prelabel/preview`。為原請求加可選 `candidate_floor` 與 `iou`（皆 0～1，接受邊界），以及 `inference_recipe`。既有 `confidence` 是建議顯示門檻。未指定收集下限時沿用 confidence，若指定則不能高於 confidence。模型先以上述下限推論並驗證。將有效候選保留，再依 confidence 生成可勾選的建議。原始 score 用於所有比較，百分比只用於顯示。IoU 只對支援 NMS 的來源開放，不得假裝任意腳本支援。明示「收集下限」「建議顯示門檻」「警報規則」三者不同。

在 `annotation_web/prediction_runs.py` 提供 `list_runs(manifest_id,item_ids,model_id=None)`；`web/src/modelPreview.ts` 同名型別。每批每個項目產生一筆 `PredictionRun`，主鍵為 (manifest_id, run_id, item_id)。以下是合法範例，摘要值只作示意。

```json
{"run_id":"r1","manifest_id":"m1","item_id":"i1","image_revision":"img1",
 "model_id":"detector","model_digest":"sha256-of-model","recipe_digest":null,
 "task":"detection","candidate_floor":0.25,"coverage":"complete","status":"ready",
 "label_map":{"defect":"scratch"},"created_at":"2026-01-01T00:00:00Z",
 "candidates":[{"candidate_id":"c1","label":"defect","score":0.55,
                "shape_type":"rectangle","points":[[10,20],[40,60]]}]}
```

- 同一次推論操作共用服務端產生的 run_id；單一批次一個 ID。整資料夾分批時，服務建立 run_id 並將其綁定 manifest、模型及選項摘要，後續批次需持有同一工作階段的續批識別碼。不得覆寫同次結果；重試失敗項目建立新 run。儲存所用 provider、選項摘要、IoU、分數下限與模型版本。model_digest 取實際權重或腳本內容 SHA-256。外部未可驗證的依賴需標為未知，禁止以路徑當識別碼或宣稱完整可重現。
- `ready` 至少一個有效候選，`empty` 確實執行但候選為空，`skipped` 未執行，`error` 推論失敗。此狀態獨立於只顯示高分的 PreviewItem，後者仍保留既有替換空結果的特殊處理。分類候選僅 label、score、candidate_id。原始類別永遠保留；已確認的 `label_map` 單獨寫入，未對應的 key 缺省，null 表示明確忽略。跨類別比較遇到未對齊項目需顯示限制。
- `candidate_floor` 為含下限的實際可用最低分，未知為 null。 `coverage` 為 complete、partial 或 unknown。只有來源明確保證所有適用類別、與警報一致的後處理及可用下限，且沒有額外截斷時才能為 complete；額外類別篩除、top-K、NMS 與生產條件不同等為 partial。舊腳本未宣告時為 unknown。服務如自行按下限過濾，最終下限為已知來源下限與請求下限較高者。未知不可用請求值冒充。失敗、略過及 demo 不得提供完整覆蓋證據。
- 紀錄由服務保存在應用 `data_dir`，與圖片資料夾隔離。模型面板提供列出及確認刪除指定 run 的功能，僅影響分析紀錄。候選不可含許可、絕對路徑或原圖。超過原有上限時以單圖 error 結束，不截斷成完整結果。寫入失敗明確提示該項無歷史紀錄。分析紀錄可於重啟後讀取，不能取代過期 preview_id。demo 不持久化。

下列路徑相對於 `/api/manifests/{manifest_id}`，均須通過現有本機 session 授權。批次清單只回摘要，按需載入明細。

| 請求 | 回應及保護 |
|---|---|
| `POST prelabel/preview` | 原預覽加 `run_id` 與工作階段限定的 `continuation_id`。下一批傳同一 continuation_id，模型或參數不同回 409。 |
| `GET prediction-runs` | `{runs:[{run_id,created_at,model_id,task,item_count}]}`，依時間新到舊。 |
| `GET prediction-runs/{run_id}/items/{item_id}` | 該 manifest 下單張 PredictionRun；跨資料集或刪除後回 404。 |
| `PUT prediction-runs/{run_id}/label-map` | `{label_map}` 只接受該批來源類別與合法目標或 null，供人工對應尚未採納的建議。只更新對應表，保留原始候選；清除依舊映射建立的品質結果。 |
| `POST prediction-runs/{run_id}/remove` | 明確傳 `{confirm:true}` 才移除該批，撤銷續批權與相關預覽。 |

### AI-2 使用者採納的最小單位

- 預覽回應的每個可寫建議附不透明 `candidate_id`，只在該批該圖有效。建議與已存物件分層，列表同步顯示分數、類別、映射、勾選狀態及形狀標記。以線型、文字和顏色共同區隔。逐項接受、拒絕、復原決定、全部接受、全部拒絕均先改暫存選擇。新逐項模式預設未選，確認時先顯示實際圖數和物件數。刪除建議不得刪除人工圖形。
- `POST .../prelabel/apply` 在既有 `item_ids,label_map,preview_id` 外可加 `selected_candidate_ids:{item_id:[candidate_id,...]}`。有傳時必須完整覆蓋 item_ids，拒絕重複、跨圖、過期、未知 ID 和用戶端自帶幾何。依 server 預覽資料重建，顯式空集合或全部映射為 null 時跳過該圖，**不可清空舊標註**。未傳時保持舊 API，含既有明確確認的空結果覆蓋行為。分類每張至多一筆，不能追加。採納結果保留原始 score 與 `annotation_source` 的既有欄位，另記 run_id、candidate_id、model_digest、recipe_digest。分類來源存入該圖的模型紀錄，保留原有分類 flags 及幾何。
- 套用前仍檢查 dirty、唯讀、demo、時效、manifest、影像和 sidecar 的 revision、review digest 及分類變更。預設 skip，append 按原規則去重。replace 必須顯示原圖形數及確認，已核准項目另需明確納入、再次確認及備份後重新待審。部分勾選有意義時只寫該集合。套用後 preview 失效，逐圖顯示成功、略過、失敗，失敗可重新預覽。

### AI-3 模型種類、外掛與預取

- 新增 `provider=extension`，透過 `{extension_id,digest,permit_id,params}` 呼叫已授權的 `kind=predict` 函式。舊 YOLO、PyTorch、Python CLI 保持相容。偵測支持矩形、多邊形，以及 `shape_type:"mask"` 和 `mask_patch`（共用 `add-mask-editing` 的 MaskPatch 及其保存轉換）。可另回傳 `heatmap:{png_base64}`，限原圖同尺寸 8-bit 灰階 PNG，0～255 表示強度。熱圖可切換、調透明度，沒有 candidate_id，不參與套用或警報判斷。影像類資料走驗證過的暫存檔，HTTP 預覽用授權識別碼，不放進 stdout。驗證尺寸、解碼容量與形狀邊界，無效則整張失敗。遮罩或熱圖後端尚未具備時明確標示不支援。
- 預設關閉自動推論及預取。明確啟用後，依目前篩選順序先處理當前圖，接著最多預取 5 張，每次最多 1 個推論中工作。只容許唯讀預覽，不允許自動 replace。預取不納入已核准或有草稿影像。前景操作優先，保留前景預覽，背景快取不足時先清自己的資料。工作鍵包含 manifest、item、image_revision、標註／審核版本、模型摘要、完整參數、配方 digest、篩選世代與授權。換圖時僅命中同鍵結果。重啟、撤銷信任、換模型、換資料夾、關閉開關或失去許可時取消後續，已返回的過期結果不可出現或套用。

## Risks / Trade-offs

預取會消耗記憶體和 GPU。提供取消、單張重試及降回手動。固定測試以離線腳本、假時鐘和記錄輸入的 predictor 完成，真正 YOLO 是額外驗收，無模型時記錄未執行原因。顯示門檻不應影響既有 run 的候選完整性。
