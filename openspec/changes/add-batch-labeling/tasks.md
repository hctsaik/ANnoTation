# 多選與跨圖複製任務

先完成 `add-workspace-foundation`、`add-workbench-controls` 至 3.1 及 `add-shape-editing` 第 1–3 組。無須等待 `add-mask-editing`，未交付時用純資料測試 mask 防護，若已交付也驗證遮罩筆畫遵守類別鎖。每次做一個核取項目，補上對應情境的回歸測試。下列指令從儲存庫根目錄執行，各組依序銜接。第 1–3 組是 P0，第 4 組隨後續幾何工具交付；整份變更驗收後才封存。

## 1. P0 選取與鎖定

- [x] 1.1 在 `web/src/batchEditing.ts` 新增依 ID 切換選取與剔除不可編輯 ID 的純函式。在新檔 `web/src/batchEditing.test.ts` 驗證 A、B 交錯選取、同名物件及清單排序不改選取對象（BAT-01A）。
  - 隔離副本先確認缺少 `batchEditing` 模組。新增 `singleSelection`、`toggleSelection` 和 `pruneSelection` 後，`npm --prefix web test -- src/batchEditing.test.ts -t BAT-01A` 4/4 通過。同類別且原檔 ID 相同的矩形 A 與多邊形 B 依編輯器 ID 選取，數量為 1→2→1→0。重排後保留選取次序，取消主選時回到最近選取的剩餘物件。排除受保護、已刪除及失效的 ID，恢復可編輯時不自動選回。
  - 本組下列三檔合跑 254/254 通過，`npm --prefix web exec -- tsc -p web/tsconfig.json --noEmit` 通過。本項僅驗證純函式，畫布和清單互動由 1.2 接入。
- [x] 1.2 在 `web/src/AnnotationCanvas.tsx` 的 `pointerDown` 與物件列接入 Shift 點擊、核取方塊、清空及已選數量。在 `AnnotationCanvas.test.tsx` 驗證清單同步與 Shift 畫重疊框不衝突（BAT-01A）。
  - 先重現缺少核取方塊和已選數量，另重現滑鼠勾選後焦點留在核取方塊。`npm --prefix web test -- src/AnnotationCanvas.test.tsx -t BAT-01A` 5/5，三檔合跑 259/259。多選共用編輯器 ID，取消手勢恢復整組，單擊與輪巡回到單選，隱藏物件移出選取。滑鼠勾選後回畫布，鍵盤操作保留核取方塊焦點。
  - 正式建置成功（Vite 主檔 552.13 kB 提示）。隔離 Chromium 與本機服務實測同名矩形及多邊形，[畫布](../../../docs/validation/bat-01/BAT-01A-canvas.png)和清單同步 1→2→1→2→0，選取操作沒有更動原檔。B 模式 Shift 拖曳另建重疊矩形，存檔回覆 200，原四個物件不變。[1440](../../../docs/validation/bat-01/BAT-01A-list-1440.png)、1280、1024、[390](../../../docs/validation/bat-01/BAT-01A-list-390.png)、1680 px 清單均無水平溢位。
  - 首次完整回歸發現 390 × 844 觸控畫面第一列僅顯示 96.6%，調整標題列留白後，原測試整列可見，`npm --prefix web run e2e -- labeling-studio.spec.ts` 21/21 通過。未操作日常 NativeApp，App 的選取集合與交接驗收留給 1.3。
- [x] 1.3 讓 `AnnotationCanvas.tsx` 回報選取 ID 集合。在 `web/src/App.tsx` 的 `sendToSegmentation` 測多選不交接、不改圖層，取消 A 後送出前才以 B 的 ID 取當前索引（BAT-01A）。
  - 新增四個 BAT-01A 案例，先重現多選回報空值、圖層按鈕缺少停用原因，以及模擬儲存期間選取集合擴大、主 ID 未變時仍交接。畫布改回報完整 ID 集合、主 ID 及可交接性，App 在儲存前後核對，另測空集合及主 ID 不符均不送整張。四例修正後全過，本組三檔 265/265，`python -m pytest -q tests/test_annotation_segmentation_handoff.py` 32/32，`npm --prefix web run e2e -- labeling-studio.spec.ts` 21/21，正式建置成功（Vite 主檔 552.13 kB 提示）。
  - 正式前端、隔離 Chromium 與真實本機服務搭配模擬 NativeApp 父視窗驗收。V 選 A、Shift 點 B 時[停用交接並提示原因](../../../docs/validation/bat-01/BAT-01A-handoff.png)，圖層按鈕及快捷鍵不改順序，零寫入、零交接。清單取消 A 後只送 B（索引 1），將 B 移到最上層再送時先儲存一次，If-Match 符合新版本，索引 3。兩次交接均回覆 201，接收端各收到 4,192 位元組 PNG 及 B 的單一多邊形。未操作日常 NativeApp 或實際 Segmentation。
- [x] 1.4 在 `App.tsx` 保存目前 manifest 的類別鎖，於 `AnnotationCanvas.tsx` 的類別顯示區加入鎖定／解鎖，驗證隱藏、單顯、還原、切圖與換資料夾的選取及鎖（BAT-02A）。
  - `npm --prefix web test -- src/AnnotationCanvas.test.tsx src/App.test.tsx -t BAT-02A` 先重現兩例皆找不到鎖定按鈕，補上控制項並修正測試對 detail 第三參數 AbortSignal 的核對後 2/2 通過。本組三檔 267/267，`npm --prefix web run e2e -- labeling-studio.spec.ts` 21/21，正式建置通過（Vite 主檔 553.25 kB 提示）。
  - 隔離 Chromium 使用正式前端與本機服務。矩形 A、多邊形 B 多選後鎖 A，畫布仍有兩個外框，僅 B 保留選取。單顯 A 後選取 2→1→0，恢復顯示及隱藏再顯示均不選回。N 到空白圖可見 A 的解鎖鈕與數量 0，P 返回仍鎖定。未重載頁面直接開另一資料夾後同名類別可選，兩份 JSON 逐位元組不變。
  - 首次發現窄螢幕摘要折行且數量被截斷。調整間距後在 [390](../../../docs/validation/bat-02/BAT-02A-lock-390.png)、1024、1280、[1440](../../../docs/validation/bat-02/BAT-02A-lock-1440.png)、1680 px 逐一確認標題單行與數量完整。未操作日常 NativeApp。新增、改類、清理與歷程的完整防護留給 1.5。
- [x] 1.5 將畫布、物件列、`sweepTinyBoxes`、歷程及後續貼上共用的可編輯判斷放到 `batchEditing.ts`。測鎖定後不接受新增、改類或刪除，解除鎖定後可復原（BAT-02B）。
  - `npm --prefix web test -- src/AnnotationCanvas.test.tsx src/batchEditing.test.ts -t BAT-02B` 先重現鎖定仍可起框、改入鎖定類別、清理無提示及缺少共用檢查，修正後 5/5。本組三檔合跑 272/272，`npm --prefix web run e2e -- labeling-studio.spec.ts` 21/21，正式建置成功（Vite 主檔 554.44 kB 提示）。
  - `labelEditBlock` 與 `documentEditBlock` 依編輯器 ID 檢查來源、目的類別和圖層位置。混合清理遇鎖整批不執行，受阻歷程保留選取與復原、重做紀錄，其他類別仍可刪除與復原。純資料測試確認整批插入含鎖定、隱藏、遮罩或受保護圖形時拒絕。跨圖貼上介面留給第 3 組，遮罩筆畫尚未交付。
  - 隔離 Chromium、正式前端和本機服務實測。鎖定 scratch 後停用其改類和刪除，以清單及數字鍵將 dent 改為 scratch、拖曳新框、新增置中框及清理小框均[提示先解鎖](../../../docs/validation/bat-02/BAT-02B-lock-alert.png)，原 JSON 逐位元組不變。解鎖右移 A 一像素後，分別鎖住再嘗試復原和重做，兩次解鎖後皆能繼續。存檔比對僅 A 的兩個 x 座標加一，旗標與另兩框不變。未操作日常 NativeApp。

驗證：`npm --prefix web test -- src/batchEditing.test.ts src/AnnotationCanvas.test.tsx src/App.test.tsx`

## 2. P0 一次操作處理整組

- [x] 2.1 在 `web/src/batchEditing.ts` 實作整組改類及移除，接上 `AnnotationCanvas.tsx` 的數字鍵、搜尋、刪除與清單操作。測每次只提交一次，無效或無變化不提交（BAT-03A、BAT-02B）。
  - 先重現數字鍵、搜尋未批改，缺少清單操作及整組驗證函式。補測同圖替換文件後清空舊選取。`npm --prefix web test -- src/AnnotationCanvas.test.tsx src/batchEditing.test.ts -t BAT-03A` 7/7，本組兩檔 87/87，`src/App.test.tsx -t BAT-0` 4/4，`npm --prefix web run e2e -- labeling-studio.spec.ts` 21/21，正式建置通過（Vite 主檔 556.35 kB 提示）。
  - `editBatch` 依 ID 驗證整組後才產生文件，改類只改 label。重複指定相同類別不寫歷程，失效 ID、鎖定、隱藏、受保護物件或無效目標拒絕整批。清單多選時停用選取列的個別改類和刪除，提供顯示刪除數量的整組操作。[1440](../../../docs/validation/bat-03/BAT-03A-group-1440.png)、1280、1024、[390](../../../docs/validation/bat-03/BAT-03A-group-390.png) 及 1680 px 批次操作列無水平溢位。
  - 正式前端、隔離 Chromium 與本機服務依序選多邊形 B 和矩形 A，按 3 兩次、Delete、復原兩次、重做一次。依序回到改類後、原始、改類後，存檔逐欄比對 A、C、B 順序不變，A、B 僅改 label，分數、來源、旗標、群組、座標和未選 C 完整。另測清單改類、搜尋 Enter、整組刪除與復原，鎖定目標後拒絕改類且保留重做。未操作日常 NativeApp。
- [x] 2.2 在 `batchEditing.ts` 計算共同可行位移，重用 `shapeGeometry.translate`。在 `batchEditing.test.ts` 斷言最右端 95 的群組只右移 5，並測左、上、下邊界（BAT-03B）。
  - 隔離副本執行 `npm --prefix web test -- src/batchEditing.test.ts -t BAT-03B` 先重現缺少 `translateBatch`，實作後 11/11。本組下列兩檔合跑 98/98，`npm --prefix web test -- src/annotationModel.test.ts` 40/40，`npm --prefix web exec -- tsc -p web/tsconfig.json --noEmit` 通過。
  - 100 × 80 影像混選四角矩形與多邊形，群組邊界 x=4–95、y=6–77。右移 12 時全體只移 5，另驗證左移最多 4、上移 6、下移 3、斜向、沿邊及小數位移。未選的全圖框、物件 ID、順序與中繼資料不變。無可移距離時沿用原文件，失效選取、鎖定、隱藏、遮罩、無效位移或浮點精度使框塌縮均不部分套用。此項只驗收純計算，手勢、方向鍵與歷程由 2.3 驗證。
- [x] 2.3 在 `AnnotationCanvas.tsx` 將指標拖曳與方向鍵接到共同位移，於 `AnnotationCanvas.test.tsx` 驗證 Esc、失去指標、整批復原、重做，以及輸入焦點不改物件（BAT-03A、BAT-03B、BAT-01B）。
  - 初測 9 例中 8 例重現按下後選取從 2 降成 1 或方向鍵未移動，搜尋欄輸入保護已通過。補測單擊、其他指標與操作中變更鎖、文件或唯讀狀態後，`npm --prefix web test -- src/AnnotationCanvas.test.tsx -t BAT-03B` 13/13，本組下列兩檔 111/111（含整組改類、刪除與復原），`src/App.test.tsx -t 'BAT-0|gesture'` 17/17，`npm --prefix web run e2e -- labeling-studio.spec.ts` 21/21，正式建置通過（Vite 主檔 558.71 kB 提示）。
  - 按住已選矩形或多邊形時保留整組，單擊放開才單選。拖曳從原文件重算，放開才提交一次。Esc、pointercancel、失去捕捉、失焦或回起點均不消耗重做歷程。搜尋欄的組字、Delete、方向鍵與 Ctrl/⌘+C、V 不改物件或選取。內部剪貼快照的驗收留給第 3 組。
  - 正式前端、隔離 Chromium 與本機服務實測 100 × 80 圖，V 與 Shift 點選 A、B，搜尋欄可編輯。右拖 12 px 後[預覽](../../../docs/validation/bat-03/BAT-03B-preview.png)和放開均右移 5，最右端 x=100，Esc 可取消，邊界再按右鍵不新增歷程。一次復原及重做均涵蓋整組，下鍵移 1、Shift+下鍵再移到下界。復原兩次後存檔，逐欄確認僅 A、B 的 x 加 5，未選 C 與順序不變。未操作日常 NativeApp。

驗證：`npm --prefix web test -- src/batchEditing.test.ts src/AnnotationCanvas.test.tsx`

## 3. P0 貼上預覽與跨圖保存

- [x] 3.1 在 `web/src/App.tsx` 保留同工作區的向量快照；測切圖仍有快照、換 manifest 清空、來源存檔失敗留在原圖，含遮罩的選取拒絕整批複製（BAT-04A、BAT-04C）。
  - `npm --prefix web test -- src/App.test.tsx src/batchEditing.test.ts -t BAT-04` 先重現缺少複製入口與快照函式，實作後 10/10。本組三檔 313/313，修正深拷貝測試中混合陣列的型別推斷後正式建置成功（Vite 主檔 560.81 kB 提示）。既有 `npm --prefix web run e2e -- labeling-studio.spec.ts` 21/21。
  - 反向選取矩形和多邊形時，`copyVectors` 按原文件順序深拷貝目前草稿座標與圖形欄位，未帶入原始影像、檔案位置或編輯器 ID。快照只保留在 App 記憶體中，關閉重開或換 manifest 均清空。以純資料和模擬畫布選取回報驗證單選遮罩及混選均拒絕整批、說明原因並清空舊快照，未實測尚未交付的遮罩工具。
  - 隔離 Chromium、正式前端與本機服務實測[桌面](../../../docs/validation/bat-04/BAT-04A-copy-1440.png)和[窄螢幕](../../../docs/validation/bat-04/BAT-04A-copy-390.png)。複製兩個物件後切至空白圖仍顯示 960 × 640，零寫入。首次用固定下拉選單位置選回同一資料夾，改以實際 manifest ID 重測，換資料夾及切回後均無快照。模擬切圖時 PUT 回覆 500，保留來源圖、草稿、兩個選取及快照，原 JSON 逐位元組不變。未操作日常 NativeApp，貼上及快捷鍵留給 3.2–3.5。
- [x] 3.2 在 `web/src/batchEditing.ts` 建立貼上計畫，計算原像素及比例座標、可攜屬性與新群組，測 320 × 240 → 640 × 360 的精確結果及 score 不沿用（BAT-04B）。
  - 隔離副本先重現三例缺少 `planPaste`。實作並補上貼邊及重複貼上案例後，`npm --prefix web test -- src/batchEditing.test.ts -t BAT-04B` 5/5，本組三檔合跑 318/318，`npm --prefix web exec -- tsc -p web/tsconfig.json --noEmit` 通過。原像素模式保留座標，比例模式將矩形 (20, 40) → (40, 60)、(120.25, 109.5) → (240.5, 164.25)，多邊形 (90.5, 44.25) → (181, 66.375)。11 → 25 貼邊點精確落在 25，內部點不取整。
  - 目的圖已有 1、3、7，重複預覽同組仍配 2，插入後再次貼上分配 4。保留文字、布林及有限數字的使用者屬性，排除分數、模型、審核、ID 與巢狀資料，記下省略欄名。來源快照和目的文件均未被計畫修改。本項只驗收純函式，整批驗證和畫面操作留給 3.3–3.5。
- [x] 3.3 在 `batchEditing.ts` 的貼上計畫驗證向量類型、尺寸、可用類別、鎖、總量及目標文件版本。測含遮罩或單個不合法物件時整批拒絕，10,000 可接受、10,001 拒絕（BAT-02B、BAT-04C）。
  - 隔離副本先重現 9 例漏檢，另補測非空但格式錯誤的版本值，確認原先仍可產生貼上計畫。修正後 `npm --prefix web test -- src/batchEditing.test.ts -t 'BAT-04C paste validation'` 10/10，本組三檔 328/328，`npm --prefix web exec -- tsc -p web/tsconfig.json --noEmit` 通過。
  - `planPaste` 在篩去欄位前檢查單獨與混選遮罩、受保護形狀和來源幾何，換算後再驗證目的座標。任一物件越界、縮放後退化、類別遺失、隱藏或鎖定時，回傳原因及空清單，來源和目的文件不變。含既有遮罩的 9,998 個物件加 2 個成功，9,999 加 2 個拒絕。重驗比對工作區、影像、尺寸、服務版本和不可變草稿，即使 ID 不變也能擋下預覽後的編輯。此項僅驗收貼上計畫，確認按鈕與跨圖存檔由 3.4、3.5 驗證。
- [x] 3.4 在 `AnnotationCanvas.tsx` 共用向量層新增貼上預覽、尺寸選擇、略過欄位提示及確認／取消。由 `workbenchCommands.ts` 接上 Ctrl/⌘+C、Ctrl/⌘+V，測輸入欄、IME、純 C/V、預覽中 Esc、Shift+Enter 和確認前再驗證（BAT-01B、BAT-04A、BAT-04C）。
  - 隔離副本先重現 3 例缺少快捷鍵及貼上預覽，補上同尺寸選取與新 ID 後，`npm --prefix web test -- src/AnnotationCanvas.test.tsx -t 'BAT-04 paste preview'` 4/4 通過。第 3 組指定三檔 334/334，正式建置通過，Playwright 的 `labeling-studio.spec.ts` 23/23 通過。
  - [同尺寸貼上預覽](../../../docs/validation/bat-04/BAT-04A-paste-1440.png)使用正式包、Chromium 及隔離服務。960 × 640 圖上選取矩形，Ctrl+C、Ctrl+V 顯示虛線並提示不帶入 score，Shift+Enter 保持預覽，Esc 取消仍為已同步。重試確認後 12 個物件增為 13，復原回 12。元件測試另驗證 ⌘、文字欄與組字、原有 C/V、不同尺寸未選不提交、整批復原及確認前版本或類別鎖異動會停用。跨尺寸落盤及重開留給 3.5。
- [x] 3.5 在 `web/e2e/labeling-studio.spec.ts` 的暫存環境加標題含 `BAT` 的測試，跨不同尺寸圖片貼上、復原、重做、保存並重開；讀取兩個 sidecar 驗證來源未改、目的圖保留原物件與新座標（BAT-04A、BAT-04B）。
  - 隔離 Chromium、正式前端與本機服務，`npm --prefix web run e2e -- labeling-studio.spec.ts --grep BAT` 2/2，整檔 25/25。首次比對發現無版本的目的檔會補入 2.4.0，依既有保存規則分測預設值及保留 5.4.1。三檔回歸首輪 333/334，探索測試在工作區讀取中點擊停用按鈕，改等按鈕可用並核對啟用狀態後，`npm --prefix web test -- src/batchEditing.test.ts src/AnnotationCanvas.test.tsx src/App.test.tsx` 334/334，無略過。
  - [同尺寸預覽](../../../docs/validation/bat-04/BAT-04A-preview.png)與[存檔比對](../../../docs/validation/bat-04/BAT-04A-sidecars.json)驗證反向選取後仍按來源順序附加矩形和多邊形，Esc 取消無變動。兩例均驗證 2→4→2→4、復原及重做各一筆、確認後選取新物件，保存前零寫入，保存僅一次。重載後實查畫布與兩份 JSON，來源逐位元組相同，目的圖前兩個物件完整保留。
  - [跨尺寸預覽](../../../docs/validation/bat-04/BAT-04B-preview.png)與[存檔比對](../../../docs/validation/bat-04/BAT-04B-sidecars.json)驗證 320 × 240 → 640 × 360，明選比例前不能直接提交。點 (20,40) 變 (40,60)，(250.5,44.25) 變 (501,66.375)。新物件共用群組 2，避開 1、7。保留 side、description 及 difficult，排除原 ID、分數、預測來源、模型和審核資料。

驗證：`npm --prefix web test -- src/batchEditing.test.ts src/AnnotationCanvas.test.tsx src/App.test.tsx`、`npm --prefix web run e2e -- labeling-studio.spec.ts --grep BAT`。3.5 前可先跑既有 `labeling-studio.spec.ts`，不可把無匹配測試當成功。

## 4. 延伸幾何

- [x] 4.1 P1，依賴 `add-shape-editing` 第 4 組。在 `web/src/batchEditing.ts` 保留 OBB 旗標；測等比貼上維持直角、非等比選項停用，普通四邊形仍能按寬高縮放（BAT-04D）。
  - BAT-04D　新測試先重現複製丟失旗標與非等比仍可選。旋轉框保留 annotation_obb，等比貼上直角不變，即使軸對齊也停用非等比並說明，可選合法的原像素。普通四邊形仍可獨立縮放。batchEditing + AnnotationCanvas 153/153，tsc、npm --prefix web run build、正式版 labeling-studio --grep BAT 2/2 通過。
- [x] 4.2 P2，依賴 `add-shape-editing` 第 5 組。在 `batchEditing.ts` 補點、線、圓的群組邊界及貼上規則；測單點及兩端點座標正確，禁止把圓縮成橢圓（BAT-04D）。
  - BAT-04D：Vitest batchEditing、AnnotationCanvas 161/161，tsc 通過。整組正反移動由圓周限制，單點與線段可依寬高比例縮放。圓與 OBB 僅等比縮放，原像素越界時整批拒絕。

驗證：`npm --prefix web test -- src/batchEditing.test.ts src/AnnotationCanvas.test.tsx`、`npm --prefix web run e2e -- labeling-studio.spec.ts --grep BAT`、`npm --prefix web run build`
