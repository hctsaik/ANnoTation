# 幾何編輯設計

## Context

`web/src/annotationModel.ts` 的 `replaceRectangles` 會將所有可編輯矩形集中到首個矩形位置。新工具直接依 foundation 的 `EditorDocument.shapeIds` 定位 `annotation.shapes`，不得從 `Box[]` 重建整份文件。沿用 `domain/image_coordinates.py` 處理過的顯示向原圖座標，勿再旋轉 EXIF。

## Goals / Non-Goals

優先修正既有輪廓，讓一次操作只產生一筆歷程。多選、跨圖貼上由 `add-batch-labeling` 處理。遮罩由 `add-mask-editing` 處理，保留其獨有欄位與形狀，禁止通用編輯器誤認為普通多邊形。

## Decisions

1. 新增 `web/src/shapeGeometry.ts`，以 `kindOf`、`validateGeometry`、`hitTest`、`translate` 分離純計算。未開放類型回傳 `protected`。預設只編輯合法的軸對齊矩形與普通 `polygon`。所有點必須為成對有限數值，允許影像邊界 `[0,W] × [0,H]`。新多邊形不重複首點，至少三個相異點、非零面積、無重複頂點或非相鄰邊相交；舊檔重複的收尾點僅在編輯副本中正規化。保留浮點精度。
2. `AnnotationCanvas.tsx` 將閒置、逐點草稿、拖動頂點與移動物件分開。輪廓、草稿與控制點只在 UI-03 的向量圖層繪製一次，文字沿用 CSS 文字層；原圖畫布只顯示影像及處理指標。草稿完成才依 ID 產生一次 commit。重用 `coords`，頂點優先於邊、邊優先於內部，命中半徑固定 6 CSS px。修點只在單選下開放。閉合後回到選取模式。所有按鍵透過 UI-02 的 `workbenchCommands.ts` 分派。輸入、IME、對話框優先，純 Enter 確認草稿，Esc 取消最上層手勢，Delete 優先刪頂點。手勢期間阻擋 Shift+Enter，不能完成幾何或核驗影像。切圖、儲存、關閉時沿用 foundation 的未完成操作保護。
3. `annotation_web/service.py` 在原有鎖內讀取舊檔，對新建或變動的類型套用同一合法性規則。已知無效的既有形狀沿用 foundation 的保留或拒寫規則，不能趁別的圖形存檔時刪除、修正或新增同類無效物件。禁止以放寬舊有矩形驗證來解決。錯誤指明物件位置與原因，不替換原檔。
4. 物件清單包含類型、類別與可編輯狀態。`onSelectionChange` 只回報選取 ID 與可交接性。`App.tsx` 儲存成功後核對目前項目和版本，呼叫 `prepareSegmentationHandoff` 前才從最新 `shapeIds` 取得索引。只有可交接的矩形或普通多邊形能單獨送出。選取失效、類型不支援或多選時停用並說明，不能傳空索引誤送整張。只有使用者明確未選物件時才沿用整張交接。
5. P1 新 OBB 用四角 `polygon` 加 `flags.annotation_obb=true` 儲存，角點依畫面順時針排序，從第一條邊重建方向，不依賴非標準角度單位。四點相異，對角中點相同，相鄰邊垂直，驗證容許位置誤差 0.001 原圖 px、單位邊向量內積絕對值 ≤ 0.00001。一般四邊形不自動升級；外來 `rotation` 保留唯讀。Segmentation 整張交接也要排除受保護形狀與 OBB，避免回傳時抹掉其語意。
6. 屬性只更新選定欄位。自訂值寫入 `attributes` 的文字、有限數字或布林鍵，巢狀物件唯讀。禁止空鍵、重複鍵及 `__proto__`、`constructor`、`prototype`；未知屬性、來源、分數、群組及旗標維持原值。

## Risks / Trade-offs

以四角 polygon 儲存 OBB 能保留幾何；外部工具可能捨棄旗標，這時只當普通 polygon 開啟。P1 前不把未支援的旋轉格式轉成軸對齊框。以儲存前後解析出的 JSON 驗證欄位與順序，另以檔案雜湊驗證失敗時完全未寫入。
