# 日常工作驗收任務

第 1 組先做，之後切換到 add-workspace-foundation。第 2、3 組是獨立的驗收里程碑，不可在缺實作、樣本或真機時勾選。所有路徑相對於 repository 根目錄。

## 1. 先凍結基準，不改產品

- [x] 1.1 新增 `docs/validation/annotation-baseline.md`，記錄基底、已存在的非提交變更、測試環境與現有測試清單。核對三個現成測試名稱及 Git 狀態，暫不跑 App（VAL-01A）。
  - 證據：記錄 commit `05c1693e68704fada4f63a5b522a8157bde05886`、分支狀態、28 個已修改追蹤檔、未追蹤來源摘要及 42 個 SHA-256。唯讀查核找到 2 個 pytest 案例與 1 個 Playwright 案例。未啟動 App 或執行產品測試。檢查方式為對 42 個摘要逐一重新計算及 OpenSpec 嚴格驗證，13/13 通過。
- [x] 1.2 在同一文件預先填寫任務分布、基準來源、分組、品質判定與尚缺樣本。核對總數 100 和分母規則。提供模擬資料時標清限制（VAL-01B、VAL-02A）。
  - 證據：基準文件列出 R/P/M/B/C/A/G 七類 100 個唯一 case_id，A/B 配對順序各 50。獨立腳本核對各範圍數量、總數及唯一性，並驗證 94 pass、4 外部工具、2 fail 的分母仍為 100。明列模擬限制、品質條件與待補真實樣本。OpenSpec 嚴格驗證 13/13 通過。
- [x] 1.3 在隔離目錄執行 `openspec/project.md` 的回歸基準與可用的基準量測，將命令、失敗與未能取得的真機或人工基準寫入同檔，避免後續把既有失敗當新回歸（VAL-01A、VAL-03C）。
  - 證據：在隔離的 442 檔來源快照，以 Python 3.11、Node 24、Playwright 1.64.1 和 Chromium revision 1248 執行全部基準指令。Python 101 passed、2 skipped（缺 Torch），Vitest 72 passed，正式 build 成功，兩組 E2E 為 2 passed 與 5 passed。量測數字及 NativeApp、100 張切換 p95、真實模型和真人時間的 not_run 限制記於 `docs/validation/annotation-baseline.md`。報告逐項與暫存測試 log 相核，OpenSpec 嚴格驗證 13/13 通過。

按 `openspec/project.md` 的基準指令確認讀到正確工作樹。驗收記錄可由第二位執行者重建，缺少依賴需列明。

## 2. 自動化和實機證據

- [x] 2.1 P0 完成後新增 `web/e2e/labeling-studio.spec.ts` 的 VAL 持久化案例，核對原圖、未選物件、衝突及重啟結果並附差異（VAL-02B）。
  - 正式 bundle index-XvurmvhG.js，labeling-studio.spec.ts -g VAL 1/1 通過。VAL-02B 用 7 張合成圖，原始標註 SHA-256 為 6c4c0d701ab6bec76127fd5b0ebb87f2803b1b7937af0cf074ae1432893f5128。只改第一個框 scratch → dent，遮罩位元組、另一同類實例、順序與未知欄位相同。外部新增 custom.inspected 後 PUT 409 保留草稿，重啟後外部檔、正常判定、損毀 JSON 及 7 張原圖雜湊均未變。測試附 VAL-02B JSON 差異。
- [x] 2.2 同檔增加 VAL 快捷操作、100 次預載命中及冷啟動量測。把分位數、硬體、DPR、未命中及失敗記在 `docs/validation/annotation-results.md`（VAL-03A）。
  - 正式建置及 labeling-studio.spec.ts -g VAL 3/3，UI-01 3/3。首次快捷操作測試遇到選單定位歧義，指定輔助後重跑全過，命令 1–2 步。1440×900、DPR 1，附件重算 108/108 預載命中，p50 29.7、p95 31.6、冷啟動 82.0 ms，未命中 0、失敗 0。詳見 [記錄與逐張數據](../../../docs/validation/annotation-results.md)。
- [x] 2.3 所有相關功能完成後以隔離 NativeApp 驗證授權、保存、重開與真實模型。於 results 分列已執行及缺失項目，記錄模型識別與畫面版本（VAL-04A、VAL-04B）。
  - VAL-04A/B：正式 build、VAL 3/3，獨立 NativeApp 261219_0745 實載 Annotation 261219_1036，受控來源及輸出 grant、DPR 2、未存保護、YOLO11n 5 框與 MobileSAM 2 次推論、退出重開、COCO 3 張 8 框逐一比對通過。未計入手動原生選擇器，詳見 results。
- [x] 2.4 逐項核對 `add-inline-sam` 第 3 組與 `web/e2e/xanylabeling.spec.ts` 的真機證據，記錄跨 App 返回時的實例、座標及檔案差異。模擬流程不能勾選這一項（VAL-04B）。
  - VAL-04B：SAM 3.1～3.3 逐項核對，正式版 NativeApp + Segmentation 再修第二個同類實例並返回，8 點及未選物件核對通過。xanylabeling.spec.ts 真 Cocoa 4.3.4 1/1，單張、批次跳圖及 2+1 框回寫座標一致。詳見 results 與 VAL-04B-xany.json。

先執行 `npm --prefix web run build`。使用正式 bundle 執行 `ANNOTATION_E2E_WEB_DIST="$PWD/web/dist" npm --prefix web run e2e -- labeling-studio.spec.ts -g VAL`。真機、模型及人工測試另列，不以此命令替代。

## 3. 使用者驗收

- [ ] 3.1 在 `docs/validation/annotation-results.md` 逐項列實際代表性任務結果及外部工具使用，重算完成率並附失敗原因。未達 95% 保持未勾選（VAL-01B、VAL-02A）。
- [ ] 3.2 在同檔附未參與實作的開發者首次接入驗證，分別核對 5 與 15 分鐘門檻，記錄不易理解的操作（VAL-03B）。
- [ ] 3.3 在同檔附人工與 AI 輔助的配對耗時、返工與覆核結果。確認節省 ≥50%、品質未退步、沒有非預期遺失，列出仍未完成的整合（VAL-02B、VAL-03C、VAL-04A）。

以獨立覆核人按設計表重算比率及人員時間，另執行 `openspec validate --all --strict --no-interactive`。命令只驗證文件。
