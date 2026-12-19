# 篩選語意、資料來源和排序

## Context

`web/src/confidenceFilter.ts` 以已存 shapes 的分數計算任一物件命中。`ConfidenceControls.tsx` 以 0～100 表示百分比，區間一次套用，`AnnotationService._validate_confidence_preferences` 嚴格驗證舊格式。沿用這條路徑。另一個「樣本佇列」入口使用推論批次，不把已刪除、已接受或人工修改的框當作完整推論。

## Decisions

### 查詢與資料來源

新增 `POST /api/manifests/{manifestId}/sample-queues/query`。輸入 `{kind,run_id?,compare_run_id?,lower?,upper?,alarm?,operator?,rare_max_images?,seed_item_id?,limit?}`，只允許所選 kind 的參數。kind 見下表及 `near_threshold`。查詢由後端依授權 manifest 和完整資料計算，再由前端與工作台搜尋、類別及範圍交集後分頁。回傳 `{matches:[{item_id,reason,rank_value?,evidence}],unavailable:[{item_id,reason}],total,source}`。每張最多一個結果，證據可有多個。明確排除項不入佇列。失敗或資料不足應與有效但不符合分開計數。不得將路徑作為查詢 ID。

### 依規則未警報

使用 `add-model-assistance` 的 `prediction_runs.py/list_runs`，按 (manifest_id, run_id, item_id) 指定同一個 detection 批次，不跨模型拼湊。警報規則使用原始候選，包含 label_map 中略過的物件。模型與人工類別比對則使用已對齊的 label_map，無法比對時揭示限制。輸入欄位用百分比，API 用 0～1。一次套用 lower、upper、alarm 與 operator，驗證有限數值和 `0 ≤ lower ≤ upper ≤ alarm ≤ 1`，比較方式為 `gt` 或 `gte`。沿用現有區間邊界浮點容差，警報比較以原值和相同邊界相等規則判定，禁止先四捨五入。顯示實際運算式「任一物件 > 60%」或「任一物件 ≥ 60%」。

1. 要有目前 image_revision、ready 或 empty、coverage=complete、已知且包含下界的 candidate_floor ≤ lower。同一批任何相關類別未涵蓋、分數不合法或缺值、候選被截斷、未執行、執行失敗或影像過期，均標為無法判定，提示具體原因。允許明確選擇重新推論，建議保留到查詢下限或更低，不自動發送請求。
2. 先檢查同圖**全部類別**有無任一候選符合警報條件，再檢查至少一個物件落在 [lower,upper]。僅無警報且有區間物件的影像入選。命中證據含區間物件數、最高分與距門檻差值，依距門檻最近優先。即使其他 UI 篩選隱藏高分物件，也不可忽略其警報。
3. 上述為依單一全圖分數規則的推算。介面標示「依規則未警報」，沒有實際事件紀錄時不能宣稱產線已漏報。顯示批次、模型、保留分數下限及無法判定張數。既有「指定分數區間」仍只問是否命中，不做全圖警報判定。

固定驗收資料，區間 [0.40,0.60]，完整批次的 candidate_floor=0.25。下表「任一」欄假定已存 shapes 恰好含相同分數。

| ID 與分數 | 任一 | gt 0.60 未警報 | gte 0.60 未警報 |
|---|---|---|---|
| A [0.40] | 是 | 是 | 是 |
| B [0.60] | 是 | 是 | 否 |
| C [0.50,0.95] | 是 | 否 | 否 |
| D [0.20,0.55] | 是 | 是 | 是 |
| E [0.39] | 否 | 否 | 否 |
| F []，成功但零候選 | 否 | 否 | 否 |
| G [0.50,null] | 是 | 無法判定 | 無法判定 |
| H [0.55]，floor=0.50 | 是 | 無法判定 | 無法判定 |

### 其他工作佇列

| kind | 可驗證規則 |
|---|---|
| `unlabeled` | 只取 work_state=unlabeled，保留資料集原先順序。 |
| `empty_run` | 同版完整批次且已知 floor、成功回傳零個候選，顯示「此保留門檻下無候選」。未執行、失敗、缺分數和人工空標註均不代表零候選。 |
| `possible_false_negative`、`possible_false_positive`、`possible_missing_label` | 依所選批次、比較門檻和 `add-quality-checks` 同名未忽略問題入列，顯示人工與候選證據，不自動變更工作狀態。使用 alarm 作比較門檻，固定 ≥。 |
| `disagreement` | 指定不同模型摘要、同影像版本、相同類別空間的兩個完整批次。均在使用者指定的共同分數下限 alarm（含）以上比較，兩邊 floor 不能高於該值。依 QC 一對一矩形配對，異類或未配對者入列，按差異數遞減。兩批都空不入列。 |
| `rare` | 以當前 manifest 未排除且已儲存圖形的各類別不同影像數統計，出現次數 ≤ 使用者指定的正整數 rare_max_images 即入列。同圖多框同類只計一次，多個稀有類別命中仍只列一張，最稀有優先。 |
| `similar` | 以已授權 LV handoff_context.pairs 找與 seed_item_id 配對的另一端，同圖保留最小距離，方法一致才比較，距離由小到大。只有部分配對時明示搜尋範圍。 |
| `outlier` | 只接受 LV 上游明確提供同一方法與批次、完整可對應的離群分數，依高到低取正整數 limit 張。沒有離群分數時停用並提示缺少 LV 資料，禁止以重複配對的距離猜測。 |

LV 離群輸入規格為選用的 `_handoff.json` 根層 `outlier_scores_v1:{method,batch_id,rows:[{sha256,score}]}`，score 為有限數且越大越離群。沿用 `_duplicate_handoff_context` 的授權資料夾、非符號連結、大小限制及 SHA 對應原則，僅接受完整一對一涵蓋該批圖片的資料。現有配對不要求這個欄位。離線以固定樣本驗證，真實 LV 供應端列為外部依賴。

### 導覽與保存

平手採 manifest 原順序。切換佇列時保存原物件分數篩選，批次佇列期間暫停套用該篩選，清楚顯示來源，退出時復原。套用後在安全可切圖時選取第一個命中，已命中者保留。有草稿、交接或儲存失敗時保留原圖並標示篩選之外。清單、計數、上一張／下一張及分頁共用同一序列。換資料夾或重新查詢後忽略舊回應。新佇列先採本次工作階段設定，不擴充或污染既有 confidence 偏好格式。

## Risks and rollback

資料被截斷時可能大幅低估低分樣本，無法判定者須可展開原因。關閉新入口可回到原篩選，不改寫推論批次與 LabelMe。
