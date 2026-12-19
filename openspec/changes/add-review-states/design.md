# 決策版本與狀態轉換

## Context

`AnnotationService._review_data/review` 讀寫 `<影像含副檔名>.review.json`，例如 `a.png.review.json`。現有 `approved + negative_sample_revision` 已代表核准的負樣本，`has_annotation` 也可能為真。保留這些語意。工作狀態以物件標註為準，影像分類另計。

## Decisions

用一個後端純函式供清單、詳情、寫入回應及 `modules/module_014/014_process.py` 共用。於原審核檔新增可選欄位 `work_intent`、`decision_revision`、`decision_stat`。依序記錄下表人工行為、決策當下的 `item_detail.revision`（影像與標註）、兩檔大小與修改時間的快取指紋。決策版本不可包含審核檔本身。

清單回傳 `Item.work_state`、`review_negative`，用快取指紋辨識可能變更的項目，不逐張雜湊影像。詳情、寫入回應另附 `work_revision`，是目前 revision、原審核檔摘要或缺檔標記、已解析分類的確定性摘要。詳情、決策、品質檢查及匯出時重驗內容，清單快取不可作寫入憑證。不得依 client 傳入的檔名讀寫。

| 顯示與 work_state | 進入條件或新 action | 相容欄位 |
|---|---|---|
| 未標註 `unlabeled` | 無圖形且無有效人工判定 | pending |
| 已標註 `labeled` | 有圖形且無有效人工判定 | pending |
| 已確認正常 `negative` | `confirm_negative`，僅限可讀且無任何圖形 | pending，記錄有效 negative_sample_revision，review_negative=true |
| 待確認 `needs_review` | `flag`、舊 rejected、無法安全判讀的內容 | 新 flag 寫 rejected，保留原因 |
| 已驗證 `verified` | `verify`，僅從 labeled 或 negative 進入 | approved，負樣本保留有效 revision 及 review_negative=true |
| 排除 `excluded` | `exclude`，須非空原因 | rejected 且 work_intent=exclude |

1. 無法安全讀取資料時顯示待確認與原因，禁止自動覆寫或當成正常。有效的明確排除優先，直到 `reset`，改圖也不解除排除。其他人工決策若版本已變，回到有框／無框的基礎狀態並使舊核驗失效。舊檔無 decision_revision 時保留既有審核語意，舊 approved 有圖形視為 verified。有效負樣本同為 verified。舊 approved 空圖沒有負樣本證據時僅保留原分類審核資訊。過期負樣本一律失效。
2. 擴充既有 `PUT /api/manifests/{manifestId}/items/{itemId}/review`，新格式為 `{action,expected_work_revision,comment?}`。新舊格式不可混用。新行為的 `work_intent` 即 action。`flag`、`exclude` 可從任何非排除狀態進入，`confirm_negative` 僅從 unlabeled 進入。`reset` 清除決策與原因，依目前圖形回到基礎狀態，保留未知欄位。舊 PUT 仍支援 `status/negative/clear_record`，不得藉舊入口解除明確排除。寫入前在既有鎖內重新讀取，檢查原生授權、唯讀、資料格式和版本。使用既有原子寫入，保留審核者、時間及備註語意。衝突回 409，格式錯誤回 400。回應沿用 review 結果並附三個狀態欄位。
3. React `qualified` 從原有名單規則排除待確認及排除項目。偵測格式僅接受可轉換圖形或有效負樣本。僅核准時依原有格式要求再限有效核驗，分類單獨匯出沿用分類核准語意。React 的 `streamlit` 相容模式仍保留原有未完成及舊退回項目的成員規則，但一律移除明確排除，新的 flag 亦移除。明示提醒此模式可能含未完成資料，空圖不計入負樣本數。兩模式皆計入狀態與版本進 scope revision，預覽後修改決策要重新預覽。

## Risks and rollback

空圖標為負樣本會影響訓練，只有明確人工操作能建立證據。回退時舊讀取器會忽略新增欄位，未核驗負樣本仍為 pending。舊相容匯出不認得明確排除，回退後應重新預覽並核對清單，不批量改寫舊檔。
