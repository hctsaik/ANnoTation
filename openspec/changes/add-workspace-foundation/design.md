# 編輯、持久化及原生橋接

## Context

現有 `App.tsx` 管理 dirty、busy、換圖與自動保存。`annotationModel.replaceRectangles` 把矩形集中插入，`AnnotationCanvas` 的復原只記錄 Box[]。`AnnotationService._read_annotation_for_write` 已拒絕損毀與錯圖。`host.pickDirectory` 允許舊橋接回傳路徑。React 工作樹與 NativeApp 安裝版的關閉握手有差異，先查 `NATIVEAPP_CLOSE_REQUEST`，只保留一套處理。

## Goals / Non-Goals

完成一個受保護的文件編輯循環，不重寫整個 App、不增加專案建立步驟。開資料夾仍可使用內部 manifest 來恢復進度。分類和審核狀態的轉換見 add-review-states。

## Decisions

1. `GET /api/session` 的 `capabilities.requires_folder_grant` 取自 `folder_grant_resolver is not None`。受管主機能力尚未回來時禁送路徑，舊主機缺欄位時 NativeApp 預設要求 grant，其他環境沿用現況。只改資料來源欄位，勿讓共用元件影響模型或匯出。選擇、掃描和開啟共用資格判斷，後端仍是最終授權者。
2. 新增 `web/src/editorDocument.ts`。`EditorDocument = { annotation: Annotation, shapeIds: string[] }`。載入分配 ID，`shapeIds[i]` 對應 `annotation.shapes[i]`。以 ID 選取和修改，形狀與 ID 同步插入、刪除及移層。既有形狀只覆蓋改過的鍵。`commit(nextDocument)`、`undo()`、`redo()` 對不可變快照操作，最多 50 筆，沿用未改資料引用。提交新動作清空 redo。草稿手勢只在完成時提交，未完成時通知外層攔截離開。切圖或接受外部新文件才重建 ID。只在呼叫既有交接 API 前查回索引。
3. `GET /api/manifests/{manifest_id}/items/{item_id}` 在原回應頂層加 `image_revision` 和 `revision`。前者為綁定項目與影像內容的不可逆摘要，後者再含標註檔內容摘要或明確缺檔標記。單項取得時比對讀前讀後版本，變動則重試一次或回 409。清單不逐張雜湊。保留既有 `_prediction_revision` 的額外審核檔保護，勿對外送路徑或 stat。React PUT `.../annotation` 仍傳原文件，透過 `If-Match: "<revision>"` 帶版本。更新 CORS 預檢。服務在鎖內比較和驗證，原子替換前再檢查，成功回傳新 revision。既有無條件用戶端沿用原 API；新 React 不可於衝突後省略條件重送。鎖只能協調本服務，不能宣稱阻止所有外部競寫。
4. `_read_annotation_for_write` 保留來源 metadata。受保護的未知圖形須與原檔逐一相等且相對順序一致。保留舊有非法矩形的拒寫行為，不接受新造或篡改的不合法形狀。介面尚未提供工具不表示資料不合法，既有 Python、外部工具與 Segmentation 仍可依法寫入合法 polygon。若 `imageData` 非空或座標無法安全映射，第一版唯讀並告知原因，禁止默默清空。EXIF 沿用 `domain/image_coordinates.py` 的顯示座標正規化。每次保存後更新同一項目的版本，再判斷更晚的本地編輯是否仍 dirty。
5. 將關閉理由抽為純函式，優先順序為交接、進行中的編輯或寫入、未保存、僅載入、可關閉。驗證 parent、origin 和 request_id，沿用 `NATIVEAPP_READY`、`NATIVEAPP_CLOSE_REQUEST`、`NATIVEAPP_CLOSE_RESULT` 的 allow 布林值。暫時訊息獨立於寫入錯誤，儲存失敗不得自動清除。獨立瀏覽器保留 beforeunload。

## Risks / Trade-offs

既有整合版含倉庫以外的橋接程式。先以測試描述行為，不可從安裝目錄複製整個 App。若來源檔缺少上游變更，依專案交接規則回報前置缺口。
