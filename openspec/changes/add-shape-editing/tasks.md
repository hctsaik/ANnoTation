# 幾何編輯任務

先完成 `add-workspace-foundation` 和 `add-workbench-controls` 至 3.1（共用命令與向量圖層）。依序執行，每次只領一個核取項目，補上其驗收案例及測試，再從儲存庫根目錄執行該組指令。第 3 組通過即完成 P0 里程碑，整個 change 需含第 4、5 組才可封存。新測試檔由首次引用它的任務建立。

## 1. P0 混合圖形的讀取與選取

- [x] 1.1 在 `web/src/shapeGeometry.ts` 新增 `kindOf`、`translate`，重用 `rectangleToBox`。在 `web/src/annotationModel.test.ts` 建立 A/B/C/D 混合樣本，驗證單改 B 不改其他資料或順序（GEO-01A）。
  - 隔離副本先確認缺少幾何模組，另重現極小圖形平移後因浮點捨入導致角點重合，已改為拒絕退化或越界的位移。以工作階段 ID 單改多邊形 B 並重新解析 JSON，逐點核對 x 加 5、y 不變、類別更新，原始自訂欄位、矩形 A、未知 C、四角矩形 D 與順序不變，編輯器 ID 未寫入。另確認舊檔收尾重點只在編輯副本移除，遮罩、旋轉及無效圖形維持原件。
  - `npm --prefix web test -- src/annotationModel.test.ts -t GEO-01A` 命中 5 項全過，移除篩選後同檔 17 項全過。`npm --prefix web exec -- tsc -p web/tsconfig.json --noEmit` 通過。本項只驗證幾何與文件，畫布命中、交接索引及實際存檔由後續任務驗收。
- [x] 1.2 在 `web/src/AnnotationCanvas.tsx` 的物件清單與 UI-03 共用向量圖層使用 EditorDocument 順序；在 `AnnotationCanvas.test.tsx` 驗證唯讀形狀可辨識、輪廓不重畫且原圖無疊圖（GEO-01B）。
  - 先重現清單缺非矩形、圖層分組造成順序錯誤及多邊形無標籤。清單、SVG 與文字改依同一份文件和 ID 顯示，受保護物件顯示類型與唯讀原因，不進入矩形操作。回歸初跑 19 項失敗，追查為缺少尺寸的 LabelMe 檔在圖片載入前誤判，改由 App 傳入已核對的影像尺寸。新增的 GEO-01B 4 項全過，含移層、隱藏類別、唯讀與原圖。上述模型、畫布和 App 三檔合跑 216 項全過。
  - 正式建置成功（Vite 主程式 539.00 kB 有大小提示）。隔離版 Chromium 的 UI-01、UI-03、FND-02A 與矩形控制點共 9 項全過。另以一次性合成圖實測 5 個交錯物件，清單、向量與文字同序，原圖無疊圖，原檔未變。檢查器在 [1440](../../../docs/validation/geo-01/GEO-01B-list-1440.png)、1130、[390](../../../docs/validation/geo-01/GEO-01B-list-390.png) 像素寬均無水平溢出。多邊形暫供檢視，命中與交接由 1.3、1.4 驗收，未操作日常 NativeApp。
- [x] 1.3 在 `shapeGeometry.ts` 增加 `hitTest`，接入畫布的 `coords` 與 `onSelectionChange`。在 `AnnotationCanvas.test.tsx` 驗證 200% 平移後選 B 回報 B 的 ID，選取已隱藏的形狀無效（GEO-01A）。
  - 先重現放大平移後點 B 回報空值、重疊頂點選到下方矩形。以畫布實際寬高換算 6 CSS px，頂點、邊、內部依序判斷，重疊輪選使用 ID。畫布只回報 ID 與可交接性，文件順序以獨立事件提供給 App。驗證凹多邊形、舊檔閉合邊、非等比縮放、隱藏、單獨顯示、鍵盤輪選和 Shift 拖曳，未修改受保護圖形。
  - 隔離副本執行 `npm --prefix web test -- src/AnnotationCanvas.test.tsx -t GEO-01A` 3 項全過，本組三檔 219 項全過，正式建置成功（Vite 主程式 540.65 kB 有大小提示）。Chromium 的 UI-02、UI-03、FND-02A 與矩形控制點 11 項全過。另用一次性合成圖實測[顯示 200% 後中鍵平移並選取 B](../../../docs/validation/geo-01/GEO-01A-selection-200.png)，捲動位置從 (191,261) 到 (266,303)，清單與向量同為 `shape-2`，鍵盤跳過未知 C，隱藏 B 後原處不再命中，原檔內容不變。未操作日常 NativeApp，送出前的有效性檢查與交接 API 由 1.4 驗收。
- [x] 1.4 在 `web/src/App.tsx` 的 `sendToSegmentation` 送出前才依 ID 取索引。於 `App.test.tsx` 驗證 B 對應 1、移層後對應新索引，失效或不支援的單選不會變成送出整張（GEO-01A、GEO-01B）。
  - 初測重現多邊形無法移層、儲存中隱藏或改選仍送出、原圖或失效單選仍可交接，以及外部重排後舊索引仍取得 HTTP 201。修正後 B 由索引 1 移至底層 0 或頂層 3，未知 C 固定在 2。送出前核對工作階段、影像、編輯版本、選取 ID 與可交接性，再依最新順序取索引。失效時顯示原因，重新選取或在畫布按 Esc 明確取消後才能繼續。交接沿用 If-Match，服務於鎖內核對檔案版本，舊版客戶端仍可沿用原接口。
  - 隔離副本的 GEO-01 與相關交接測試 18 項全過，包含補測時發現並修正的缺版本按鈕、唯讀與儲存失敗。本組指定三檔 233 項、`npm --prefix web test -- src/api.test.ts` 11 項、`python -m pytest -q tests/test_annotation_segmentation_handoff.py` 32 項全過。正式建置成功（Vite 主程式 542.82 kB 有大小提示），Chromium 的 UI-01B、UI-02A、FND-02A、資料夾橋接及矩形控制點共 8 項全過。
  - 另以一次性 Chromium 測試連接正式建置與真實本機服務，使用模擬 NativeApp 父視窗接收。選 B 移至頂層，核對檔案順序 A/D/C/B、交接請求索引 3、If-Match 等於剛儲存的版本，接收端只取得 B 與 4,192 位元組 PNG。外部還原舊檔後再送取得 409，未再開啟接收端，檔案內容未被改寫。未操作日常 NativeApp 或實際 Segmentation。

驗證：`npm --prefix web test -- src/annotationModel.test.ts src/AnnotationCanvas.test.tsx src/App.test.tsx`

## 2. P0 多邊形建立

- [x] 2.1 在 `web/src/shapeGeometry.ts` 補 `validateGeometry`。在 `annotationModel.test.ts` 分別測三角形、重複點、共線、自交、非有限數及超界點（GEO-02A、GEO-02B、GEO-03B）。
  - 先以 23 項新測試確認缺少 `validateGeometry`。建立與平移共用嚴格驗證，只有匯入舊檔時允許一次重複首點。100 × 80 的指定三角形、反向順序、邊界、小數、合法凹形與邊上插點通過。拒絕不足三點、重複、共線、自交、相切、折返、非成對或非有限數值及四側越界，保留傳入座標。蝴蝶結即使正負面積相抵仍指出相交邊，無效座標標出頂點序號。
  - 隔離副本執行 `npm --prefix web test -- src/annotationModel.test.ts -t GEO-02A` 命中 23 項全過，`npm --prefix web test -- src/annotationModel.test.ts src/AnnotationCanvas.test.tsx` 兩檔合計 72 項全過，`npm --prefix web exec -- tsc -p web/tsconfig.json --noEmit` 通過。另用一次性 Node 檢查枚舉 3 × 3 網格上三至五點所有有序序列（含重複），以鞋帶公式與參數式線段求交獨立比對 66,339 組，接受 3,992、拒絕 62,347，差異為零。本項僅驗收前端幾何，服務寫入與畫布草稿留待 2.2–2.4。
- [x] 2.2 在 `annotation_web/service.py` 的 `save_annotation` 接入同規則的 Python 驗證。在 `tests/test_annotation_web_service.py` 斷言非法新增遭拒、原檔雜湊相同，既有受保護資料不會消失（GEO-01B、GEO-03B）。
  - 初跑 25 項 HTTP 測試，重現重複點及非零面積自交可覆寫原檔，其他錯誤缺物件位置與原因。另以 Python 直接呼叫重現首尾混用 list 與 tuple 會漏判，已修正。儲存於原鎖內核對舊檔與顯示座標，無效新增或修改回覆 422 並指出物件及原因。核對拒寫前後 SHA-256、inode 及版本相同，修正後可沿用同一版本重試，無舊檔時也不會新增檔案。原有無效輪廓、遮罩、旋轉旗標與未知物件僅能依相對順序保留。舊檔重複首點只允許原件逐一沿用，禁止複製或改寫後仍帶重複點。
  - 隔離副本執行 `python -m pytest -q tests/test_annotation_web_service.py -k 'geo_01b or geo_03b'` 26 項全過，移除篩選後同檔 97 項全過，另跑 `tests/test_annotation_segmentation_handoff.py` 32 項全過。模型預覽初跑 14 過、2 項缺 Torch 略過，以 Python 3.11 追加測試副本外既有 QA 套件路徑（Torch 2.6.0、torchvision 0.21.0），重跑 `tests/test_annotation_model_preview.py` 16 項全過。未啟動或更新 NativeApp。另以一次性程式對照 3 × 3 網格上三至五點所有 66,339 種序列，Python 與 TypeScript 在新建和匯入兩種模式合計 132,678 次判定零差異。
- [x] 2.3 在 `web/src/AnnotationCanvas.tsx` 新增「多邊形」工具與逐點預覽，在 `AnnotationCanvas.test.tsx` 驗證畫到第三點前文件無變更，點首點只提交一次（GEO-02A）。
  - 新增 4 項測試，初跑均找不到「多邊形」工具。實作後 `npm --prefix web test -- src/AnnotationCanvas.test.tsx -t GEO-02A` 4 項全過。100 × 80 影像依序點 (10,10)、(50,10)、(30,50)，三點均未觸發文件變更或重繪底圖，點首點後僅提交一次，沿用目前類別、不重複首點、回到選取模式。驗證一次復原與重做保留物件 ID、縮放平移後 6 CSS px 吸附、無效草稿可取消、原圖與唯讀模式禁止繪製。按鍵及失敗原因由 2.4 驗收。
  - 隔離副本的文件與畫布兩檔共 76 項全過，加上 App 共 260 項全過，`python -m pytest -q tests/test_annotation_web_service.py` 97 項全過。TypeScript 與正式建置通過，Vite 提示主程式 545.87 kB。Chromium 的 UI-01B、UI-02、UI-03、FND-02A 及矩形控制點共 14 項全過。
  - 另用隔離服務與 1000 × 800 合成圖跑一次性 Chromium 測試。首次面板截圖使頁面捲動 15 px，測試仍沿用舊座標，未命中首點。改由截圖後重新讀取畫布位置再操作，重跑通過。[逐點預覽](../../../docs/validation/geo-02/GEO-02A-draft.png)時逐點核對原檔未變，[閉合後](../../../docs/validation/geo-02/GEO-02A-closed.png)復原、重做、保存回覆 200，讀回 JSON 僅一個 object 類別的三點 polygon，各座標誤差低於 0.001 px。1440、1280、1024、390 px 寬度皆無頁面水平溢出。
- [x] 2.4 由 `workbenchCommands.ts` 分派 `AnnotationCanvas.tsx` 的 Enter、Esc 與失敗提示。驗證草稿期間 Shift+Enter 不核驗、不閉合，切圖、儲存與關閉受保護，也不重綁 P 或 S（GEO-02A、GEO-02B）。
  - 新增的首批 7 項測試初跑全部失敗，重現 Enter 無提交、無效輪廓缺提示、Esc 後仍攔截關閉。修正後另發現測試替身少回傳 saved 及 shape_count，補足成功回覆並新增命令路由回歸。100 × 80 指定三點按 Shift+Enter 未閉合、核驗或切圖，純 Enter 提交一筆並可復原重做。類別搜尋、IME、對話框與平移優先，按住按鍵不重複觸發。P 仍回上一張，S 無預設動作，Ctrl／⌘+S 保留保存。
  - App 測試驗證草稿中切圖、手動與自動保存受保護。模擬 NativeApp 關閉請求及瀏覽器 beforeunload 均遭攔截，Esc 後乾淨文件可關閉，先前有未存改類別時仍受保護，保存只送出原有改動。未操作日常 NativeApp。隔離副本執行 `npm --prefix web test -- src/AnnotationCanvas.test.tsx src/App.test.tsx -t GEO-02` 命中 12 項全過。下列整組前端 82 項、Python 97 項全過，前端加跑 App 共 268 項全過。TypeScript 與正式建置成功，Vite 提示主程式 546.49 kB。
  - 隔離服務與正式建置的 Chromium 回歸 14 項全過。另用兩張暫存圖做一次性鍵盤測試，逐一驗證少於三點、重複點、共線及[自交提示](../../../docs/validation/geo-02/GEO-02B-invalid.png)，四者均保留草稿且 Esc 後原檔逐位元組相同。合法輪廓經 Shift+Enter、換圖及保存鍵仍保留三點且零次 PUT，純 Enter 後復原、重做、⌘+S 僅一次 PUT 並回覆 200，讀檔核對類別及三點座標，N、P 往返後仍顯示同一多邊形。

驗證：`npm --prefix web test -- src/annotationModel.test.ts src/AnnotationCanvas.test.tsx`、`python -m pytest -q tests/test_annotation_web_service.py`

## 3. P0 多邊形修正與持久化

- [x] 3.1 在 `web/src/AnnotationCanvas.tsx` 實作單選頂點、雙擊邊插入投影點與 Delete 刪點；測三點下限和未選頂點時的整體刪除（GEO-03A、GEO-03C）。
  - 新增 5 項，初跑 4 項失敗，唯讀保護通過。修正後 `npm --prefix web test -- src/AnnotationCanvas.test.tsx -t GEO-03` 5 項全過，同檔 47 項全過，加上 annotationModel 及 App 共 273 項全過。核對 6 CSS px 頂點優先、縮放平移後閉合斜邊投影至 (32.75, 32.75)、舊檔重複首點只在編輯副本正規化、重疊時按第一次命中的邊插點。刪點後保留頂點選取，三點下限或退化共線時拒絕且不新增歷程。Esc 退回整體選取，刪除與復原只影響指定 ID。TypeScript 和正式建置通過，Vite 提示主程式 548.59 kB。`python -m pytest -q tests/test_annotation_segmentation_handoff.py` 32 項全過。
  - 隔離 Chromium 首次指定正式建置跑全檔 17 過、2 敗。核准匯出案例需完整流程才有審核入口，390 px 觸控案例因多邊形工具使搜尋框換行，第一列物件只有 24% 可見。窄版保留文字與按鈕大小，隱藏裝飾圖示，正式建置重跑[觸控案例](../../../docs/validation/geo-03/GEO-03A-390.png)通過。沿用測試預設的分模式建置執行 `npm --prefix web run e2e -- labeling-studio.spec.ts` 19 項全過，未更動正式導覽或測試門檻。
  - 另用正式建置、隔離服務和兩張合成圖做一次性瀏覽器測試。多邊形與矩形重疊，[雙擊斜邊插入投影點](../../../docs/validation/geo-03/GEO-03A-insert.png)後切換頂點並刪點，點數 3→4→3，再刪仍為 3（[桌面提示](../../../docs/validation/geo-03/GEO-03A-minimum.png)、[390 px 提示](../../../docs/validation/geo-03/GEO-03A-mobile.png)），一次復原回四點，重做回三點。未選頂點時刪除整體再復原，保存回覆 200，N、P 往返重新開圖，再讀 JSON 四個物件的座標、順序、分數、旗標、群組與自訂欄位均與原始資料一致。拖曳由 3.2 驗收，完整 GEO 常設瀏覽器案例由 3.4 補入。
- [x] 3.2 延伸 `pointerDown/Move/Up` 與 `cancelPointer`，拖動頂點或整體移動都只在結束時提交；測取消、越界、交叉、一次復原／重做（GEO-03A、GEO-03B）。
  - 首批 11 項初跑均重現輪廓未移動。依按下時的原圖座標和原始頂點更新向量預覽，放開時驗證未裁切的終點，移動 30 次只提交一次。驗證 200% 平移後只改 B 的 x 加 5、指標中斷、失去捕捉、失焦、Esc、越界、自交、頂點重合、移回起點不改文件及重做紀錄。另加 2 項重現先選再拖會移到下層矩形。延後到放開時才輪選，初改後既有三層輪選測試失敗，改用按下位置判定連續點擊後通過。
  - 隔離副本執行 `npm --prefix web test -- src/AnnotationCanvas.test.tsx -t 'GEO-03.*(polygon drag|vertex drag|translates a closed|repeated drag)'` 13 項全過，移除篩選後同檔 60 項全過，加上 annotationModel、App 共 286 項全過。TypeScript 及正式建置成功，Vite 提示主程式 550.24 kB。`python -m pytest -q tests/test_annotation_web_service.py -k geo_03b` 24 項全過，含 HTTP 拒寫及原檔雜湊、inode、版本核對。Segmentation 交接 32 項全過。`npm --prefix web run e2e -- labeling-studio.spec.ts` 既有 19 項全過。
  - 額外用正式建置、隔離本機服務及兩張合成圖做一次性 Chromium 實測。三角形插點、[拖動頂點](../../../docs/validation/geo-03/GEO-03A-moved.png)、刪點、再次嘗試刪點，點數依序為 4、4、3、3，一次復原回拖動後四點。[自交](../../../docs/validation/geo-03/GEO-03B-rollback.png)、頂點越界、整體越界及 Esc 均還原，仍可重做，零次 PUT，原檔逐位元組相同。先選再拖整體位移 (20,10)，各點誤差低於 0.001 原圖 px。復原及重做後僅一次 PUT，回覆 200，N、P 往返時輪廓與存檔相符，其他物件與自訂欄位未變。常設 GEO 瀏覽器測試由 3.4 補入。
- [x] 3.3 延伸 `AnnotationCanvas.tsx` 的 `assignLabel` 和清單改類別，測同名物件不會一起改，已選者的分數及未知欄位保留（GEO-01A）。
  - `AnnotationCanvas.test.tsx -t 'GEO-01A relabels'` 新增 4 例，修改前 4 例失敗（數字鍵未提交、清單無多邊形類別選單），修改後 4 例全過。數字鍵、搜尋及[清單選單](../../../docs/validation/geo-03/GEO-01A-relabel.png)依物件 ID 更新，涵蓋同名重排、保留選取頂點、同值不提交、隱藏與唯讀保護、草稿、復原與重做。
  - 隔離副本驗證畫布 64/64，含模型、畫布與 App 的前端測試共 290/290，正式建置成功（Vite 主檔 550.44 kB 警告）。既有 `labeling-studio.spec.ts` 19/19，`test_annotation_web_service.py -k geo_03b` 24/24，`test_annotation_segmentation_handoff.py` 32/32。
  - 正式建置搭配隔離本機服務及兩張合成圖做一次性 Chromium 驗收。200% 平移後把 B 向右移 5 原圖 px，按 2 改為 scratch、搜尋 [2] 改為 chip[2]、復原回 scratch。第二張從清單修改兩個同名舊版多邊形中的一個，僅該物件去除重複尾點。兩次儲存均回覆 200，N、P 往返後比對磁碟 JSON，B 的分數 0.45678、第二張的零分、群組、旗標及自訂欄位完整，其他物件和順序不變，無編輯器 ID。1440、1280、1024、390 px 清單列均無水平溢位。常設 GEO 瀏覽器案例留給 3.4。
- [x] 3.4 在 `web/e2e/labeling-studio.spec.ts` 的暫存資料加入標題含 `GEO` 的測試。建立、修點、移動、改類別、刪除復原、保存切回，再直接讀檔核對座標、欄位與順序（GEO-01A、GEO-03C）。
  - 原先 `--grep GEO` 無匹配。新增兩例，使用隔離本機服務、正式前端和暫存合成圖。第一例在顯示 200% 後中鍵平移，只將 B 右移 5 原圖 px、改類別、刪除再復原，驗證四個 ID 和順序。第二例建立三角形、雙擊插點、拖點、自交回退、刪點、拒絕低於三點及復原。初跑發現 Chromium 雙擊座標為整數 CSS px，已按實際點擊位置換算投影點。兩例各儲存一次，均回覆 200，N、P 往返後檢查畫面，並在儲存後和切回後逐欄比對完整 JSON，含精確座標、分數、原有 ID、自訂欄位及物件順序，沒有寫入編輯器 ID。
  - 本組下列三條指令依序通過 64/64、2/2、32/32。完整 `labeling-studio.spec.ts` 21/21，正式建置指定 `--grep GEO --repeat-each=3` 6/6，`src/App.test.tsx -t GEO-01A` 的交接索引與保護案例 6/6（模擬宿主）。建置通過，Vite 提示主檔 550.44 kB。未操作日常 NativeApp。P0 圖形編輯驗收完成，第 4、5 組按 README 順序留待 P1、P2。

驗證：`npm --prefix web test -- src/AnnotationCanvas.test.tsx`、`npm --prefix web run e2e -- labeling-studio.spec.ts --grep GEO`、`python -m pytest -q tests/test_annotation_segmentation_handoff.py`。3.4 前可先跑既有 `labeling-studio.spec.ts`，不可把無匹配測試當成功。

## 4. P1 旋轉框與屬性

- [x] 4.1 在 `web/src/shapeGeometry.ts` 實作繞中心旋轉、局部軸縮放、OBB 旗標辨識與合法性驗證；在 `annotationModel.test.ts` 測試 30° 框、越界與一般四角形（GEO-04A）。
  - GEO-04A　annotationModel.test.ts 兩項先重現 rotateBox 缺漏。shapeGeometry.ts 以第一邊決定方向，繞中心旋轉、固定對角沿局部軸縮放，核對順時針、直角及中點容差。npm --prefix web test -- src/annotationModel.test.ts 43/43，tsc --noEmit 通過。30° 重開、越界與翻折拒絕、普通四邊形未升級。
- [x] 4.2 在 `annotation_web/service.py` 驗證帶旗標的四角幾何，並於 `annotation_web/segmentation_handoff.py` 的 `_exported_shape` 保護 OBB；測錯誤資料拒寫、整張交接不改 OBB（GEO-04A、GEO-01B）。
  - GEO-04A、01B　修正測試 If-Match 引號後在舊服務重現合法 OBB 被拒 422，舊交接亦誤收 OBB。服務按前端容差驗四角，保護有問題的舊形狀及整張交接。pytest -q tests/test_annotation_web_service.py tests/test_annotation_segmentation_handoff.py 142/142，含 6 種拒寫時 SHA-256 與 inode 不變、單選與全圖往返不改 OBB。
- [x] 4.3 在 `web/src/AnnotationCanvas.tsx` 增加旋轉手柄及局部縮放，用 `web/e2e/labeling-studio.spec.ts` 的 GEO 案例驗證保存再開仍能旋轉（GEO-04A）。
  - GEO-04A　先重現缺少旋轉手柄。正式版 Playwright --grep GEO 3/3，框選 → 拖曳藍點配合 Shift 旋轉 30° → 局部縮放 → 保存重載 → 旋轉至 60° → 復原後重選 → 越界不提交。依既有復原流程重新選取後核對座標。annotationModel、AnnotationCanvas、batchEditing 192/192，tsc 通過。
- [x] 4.4 在物件清單新增 `web/src/ShapeAttributes.tsx`，按「套用」才提交欄位差異；在 `AnnotationCanvas.test.tsx` 驗證輸入保護、重複鍵拒絕、一次復原及巢狀值無損（GEO-04B）。
  - GEO-04B　先重現缺少屬性入口。ShapeAttributes 對話框保護文字輸入，拒絕重複、空白、保留鍵及非有限數字，按套用一次提交、一次復原。巢狀欄位唯讀且無損。Vitest annotationModel、AnnotationCanvas、batchEditing 194/194，tsc 通過，服務與交接 pytest 142/142，正式版 labeling-studio --grep GEO 4/4，含 n、數字及 Enter 輸入不換圖、布林值保存。

驗證：`npm --prefix web test -- src/annotationModel.test.ts src/AnnotationCanvas.test.tsx`、`python -m pytest -q tests/test_annotation_web_service.py tests/test_annotation_segmentation_handoff.py`、`npm --prefix web run e2e -- labeling-studio.spec.ts --grep GEO`

## 5. P2 點、線、圓

- [x] 5.1 在 `web/src/shapeGeometry.ts` 和 `annotation_web/service.py` 補點、線、圓合法性與共用案例，驗證退化或超界形狀拒寫（GEO-05A）。
  - GEO-05A：前後端共用 geometryCases.json 的 12 例，含邊界、相同端點與四向圓周越界。pytest test_annotation_web_service.py 121/121，Vitest annotationModel、batchEditing 95/95，tsc 通過。非法案例 422 且無寫入。
- [x] 5.2 在 `AnnotationCanvas.tsx` 補單擊建立 point、兩點建立 line，測點的移動與線段端點修改（GEO-05A）。
  - GEO-05A：Vitest AnnotationCanvas、annotationModel 174/174，tsc 通過。單擊建立後從 (10,14) 移到 (20,23)，線段第二端點改至 (75,51)，零長重試及 Esc 不增加歷史。
- [x] 5.3 在 `AnnotationCanvas.tsx` 以圓心和圓周點建立、繪製及修改 circle，測半徑與縮放後命中；在 `labeling-studio.spec.ts` 補 GEO 三類圖形保存再讀案例（GEO-05A）。
  - GEO-05A：Vitest AnnotationCanvas、annotationModel 175/175，tsc 通過。Playwright labeling-studio.spec.ts -g 'GEO-' 5/5。200% 拖曳調半徑與移動、圓周越界拒絕，三型別保存、切圖及重新載入，逐一核對原圖座標和 r=15。

驗證：`npm --prefix web test -- src/annotationModel.test.ts src/AnnotationCanvas.test.tsx`、`python -m pytest -q tests/test_annotation_web_service.py`、`npm --prefix web run e2e -- labeling-studio.spec.ts --grep GEO`、`npm --prefix web run build`
