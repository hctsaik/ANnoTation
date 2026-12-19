# 像素遮罩編輯任務

P0。依賴 add-workspace-foundation 與 add-shape-editing 第 1–3 組。選擇鎖定案例在 add-batch-labeling 第 1 組後執行。首次出現的測試檔由該項建立。

## 1. 共用格式

- [x] 1.1 在 `annotation_web/mask_codec.py` 新增解碼與邊界檢查，在 `tests/test_mask_codec.py` 驗證 5×4、1×1、非法尺寸與 0/1 舊 PNG（MSK-01A、MSK-01B）。
  - 先以新測試確認缺少 `annotation_web.mask_codec`。隔離副本使用 Python 3.11.9、Pillow 13.0.0，`python -m pytest -q tests/test_mask_codec.py` 54/54 通過，無略過。以本機 LabelMe 7.11.1 的 `_image_codec.img_arr_to_b64` 產生固定 0/1 樣本，再用該版讀回並比對。原字串不變，僅讀入舊檔時啟用相容模式。5×4 遮罩在 12×10 原圖 (7,6) 有 9 個前景像素，(8,7) 為孔洞，(11,9) 為前景，右下單點 1×1 也通過。
  - 驗證座標、原圖邊界、標準 Base64、PNG 標頭、校驗、壓縮資料與二值前景。合法分段 IDAT 通過，損毀、超量、非單通道、動畫或空遮罩拒絕。另實際解碼 8192×8192 全白遮罩，67,108,864 個像素均為前景，8192×8193 在解碼前拒絕。本項未接入保存流程，LabelMe 轉換與回存分別由 1.2、1.4 驗收。
- [x] 1.2 在同模組增加 LabelMe 轉換，測原圖右下角、洞及孤立點。另用 Pillow 讀原始 PNG 比對 9 個點，不能只做自我往返（MSK-01A）。
  - 先確認缺少轉換函式，新增後 `python -m pytest -q tests/test_mask_codec.py` 69/69 通過。Pillow 直接讀取 JSON 的 PNG，再以 LabelMe 7.11.1 `_label_file.read_label_file` 獨立載入同檔。兩者核對 5×4 的 9 個前景全部相同，(8,7) 留空，(11,9) 保留。另驗證群組、類別、其他物件、原圖 SHA-256、單點、舊檔原字串與移動後裁切。此項限格式轉換。
- [x] 1.3 於 `web/src/types.ts` 和 `maskEditing.ts` 定義 MaskPatch、座標轉換及命中測試。用 `maskEditing.test.ts` 核對含末像素的座標與孔洞（MSK-01A、MSK-02C）。
  - 先以 `npm --prefix web test -- src/maskEditing.test.ts` 確認缺少模組，補上後 14/14 通過，`web/node_modules/.bin/tsc -p web --noEmit` 通過。遍歷 12×10 共 120 個像素中心，僅命中指定 9 點。另驗證孔洞、子像素、邊界不跳列、1×1、非法幾何及超量拒絕。
- [x] 1.4 在 `service.py` 的 save_annotation 和 `domain/image_coordinates.py` 整合驗證及 EXIF 防護。測損毀檔、歧義方向不回寫，支援的方向轉置後重開不再旋轉（MSK-01B）。
  - 先重現合法 EXIF 遮罩被列入受保護圖形。隔離副本 `python -m pytest -q tests/test_mask_codec.py` 83/83、`npm --prefix web test -- src/maskEditing.test.ts` 14/14、服務及 Segmentation 交接回歸 129/129 通過。方向 5–8 逐像素比對轉正結果、重開未再旋轉，損毀與方向歧義唯讀且原檔不變。方向不改尺寸時，新存遮罩以文件欄位 `annotation_exif_orientation` 記錄已採用的顯示方向，未標明的舊檔不猜測。

執行 `python -m pytest -q tests/test_mask_codec.py` 及 `npm --prefix web test -- src/maskEditing.test.ts`。

## 2. 畫布修整

- [x] 2.1 在 `maskEditing.ts` 實作線段覆蓋、裁切和逐筆撤銷。用間距大於筆徑的兩個取樣點測連續性與邊界（MSK-02A）。
  - 新增最小測試先重現缺少筆畫函式。`npm --prefix web test -- src/maskEditing.test.ts` 18/18、TypeScript 檢查通過。兩點相距 19 px，直徑 3 px 沿上邊界的 40 個像素無缺口，另覆蓋 1 px 對角線、圓頭、邊界裁切、擦除清空、原圖不變與逐筆復原重做。沿用文件歷程，預設歷史 PNG 共用字串去重後上限 64 MiB，至少保留最近一筆。
- [x] 2.2 在 `AnnotationCanvas.tsx` 以獨立 mask 渲染分支取代錯誤折線，新增選取、筆徑和透明度，測同類實例、鎖定和原圖（MSK-02A、MSK-02C）。
  - 先重現 2 個遮罩實際渲染為 0 個。改以獨立彩色像素層呈現，200% 平移測試確認可點選同類第二個、點洞取消、清單選第一個，原圖、鎖定及唯讀保護通過。初次整組發現模擬像素污染後續強化測試，隔離後 `npm --prefix web test -- src/maskEditing.test.ts src/AnnotationCanvas.test.tsx` 117/117 及 TypeScript 通過。另在隔離 Chromium DPR 2 以 LabelMe 7.11.1 的實際 0/1 PNG 驗證兩個遮罩、孔洞與末像素命中，未觸發文件變更。
- [x] 2.3 將新增、筆刷、橡皮擦接到手勢生命週期與文件 commit。測取消、捕獲遺失、清空確認與逐筆復原（MSK-02B）。
  - 先重現無法新增遮罩。`npm --prefix web test -- src/AnnotationCanvas.test.tsx src/maskEditing.test.ts src/batchEditing.test.ts` 163/163 與 TypeScript 通過。Esc、失去捕獲、取消、失焦、編碼失敗離開保護、清空取消和逐筆復原重做均有驗證。隔離 Chromium 實際點選第二個同類遮罩、補洞、擦除、兩次復原、建立單點與取消／確認清空，Pillow 逐點核對補畫後從 9 到 10 點，只增加局部 (1,1)。

執行 `npm --prefix web test -- src/maskEditing.test.ts src/AnnotationCanvas.test.tsx`。

## 3. 保存與匯出

- [x] 3.1 在 `web/src/api.ts` 與 `App.tsx` 加上限與版本錯誤回饋。於 `App.test.tsx` 驗證失敗保持草稿，另跑 `npm --prefix web test -- src/App.test.tsx`（MSK-03B）。
  - 先重現超限仍送出、衝突顯示整串 PNG。以含中文的 UTF-8 請求測 10 MiB 可送、超過 1 byte 不送。409／413 保留原遮罩、停在同圖且阻擋關閉。完整回歸另發現無效遮罩警告蓋過寫入錯誤，改在物件列顯示後重測 `npm --prefix web test -- src/App.test.tsx src/api.test.ts src/AnnotationCanvas.test.tsx` 319/319 及 TypeScript 通過。
- [x] 3.2 在 `modules/module_014/014_process.py` 的匯出預檢處理純 mask 和混合物件。延伸 `tests/test_react_export_scope.py` 核對逐項排除與預覽一致（MSK-03A）。
  - 先重現純遮罩被略過、混合圖只匯出框。`python -m pytest -q tests/test_react_export_scope.py` 11/11 通過。兩種政策及全部／已核准範圍逐項核對，偵測與 CSV 無法保留遮罩時明列檔名和格式，符合條件模式經同意整張排除，Streamlit 相容模式阻擋，純 ImageFolder 分類維持原規則。實際 5 格式內容與預覽相符，無偽造負樣本。App 匯出測試 2/2 與 TypeScript 通過。
- [x] 3.3 於 `web/e2e/local-service.spec.ts` 新增 MSK 案例，畫、擦、存、重開、比對像素和原圖雜湊。用固定版本的 LabelMe 讀取器或由其產生的固定檔做相容性核對，記錄版本與結果（MSK-01A、MSK-03A）。
  - `python -m pytest -q tests/test_mask_codec.py tests/test_react_export_scope.py` 94/94。`npm --prefix web run e2e -- local-service.spec.ts -g MSK` 在完整流程版及正式 build 各 1/1，均啟用 `ANNOTATION_LABELME_PYTHON` 實際執行 LabelMe 7.11.1。Chromium 讀固定 0/1 兩實例，補洞保存 10 點、擦除保存 9 點，重啟服務後以 Pillow、LabelMe 逐點核對，其他遮罩原字串、框、類別、群組、原圖 SHA-256 均不變。COCO JSON 預覽列出檔名且禁止輸出。建置通過，有既有大於 500 kB 的分包警告。

執行 `python -m pytest -q tests/test_mask_codec.py tests/test_react_export_scope.py` 及 `npm --prefix web run e2e -- local-service.spec.ts -g MSK`。
