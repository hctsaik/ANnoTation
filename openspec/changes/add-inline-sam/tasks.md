# 工作台內的 SAM任務

P1。先完成 add-mask-editing 與 add-batch-labeling 第 1 組。每組先用可重播的假後端，真機測試另外記錄版本、輸入與結果，不能合併兩種證據。

## 1. 服務與能力

- [x] 1.1 新增 `annotation_web/inline_sam.py` 的能力判定和請求驗證，在 `tests/test_inline_sam.py` 測缺模型、混用座標、超界與裸路徑拒絕（SAM-01B、SAM-02B）。
  - 先重現缺少 inline_sam 模組。新增授權來源解析、依模型及 EXIF 能力判定、整數半開框與提示驗證。pytest test_inline_sam + test_annotation_segmentation_handoff 56/56，含缺模型、撤銷授權、裸路徑、混用比例座標、越界、64 點邊界與矛盾點定位。未下載模型。
- [x] 1.2 新增 `annotation_web/sam_provider.py` 的框服務適配器，測授權資產、非整 byte 寬度、損毀／超量輸出、維度和 half-open ROI（SAM-01A、SAM-01B）。
  - 先重現框服務模組缺漏。按本機 NativeApp SDK 及 mobilesam-local-eval-v1 契約核對模型集與 checkpoint，僅啟用已授權的本機評估。離線 pytest 73/73，13×7 非整 byte 逐列交界像素 12、13、90 正確，半開 ROI 未縮小，未送絕對路徑，逾時取消一次，拒絕損毀、過量、尺寸與模型不符。真機留在 3.2。
- [x] 1.3 新增 `annotation_web/sam_worker.py` 的點提示適配器與可替換後端，測單點、背景點、撤銷重播及從既有遮罩轉入的限制（SAM-02A、SAM-02B）。
  - 先重現缺少 sam_worker。隔離進程只接受 SegVision 驗證的真實 CPU 後端；假後端回退不報可用。pytest 76/76，含提示重播、種子轉換、失敗保留有效 logits 與 release。另以已授權 MobileSAM-TinyViT@f706ad9c4eb7、torch 2.6.0 CPU 跑 320×240 雙圓，正點、加負點、撤銷的前景數 76739→66664→76739，點值符合且撤銷雜湊相同。無框使用全圖 ROI，該樣本過度分割，未視為品質或 NativeApp 驗收。
- [x] 1.4 在 `server.py` 與 `inline_sam.py` 接上查詢、推論和取消。測跨影像、錯誤版本、缺 session、逾時與 release 次數（SAM-03B）。
  - 先重現缺少 InlineSam 路由。pytest test_inline_sam + test_annotation_segmentation_handoff 81/81，含本機 HTTP token、儲存遮罩索引、跨圖及缺 session、版本變更、冪等取消、逾時、閒置釋放與無效點保留上一候選。另以真實 CPU 後端跑 320×240 雙圓，框及追加正負點均得到左上 (42,65)、89×89 遮罩，取消後子程序結束且未寫檔。

執行 `python -m pytest -q tests/test_inline_sam.py tests/test_annotation_segmentation_handoff.py`。

## 2. 畫布與手動修正

- [x] 2.1 在 `web/src/api.ts` 與 `InlineSamPanel.tsx` 依能力顯示工具及限制，新增 `InlineSamPanel.test.tsx`，測只有框、互動可用、全部不可用（SAM-01A、SAM-01B）。
  - 先重現面板不存在，再新增共用 token 的查詢、候選與取消 API 和 SAM 面板。InlineSamPanel、AnnotationCanvas、segmentationHandoff 共 111/111，tsc 通過。框限定、互動、無模型及是否選擇已儲存遮罩四種情境均驗證按鈕和原因，停用按鈕無回呼。
- [x] 2.2 接到 `AnnotationCanvas.tsx` 的單選與提示工具，測轉正後的點位置、移除最近點及無效提示復原（SAM-02A、SAM-02B）。
  - 重現畫布缺少 SAM 工具後接上單選框、前後景點與預覽圖層。113/113 與 tsc 通過，2 倍縮放加偏移映射到顯示像素 (20,10)，同像素矛盾不送出，失敗保留前次預覽，移除最近點重播。單選同類第二框取得 [17,5,27,20)，關閉不改草稿。
- [x] 2.3 在 `maskEditing.ts` 合併加筆與擦除，於面板檢查所有有效點，測手動覆蓋與後續衝突不改舊結果（SAM-02C）。
  - 先重現 mergeSamMask 缺漏。模型回覆後重放補筆與擦除，最後一筆優先，再檢查全部提示與非空。測試補到 x=30 後加同位置背景點，標出第 2 點，原 11 像素寬候選仍在，移除提示並復原筆畫才回到 1 像素。面板、畫布、maskEditing、交接 134/134 及 tsc 通過。
- [x] 2.4 在 `App.tsx` 串接請求代數、關閉保護和一次接受。測多框只改第二個、重複確認、延遲回應、取消及原交接不受影響（SAM-03A、SAM-03B、SAM-03C）。
  - SAM-03A/B/C　App、AnnotationCanvas、InlineSamPanel 串接草稿代數、版本重查與取消。兩項新測試先失敗後通過，連按 Enter 只改同類第二框一次、復原還原欄位，關閉保護與取消後延遲回覆不寫入。npm --prefix web test -- src/InlineSamPanel.test.tsx src/AnnotationCanvas.test.tsx src/segmentationHandoff.test.ts src/maskEditing.test.ts src/App.test.tsx 共 346/346，tsc --noEmit 通過。重跑曾有匯出測試在分頁可操作前觸發，改等啟用後全組通過。原交接為前端回歸，真機另見 3.3。

執行 `npm --prefix web test -- src/InlineSamPanel.test.tsx src/AnnotationCanvas.test.tsx src/segmentationHandoff.test.ts`。

## 3. 真實整合

- [x] 3.1 在 `web/e2e/local-service.spec.ts` 加 SAM 失敗回退案例，重開核對像素、影像與未選同類物件雜湊（SAM-02B、SAM-03A）。
  - SAM-02B、03A　local-service.spec.ts 新增雙圓同類兩框。npm --prefix web run e2e -- local-service.spec.ts -g SAM 匹配本案與兩個 same-origin 測試，2 通過，未配置模型的無關 YOLO 1 略過。正式 build + ANNOTATION_E2E_REAL_SAM=1 -g SAM-02B 另 1/1，真實 MobileSAM 框推論，僅故障由測試注入 422。標出錯點、移除、Enter 後重啟服務，逐像素比對 320×240 與候選一致，原圖及未選物件 SHA-256 不變。此為 Chromium，非原生宿主。
- [x] 3.2 以隔離 NativeApp 實跑真實框提示、單點正負提示與修正，分列模型身分、前後遮罩及按鍵動作，缺任何必要能力則標記 blocked 並列原因（SAM-01A、SAM-02A、SAM-02C）。
  - SAM-01A、02A、02C　獨立 NativeApp 261219_0745 + Annotation 261219_0857，DPR 2，真實 MobileSAM 7 次成功。框、正負點、撤銷、手動補擦、既有遮罩、Enter 與 Esc 結果及品質限制見 docs/validation/inline-sam-native.md。僅用受控測試 grant。
- [x] 3.3 在同一隔離環境用兩個同類物件跑一次既有「送到 Segmentation」及帶回，另測取消、過期回覆，確認無第二次授權或誤替換（SAM-03B、SAM-03C）。
  - SAM-03B、03C　同一隔離 NativeApp 及 Segmentation 261219_0750，三次交接只註冊一次 grant，取消零寫入、原標註變更回 409、重掃後畫筆修正只更新第二個同類物件，重送實際結果被拒，純遮罩交接停用。證據見 docs/validation/inline-sam-native.md。組末 -g SAM 再跑本案及同源測試 2 通過，另匹配一項未配置 YOLO 而略過。

離線執行 `npm --prefix web run e2e -- local-service.spec.ts -g SAM`。真機依 add-workflow-validation 的隔離流程，附上脫敏紀錄。
