# Annotation 標註工作台交接指南

目標是讓標註者在同一個工作台完成日常工作，讓 Vision AI 工程師能用既有 Python 函式接上影像強化、預框和檢查。這是規劃文件。13 個 change 共含 47 條需求、110 個情境、160 個核取項目。進度一律讀各自的 `tasks.md`，表格只決定順序。

## 第一次交給 AI

把以下整段貼給有對應程式碼工作樹的 AI。第一次只要它記錄基準，方便確認它讀對版本、遵守範圍。

```text
在 Annotation 儲存庫中，只做 add-workflow-validation 的 1.1，完成就停。
先讀 openspec/README.md 和 openspec/project.md 的交接、基準段落。
再讀 openspec/changes/add-workflow-validation 下的 proposal.md、design.md、
tasks.md 及 specs/workflow-validation/spec.md 的 VAL-01A。
先列出此項交付物與驗收方式。用唯讀指令核對 Git 狀態與指定的三個測試名稱。
只允許新增或補充 docs/validation/annotation-baseline.md，驗收後才可勾選該 tasks.md 的 1.1。
不啟動 App、不跑產品測試、不改產品、不動既有修改、不提交、不推送。
回報版本、變動檔案、查核指令與結果、缺少項目、下一個任務。不要代做 1.2。
```

## 後續每次派工

只替換下方的變更名稱和任務號。若無指定，從下表由上往下找該列範圍內第一個未勾選項目。用文中的 `1.1` 等編號定位，CLI 回傳的流水號不適合作為任務號。

```text
只做 <變更名稱> 的 <任務號>，一次一個核取項目。
讀 openspec/README.md、openspec/project.md 相關段落及該 change 的 proposal.md、
tasks.md、design.md 和 specs 下指定情境。先核對前置任務與實際程式。
說明要動的檔案、預期行為與驗收。若為程式任務，先用最小測試重現情境，再做小範圍修改。
只執行這一項所需的驗證，組末補跑整組指令。若功能已存在，先用測試證明，避免重寫。
沒有證據就不要勾選。禁止一口氣實作整個 change、略過失敗、改寫驗收門檻或覆蓋其他人的修改。
完成後只勾該項，記錄證據，回報下一項並停下。遇到阻礙時保留未勾選，說明卡在哪和需要的最小條件。
未另行授權時不要提交、推送、變更安裝版或操作日常 NativeApp。
```

## 執行順序

同一列由左到右依序讀取範圍，含首尾。跨階段的變更會再次列出。例外是有真實環境依賴的驗收，缺少條件時保留未完成，可另派不依賴該證據的工作。不要因同一 change 還有後期項目就提早實作或封存。

| 順序 | 階段 | 變更與任務連結 | 僅限這些編號 | 交付重點 |
|---|---|---|---|---|
| 01 | 基準 | [add-workflow-validation](changes/add-workflow-validation/tasks.md) | 1.1–1.3 | 版本、樣本、既有測試與失敗紀錄 |
| 02 | P0 | [add-workspace-foundation](changes/add-workspace-foundation/tasks.md) | 1.1–4.3 | 選資料夾、文件順序、復原、安全保存、關閉 |
| 03 | P0 | [add-workbench-controls](changes/add-workbench-controls/tasks.md) | 1.1–3.4 | 布局、鍵盤、清晰標籤與預載 |
| 04 | P0 | [add-shape-editing](changes/add-shape-editing/tasks.md) | 1.1–3.4 | 混合圖形、畫多邊形、修點與保存 |
| 05 | P0 | [add-batch-labeling](changes/add-batch-labeling/tasks.md) | 1.1–3.5 | 多選、鎖定、批改與跨圖貼上 |
| 06 | P0 | [add-mask-editing](changes/add-mask-editing/tasks.md) | 1.1–3.3 | 筆刷、橡皮擦、含孔遮罩與 LabelMe 回存 |
| 07 | P0 | [add-review-states](changes/add-review-states/tasks.md) | 1.1–3.2 | 明確負樣本、待查、核驗、排除與匯出 |
| 08 | P0 驗收 | [add-workflow-validation](changes/add-workflow-validation/tasks.md) | 2.1–2.2 | 重開、資料完整性與換圖量測 |
| 09 | P1 | [add-inline-sam](changes/add-inline-sam/tasks.md) | 1.1–3.3 | 框提示、正負點、手動修正與真實交接 |
| 10 | P1 | [add-shape-editing](changes/add-shape-editing/tasks.md) | 4.1–4.4 | 旋轉框及物件屬性 |
| 11 | P1 | [add-batch-labeling](changes/add-batch-labeling/tasks.md) | 4.1 | 旋轉框的貼上限制 |
| 12 | P1 | [add-enhancement-recipes](changes/add-enhancement-recipes/tasks.md) | 1.1–1.3、2.1–2.5 | 內建強化、配方、原圖對照。1.4 留給 P2 |
| 13 | P1 | [add-model-assistance](changes/add-model-assistance/tasks.md) | 1.1–2.5 | 現有預測器、原始分數、候選審閱與選擇性採納 |
| 14 | P2 | [add-python-extensions](changes/add-python-extensions/tasks.md) | 1.1–3.4 | Python 外掛註冊、信任、執行、範例與試跑 |
| 15 | P2 | [add-enhancement-recipes](changes/add-enhancement-recipes/tasks.md) | 1.4、3.1–3.3 | Python 強化與推論輸入分離 |
| 16 | P2 | [add-model-assistance](changes/add-model-assistance/tasks.md) | 3.1–3.7 | YOLO 參數、自訂模型、遮罩與預取 |
| 17 | P2 | [add-shape-editing](changes/add-shape-editing/tasks.md) | 5.1–5.3 | 點、線與圓 |
| 18 | P2 | [add-batch-labeling](changes/add-batch-labeling/tasks.md) | 4.2 | 延伸圖形批次操作 |
| 19 | P3 | [add-quality-checks](changes/add-quality-checks/tasks.md) | 1.1–3.3 | 幾何問題、疑似漏標與人工處理 |
| 20 | P3 | [add-sample-queues](changes/add-sample-queues/tasks.md) | 1.1–3.3 | 分數區間、未告警、分歧及優先處理佇列 |
| 21 | 整合驗收 | [add-workflow-validation](changes/add-workflow-validation/tasks.md) | 2.3–2.4 | 隔離 NativeApp、真模型、Segmentation 與 X-AnyLabeling |
| 22 | 使用者驗收 | [add-workflow-validation](changes/add-workflow-validation/tasks.md) | 3.1–3.3 | 日常工作完成率、首次接入時間、人工工時及品質 |

## 每項驗收與接棒

1. 任務中的 `FND-01A` 等代碼在同一 change 的 `specs/<能力名稱>/spec.md` 找。先讀該條需求、WHEN、THEN，再查 `design.md` 的欄位與邊界。多個任務共用情境時，只驗證本項交付的部分，該組最後一項需檢查整段行為。
2. 新檔案由首次指定它的任務建立。未來才有的測試不算本項通過的證據。缺少既有依賴、測試沒有匹配、只有模擬卻要求真機，都要如實標記。無法確認需求時，指出衝突的檔案與情境，不自行擴大範圍。
3. 在對應核取項下以縮排文字附簡短證據或連到脫敏報告，只有該項通過才改為 `- [x]`。同一檔案若含他人的修改，先核對差異，避免整檔替換。驗收報告不得包含權杖、完整私人路徑或原始客戶影像。
4. 回報採用下列格式。查核下一項時以本表為準，尤其是 P1 的配方 1.3 接 2.1。所有後期任務及真實驗收都通過才可宣稱完整交付。

```text
變更 / 任務號 / 情境
結果　已通過、未通過或受阻
修改　檔案及實際行為
證據　指令、匹配數、結果、報告位置
限制　未測項目、原因、解除方式
下一項　變更名稱與任務號
```

## 目標與進度

驗收目標包含 100 項代表性工作至少 95 項在平台內完成、非預期遺失為零、預載換圖 p95 低於 100 ms、首次接入強化小於 5 分鐘及預框小於 15 分鐘、輔助標註節省至少 50% 工時且品質不退步。這些數字仍待實測，詳見[驗收設計](changes/add-workflow-validation/design.md)。

環境與基準指令見 [project.md](project.md)。OpenSpec 嚴格驗證只檢查規格格式。已完成規劃的 change 仍可能有全部程式任務未完成。
