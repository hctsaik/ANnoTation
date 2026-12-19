# 工作狀態與匯出任務

## 1. 狀態與儲存（先完成 add-workspace-foundation 的版本保護）

每次只接一項。從儲存庫根目錄執行 `python -m pytest tests/test_annotation_web_service.py tests/test_react_export_scope.py -q`，新增測試也放入對應檔案。

- [x] 1.1 在 `annotation_web/review_state.py` 新增唯一判定函式，依 design 表格解析舊審核與新欄位。用六張 fixture 驗證 REV-01A 且讀取前後檔案摘要相同。
  - 最小測試先確認共用函式缺漏。`python -m pytest tests/test_annotation_web_service.py tests/test_react_export_scope.py -q` 110/110 通過。六張合成圖片依序得到未標註、未標註、已標註、待確認、已驗證、已驗證，僅最後一張為有效負樣本。讀取前後逐檔 SHA-256 相同，另測舊分類核准、負樣本過期、排除持續性、內容版本優先於清單指紋。
- [x] 1.2 在 `annotation_web/service.py` 接入 `_review_data`、`workspace`、`items`、`item_detail` 與存檔回應。測試同圖各入口的狀態一致且修改內容會改變 work_revision（REV-01A、REV-02B）。
  - 先重現詳情缺少 work_revision。`python -m pytest tests/test_annotation_web_service.py tests/test_react_export_scope.py -q` 111/111 通過。工作台、items 兩種清單、詳情與保存回應一致。改影像、標註、分類或審核內容均更新工作版本，清單未呼叫全圖內容雜湊。損毀 JSON 顯示原因，排除持續有效。加跑交接與模型預覽共 159 通過，2 個模型測試缺 Torch，與基準一致，未計入本項驗收。
- [x] 1.3 在 `annotation_web/server.py` 的 PUT review 路由與 `AnnotationService.review` 新增 action 模式。以重啟服務測試確認正常、核驗、重設及舊 PUT 仍能使用（REV-01B）。
  - 先重現混用 action 與 status 回 200。修正後 `python -m pytest tests/test_annotation_web_service.py tests/test_react_export_scope.py -q` 112/112 通過。REV-01B 每次 HTTP 請求重建服務與監聽器，確認正常、重開、核驗、重設、待確認、舊 PUT 核准與清除皆通過。8 種無效請求回 400 且檔案不變，重設保留未知欄位。
- [x] 1.4 在 `review` 加入鎖內重新檢查、版本衝突、明確排除及還原。用兩個工作階段、損壞檔與唯讀來源驗證沒有誤寫（REV-02A、REV-02B）。
  - 最小測試先重現損毀影像、標註、唯讀與已撤銷授權仍可寫入，共 4 個失敗。修正後 `python -m pytest tests/test_annotation_web_service.py tests/test_react_export_scope.py -q` 119/119 通過。兩個服務工作階段核對過期版本、非法轉移、排除與唯一 reset 還原路徑。另測損毀審核、符號連結、唯讀檔、模擬受管 grant 失效，fsync 期間外部更新回 409 且保留他方檔案，無暫存殘留。

## 2. 工作台（依賴 1 及 add-workbench-controls 鍵盤命令）

執行 `npm --prefix web test -- src/App.test.tsx src/annotationModel.test.ts`。

- [x] 2.1 為 `web/src/types.ts`、`api.ts` 增加 work_state、work_revision 與新決策請求。於 `annotationModel.ts/filterItems` 增加六種精確狀態篩選，測試負樣本與核驗負樣本不重算（REV-01B、REV-03A）。
  - 先重現六種狀態均未命中、缺少 API 方法。`npm --prefix web test -- src/App.test.tsx src/api.test.ts src/annotationModel.test.ts` 256/256 與 TypeScript 通過。按 work_state 精確篩選六筆互斥資料，未核驗正常與已核驗負樣本不重複。API 只送 action、expected_work_revision、comment，版本錯誤不重試。
- [x] 2.2 在 `web/src/App.tsx` 工作台物件區加入狀態、原因及合法操作，沿用 `reviewWriteInFlight` 及既有草稿保護。模擬 409，驗證不覆蓋草稿也不切圖（REV-02A、REV-03B）。
  - 先重現物件區缺少工作狀態。新增確認正常、核驗、待確認與附原因排除、重設及六態篩選；模擬 409 保留原因與關閉保護、不重新讀圖，唯讀與未保存禁止寫入，排除只可重設。App、api、annotationModel 261/261 及 tsc 通過。
- [x] 2.3 透過 `web/src/workbenchCommands.ts` 的命令入口接 Shift+Enter，核驗前記下下一個 item_id，回應後核對原 manifest 和選圖。測試末張、重複按鍵、輸入中與延遲失敗（REV-03A、REV-03B）。
  - 先重現 Shift+Enter 未發出核驗。統一命令入口只在工作台啟用，先記下篩選後的下一筆 ID，manifest 或選圖異動即失效。連按只寫一次，輸入、唯讀、未保存不寫，延遲失敗與末張均不跳圖。修正按鈕誤前進後，App、api、annotationModel 264/264 與 tsc 通過。

## 3. 匯出及整合（依賴 1、2）

執行第 1 組指令及 `npm --prefix web run e2e -- local-service.spec.ts -g 'REV-|rapid review'`。

- [x] 3.1 在 `modules/module_014/014_process.py` 的 `_plan_react_export_scope`、兩個 planner 及寫出分支共用狀態、理由、版本和名單。在 `tests/test_react_export_scope.py` 斷言兩種政策、僅核准、分類單獨匯出與四種偵測／列表輸出的真實成員（REV-04A）。
  - 先重現 5/6 新案例失敗（漏算正常樣本、相容名單與版本失效）。共用判定、內容版本與同一批圖形快照後，pytest service + react_export_scope 125/125 通過。六態 fixture 在 qualified 一般／僅核准為 3／1 張，含 2／1 負樣本，streamlit 為 4／1 張。比對 COCO、YOLO、VOC、CSV 和分類單獨輸出的實檔，過期版本均未建目錄。
- [x] 3.2 在 `web/src/App.tsx` 匯出預覽顯示排除原因與相容模式提醒。以 `web/e2e/local-service.spec.ts` 新增 `REV-` 案例，走完確認正常、核驗、重啟、排除、過期預覽、重預覽及匯出，檢查真實檔案（REV-01B、REV-04A、REV-04B）。
  - 重現預覽缺少相容模式提醒後補上說明及逐檔排除原因。pytest 125/125，local-service.spec.ts -g 'REV-|rapid review' 2/2，正式 build 與正式包 REV- 1/1。雙分頁實測正常→核驗→重啟→另頁排除 b.png，舊預覽回 scope_changed 且未建目錄，重新確認後只輸出 a.png，COCO annotations 為空。
