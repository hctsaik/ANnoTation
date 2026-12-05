# CIM 和 iWISC 測試環境驗收

在專案根目錄執行。檢查會建立獨立的本機工作區，每次只使用明確指定的測試連線。請由維護者提供可拋棄的 CIM 資料集、iWISC 任務及測試操作員。

## CIM Service

```bash
python -m scripts.smoke_external_services cim \
  --service-url https://cim-staging.example \
  --dataset-id annotation-qa --nt-account annotation-qa \
  --system-name SMM --data-type Issue
```

預設只產生一張測試圖及一個標注框，並在本機驗證送出範圍。取得可寫入的測試資料集後，加上 `--submit`。這會送出標注、上傳 COCO ZIP、查詢新批次並下載解壓。輸出包含批次 ID 和重新匯入的影像數。CIM 送出的格式包只含 COCO 標注。測試資料集與下載包須包含一張 `annotation-staging.png`。驗收會核對這張圖的檔名、48 × 36 尺寸及原始 RGB 像素（色碼 `#446688`）。

## iWISC

```bash
python -m scripts.smoke_external_services iwisc \
  --service-url https://iwisc-staging.example \
  --ant-id annotation-qa-pending --operator annotation-qa
```

預設只確認指定任務仍可認領。提供一筆含測試影像 ZIP 的待標注任務，再加上 `--claim-and-deliver`。此流程會在伺服器認領任務、下載影像、儲存矩形框與分類、回傳結果並讀回任務狀態與標注。讀回使用 iWISC Label Server 契約的 `GET /tasks/{ant_id}` 和 `GET /tasks/{ant_id}/result`，並比對 `platform_task_id`、分類、標籤、圖形類型及兩個矩形座標。若測試環境需要金鑰，可用 `--token-env TEMP_IWISC_QA_TOKEN` 指定先前已設定的環境變數名稱。

寫入模式可能在後續查詢或讀回之前就完成送出或認領。若流程中斷，可先用輸出的批次 ID 或任務 ID 檢查伺服器上的記錄。
