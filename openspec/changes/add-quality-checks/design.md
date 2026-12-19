# 品質規則與人工處理

## Context

目前 `AnnotationService._read_annotation` 的容錯結果可能看起來像空圖。檢查必須先辨別缺檔、損壞及無法讀取。使用授權 manifest 中指定項目的原始已儲存標註及 EXIF 校正後尺寸，不使用畫布縮放座標、強化影像或未套用的預覽當人工真值。

## Decisions

1. 新增 `POST /api/manifests/{manifestId}/quality/check`，輸入 `{item_ids,rules,params,run_id?,extension?}`。執行 inspect 時 `extension={extension_id,digest,permit_id,params}`，依 `add-python-extensions` 重驗許可，只傳已儲存文件的副本。每批 1–100 個不重複的本 manifest 項目 ID，依輸入順序回傳 `{items:[{item_id,work_revision,status,issues,unavailable_rules}]}`。`status` 為 complete、partial 或 error。檢查一張或目前篩選名單時先固定 ID，逐批進行，可取消後續批次。過期結果丟棄。損壞檔顯示讀取錯誤，不回報「未發現問題」。
2. `rules` 為 geometry、model、lv、extension 的非空子集，`params` 僅含 `min_side_px`（預設 3，正數）、`overlap_iou`（預設 0.90，0～1）與 `model_min_score`（模型比較時必填，0～1）。未知欄位或非法範圍回 400。每個 `issue` 含 `issue_id,code,severity,message,shape_indices[],evidence,dismissed`，索引從零起，對應原 annotation.shapes。定位時核對 work_revision，再透過 `EditorDocument.shapeIds` 取得編輯器 ID。有未存草稿時先處理草稿。證據只含必要的數值、候選 ID、相關 item ID 與理由，不回傳本機路徑。用規則版本、參數、manifest/item、work_revision、關聯影像版本、模型批次或外掛摘要、問題代碼及確定性證據產生 ID。同一圖片同一規則的不同問題不可互相覆蓋。
3. 內建幾何規則先支援合法兩點／四角矩形及多邊形。端點可在 [0,W] × [0,H]。非有限數、不合法矩形、越界、零面積及多邊形非相鄰邊自交分別說明。矩形任一邊 <3 原圖像素報 tiny。同類矩形 IoU ≥0.90 報 duplicate。不同類矩形 IoU ≥0.90 報 class_conflict。兩個門檻可設定，接受等號規則照上式。只比合法矩形，兩兩配對只列一次。相同群組、不同物件不自動刪除。對其他幾何標示未涵蓋。
4. 模型比較讀取 `prediction_runs.py/list_runs` 中選定 detection 批次。必須是相同 image_revision、透過 PredictionRun.label_map 已對齊類別、ready 或 empty、coverage=complete、已知 candidate_floor ≤ 使用者比較門檻。使用者指定門檻，保留未四捨五入分數 ≥ 門檻的矩形。人工與模型、模型 A 與 B 共用一個一對一比對函式。按 IoU 由大到小，平手按來源索引與 candidate_id，依序占用兩側尚未配對且 IoU ≥0.50 的框。不先按類別切開。已配對異類報 label_mismatch。未配對候選對 labeled／verified 正樣本報 possible_missing_label，對有效負樣本報 possible_false_positive。未配對人工框報 possible_false_negative。未檢查或未覆蓋的影像不可推定模型出錯。分數缺漏、需要比較的原始類別沒有對應或映射為 null、幾何不適用時停用該比較並說明。兩批模型對照只產生差異證據，不指定誰對。
5. LV 僅從 `Workspace.handoff_context.pairs` 已驗證兩端取資料，兩端均有已標註的非空類別集合且集合不同時報 similar_label_mismatch，顯示方法及距離。缺來源時該規則 unavailable。擴充檢查經既有受信任 `inspect` 合約執行，僅將 issue.shape_index 轉成單元素陣列或空陣列，code 加入外掛 ID。無效索引、逾時或額外寫入指令不採用，其他檢查結果保留。
6. `PUT /api/manifests/{manifestId}/quality/disposition` 只接受當前結果的 `{item_id,issue_id,expected_work_revision,dismissed:boolean}`。用服務端當前檢查結果核對來源及版本，過期或失效回 409。忽略紀錄僅存於應用 data_dir，按 manifest、item、issue ID 隔離，可還原。「轉待確認」須明確按鈕並呼叫既有 review flag。忽略與檢查都不改來源、判定、警報或匯出資格。

## Risks and rollback

高重疊也可能是合法的遮擋。所有檢查提供人工判斷依據，允許保留原標註。停止檢查時可移除面板和應用資料區內的快取，來源標註不需還原。
