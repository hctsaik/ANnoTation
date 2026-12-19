# Annotation 工作台驗收結果

## P0 正式網頁版

2026-12-19 在 macOS 15.7.3、Apple M4、16 GiB，使用 Chromium 156.0.8078.4、1440 × 900、DPR 1。隔離服務搭配正式建置 `index-XvurmvhG.js`。只使用合成輸入，未量測日常 NativeApp 或真人作業。

```sh
npm --prefix web run build
ANNOTATION_E2E_WEB_DIST="$PWD/web/dist" npm --prefix web run e2e -- labeling-studio.spec.ts -g VAL
```

| case_id | build | mode | input_digest | expected | actual | result | evidence | blocker |
|---|---|---|---|---|---|---|---|---|
| VAL-02B | XvurmvhG | 本機 Web | 6c4c0d70… | 已保存內容可重開，非預期改寫 0 次 | 7 張原圖不變，僅第一個框改類別，衝突 409 未寫入 | pass | VAL-02B 附件 | 無 |
| VAL-03A 第一次換圖 | XvurmvhG | 本機 Web | 597083be… | ≥100 次命中，p95 <100 ms | 108 次命中，p50 30.1、p95 31.6、冷啟動 79.9 ms，未命中及失敗均為 0 | pass | 第一次量測輸出 | 無 |
| VAL-03A 第一次快捷操作 | XvurmvhG | 本機 Web | fixtureScript | 每種 ≤2 步 | 原圖選單的測試定位同時符合遮罩及輔助，後續步驟未執行 | fail | Playwright strict mode | 已指定「輔助」 |
| VAL-03A 完整重跑 | XvurmvhG | 本機 Web | 597083be… | 同上兩項門檻 | 108 次命中，p50 29.3、p95 30.4、冷啟動 81.9 ms，未命中及失敗均為 0。各命令 1–2 步 | pass | 3/3 通過 | 無 |

### 如何計算

109 張不同的 960 × 640 PNG，第一張從開啟資料夾的點擊量到首次可操作畫面，後續每次固定停留 65 ms 再按 N。從實際鍵盤事件開始，到首個可確認畫布中心像素、框座標、目前檔名及佇列選取相符，無殘留選框，類別可操作且換圖後焦點回到畫布的動畫幀為止。只有實際繪製的同一個 Blob URL 在按鍵前已解碼才算命中。排序後取第 54 與 103 筆為 108 次命中的 p50 與 p95。未命中率的分母為所有換圖嘗試，冷啟動獨立報告。

切圖 N、選框工具 B、數字 1–9 各選一類、復原 Ctrl+Z、儲存 Ctrl+S 各 1 步。從關閉的「輔助」選單切回原圖共 2 步。驗證了實際框數、類別、焦點、原圖顯示及保存的 JSON。另跑 UI-01 三種視窗尺寸，3/3 通過。

### 獨立重算

另以 Playwright JSON reporter 重跑 3/3 通過，只保留去識別的 [持久化雜湊及差異](VAL-02B.json) 與 [每張換圖量測](VAL-03A.json)。輸入摘要為 `597083bef46fa78964b1cf1e4caa1ff806530459839b2728f8857e979968ec08`。從附件的 108 筆命中重新排序得到 p50 29.7 ms、p95 31.6 ms，冷啟動 82.0 ms。未命中 0/108，換圖失敗 0 次。三輪的測試條件及門檻相同。

## VAL-04A、04B 正式建置的原生驗收

2026-12-19。使用 macOS arm64 的 NativeApp Evaluation 261219_0745，在獨立程序、全新 store 和 profile 註冊候選來源。沒有更新日常安裝，沒有使用客戶圖片。正式 build 及指定 dist 的 Playwright VAL 3/3 通過。核對宿主分頁 Annotation 261219_1036、服務實際交付的 index-CcSsmNXA.js 和候選檔 SHA-256 3cc980269734f8f6b89b743fe79495fb9156433f434148714af7eaabd400a3ec。iframe 1920 × 902，DPR 2。

| case_id | build | mode | input_digest | expected | actual | result | evidence | blocker |
|---|---|---|---|---|---|---|---|---|
| VAL-04A 社群套件範例及合成圖 | 261219_1036 | 真宿主，受控測試 grant | c02019c4…、0b1317a9… | 授權後載入 4 張 | 來源與輸出分別透過宿主選擇並授權 | pass | 兩次 grant-response 200 | 無 |
| VAL-04A 系統對話框 | 同上 | macOS 選擇器 | 同上 | 人工操作系統選擇器 | 本輪只走受控 grant | not_run | 與瀏覽器模擬、原生互動分列 | 尚未人工操作 |
| VAL-04B 偵測 | 同上 | 真 YOLO11n | c02019c4979c191eb739ddd944445ef408dad5679acab6fd520ef9d434bfbc63 | 試跑不落盤，採納後重開 | Ultralytics 的 bus.jpg 偵測到 1 個 bus、4 個 person，25% 下限，部分覆蓋。採納後保存 5 個框 | pass | HTTP 200，首框分數 0.940152645111084，標註 SHA-256 前綴 514468c343c9b19b | 無 |
| VAL-04B 編輯與關閉 | 同上 | 真宿主 | 0b1317a9… | 320 × 240 可辨識標籤，未存阻擋關閉 | 640 × 480 放大到 704 × 528，截圖核對獨立文字 defect。關閉分頁受阻、草稿未落盤。保存後以 N 連切兩張 | pass | 重開座標 [120,90,200,150]，雜湊 0f02e22b0bb664de | 無 |
| VAL-04B SAM | 同上 | 真 MobileSAM CPU | 080af7ba… | 第二實例框與點提示，取消保留兩框 | 框 [36,60,135,160]，前景點 (86,105)，兩次輸出左上 (42,65) 及 89 × 89 | pass | MobileSAM-TinyViT@f706ad9c4eb7，取消後 JSON 位元相同 | 單點品質限制另見原生 SAM 報告 |
| VAL-04B 輸出防護與名單 | 同上 | 正常退出後重啟及 COCO | 514468c3…、0f02e22b…、080af7ba… | 只匯出合格圖 | 未完成抽查或手填未授權輸出時阻擋。確認及取得獨立輸出授權後，納入 00-bus、01-detect、03-handoff，排除未標 02-edit | pass | all.json SHA-256 f7dfd61a36b3a3902d8c9ee77323295e16ff8c6698f14a645d9f9e44ce8288b9 | 無 |

YOLO11n 使用本機 yolo11n-local-eval-v1 的權重副本，SHA-256 0ebbc80d4a7680d14987a577cd21342b65ecfd94632bd9a8da63ae6417644ee1。以 Playwright 操作 Electron 實際 iframe，沒有攔截或代答 API。核對 COCO 的 3 個檔名、5 + 1 + 2 個物件、順序、類別及每框 xywh 與原兩角換算的絕對差 < 0.00001。重啟與匯出後三份 JSON 逐位元組相同、4 張原圖 SHA-256 不變。測試沒有量測模型準確率。

### VAL-04B 跨 App 逐項核對

| case_id | build | mode | input_digest | expected | actual | result | evidence | blocker |
|---|---|---|---|---|---|---|---|---|
| SAM 3.1 | 見 SAM 記錄 | 正式 Web + 真模型，注入故障 | 雙圓 | 錯點可回退 | 接受並重開，像素一致，未選框不變 | pass | SAM-02B、03A | 422 為測試注入 |
| SAM 3.2 | 261219_0857 | 獨立 NativeApp | 雙圓 | 框、點、正負修正、手改 | 7 次真 MobileSAM，進一步以 1036 重跑框及點 | pass | [原生 SAM 逐次結果](inline-sam-native.md) | 單點分割可能選中背景 |
| SAM 3.3 | 261219_0857 | Segmentation 261219_0750 | 兩個 defect | 取消、過期、正常、重送 | 取消無落盤，外部變更後拒絕 409，正常只改第二個物件，重送被拒 | pass | 同上，3 次共一次來源授權 | 無 |
| SAM 3.3 正式版重跑 | 261219_1036 | 同一隔離宿主、Segmentation 261219_0750 | 080af7bab5be50d7… | 標記第二個實例，畫筆一次，儲存返回 | index 1 的矩形變為 8 點多邊形，物件總數仍為 2，首框完全相等，未要求第二次來源選擇 | pass | 新 JSON 93a1a962ffc7b4998268f341f5ada7036c6fe62e5b87be70f486a83725b5d8d8 | 無 |
| X-AnyLabeling | 完整流程 DA21vbM1 | Chromium + 真 macOS Qt Cocoa 4.3.4 | 7d65069d… | 單張、新增第二框、跳圖、同步 | 單張 scratch，強化副本加 dent，跳第二張加 scratch。關閉後同步為 2、1，兩原圖不變 | pass | [回寫座標](VAL-04B-xany.json)，1/1，17.6 秒 | 此測試使用完整流程的審核入口，非 NativeApp 宿主入口 |

1036 回傳座標依序為 (34,97)、(36,97)、(36,60)、(135,60)、(135,160)、(36,160)、(36,113)、(34,113)。相較原第二框 (36,60) 到 (135,160)，向左延伸 2 像素。label、group_id 2、flags 和 custom.index 1 都保留。四張原圖雜湊再次通過。X-AnyLabeling 以 ANNOTATION_E2E_XANYLABELING 指定實際執行檔，執行 xanylabeling.spec.ts 的 opens native X-AnyLabeling 案例。Qt 驅動實際視窗，排除 offscreen、minimal 和替身。關閉瀏覽器自動掃描，靠本機服務結束監看同步。逐一比對兩份原始 JSON 與工作副本的所有框座標。

**重開授權限制**　資料夾授權只在當次服務有效。重開舊工作區能讀回影像和已存物件，品質檢查與樣本查詢要求重新授權。經宿主重新選取同一資料夾再切回原工作區後，檢查 1/1、舊批次仍可見，YOLO 部分涵蓋 1 張和未推論 3 張皆明列無法判定。未標註佇列只選到 02-edit。此操作會多一筆最近使用紀錄，沒有把臨時授權寫入 manifest。

## 真人驗收

### 3.1 平台內完成率

| case_id | build | mode | input_digest | expected | actual | result | evidence | blocker |
|---|---|---|---|---|---|---|---|---|
| VAL-01B、VAL-02A | 261219_1036 | A 人工、B 輔助分列 | 尚缺代表性清單 | 各 ≥95/100，非預期遺失 0 | 可核對的真人任務紀錄 0 筆，完成率、外部工具次數及遺失數未知 | blocked | 基準只有模擬分布 | 尚缺事前固定的任務及逐項實作紀錄 |

沒有真人結果可逐一列出。未將 108 次換圖、瀏覽器自動化或原生工具測試折算成使用者任務。待實測時每個工作分別記錄下列欄位，重試另列且保留首次失敗，不以成功重試增加分母。

| case_id | build | mode | input_digest | expected | actual | result | elapsed_seconds | external_tool | evidence | blocker |
|---|---|---|---|---|---|---|---|---|---|---|

分別統計每個版本和流程中成功保存、重開正確且未使用外部編輯器的不同工作數。LabelMe、X-AnyLabeling、Segmentation 使用次數與失敗原因另列。未完成、曾用外部工具、缺失或不支援的工作均留在 100 項分母內。公式核對案例為 94 項成功、4 項外部編修、2 項失敗時得 94%，不符合要求。95 項成功且零遺失時只通過完成率和完整性兩項。這兩例只檢查計算方式。

<details>
<summary>供獨立覆核人使用的完成率重算方式</summary>

此處提供一種可重算的紀錄格式。可由既有紀錄轉出兩份去識別 CSV，保留原檔供覆核。第一份在開始前凍結，欄位為 `case_id,input_digest,expected`。第二份沿用上表欄位，另加 `reopened,data_loss`。每次嘗試依時間順序獨立一列，使用同一組任務 ID 和輸入摘要，填入實際版本與 A 或 B。兩個新增欄位分別代表重開符合預期、發生非預期遺失，值為 yes、no 或 unknown。未執行列可不填秒數，須保留原因。未使用外部工具填 none，使用時依序以逗號分隔各次工具名稱，同一工具使用兩次也要列兩次。

將下列程式存為本機 `recompute.py`，執行 `python3 recompute.py cases.csv attempts.csv 261219_1036 A`，再分別以 B 和基準版本重算。輸出中的 internal 為分子，分母固定 100。沒有紀錄時不報實測百分比。threshold 僅檢查當組數值和紀錄完整性，代表性、人工證據與重開結果仍由獨立覆核人核實。

以離線合成紀錄核對了 94 與 95 項邊界、重試、跨組與跨版本隔離、重複使用外部工具、缺件、輸入變更、遺失及空清單。CSV 往返和計算測試通過，未計入真人驗收。

<!-- VAL-02A-recompute -->
```python
import csv
import json
import math
import sys
from collections import Counter, defaultdict


def recompute(cases, rows, build, mode):
    plan = {c["case_id"]: (c["input_digest"], c["expected"]) for c in cases}
    if len(cases) != 100 or len(plan) != 100 or not all(plan):
        raise ValueError("需要事前固定的 100 個不重複任務")
    if any(not digest or not expected for digest, expected in plan.values()):
        raise ValueError("缺少輸入摘要或預期結果")
    attempts = defaultdict(list)
    tools = Counter()
    outside, losses, unknown = set(), set(), set()
    reasons = []
    for row in rows:
        if (row["build"], row["mode"]) != (build, mode):
            continue
        key, status = row["case_id"], row["result"]
        if plan.get(key) != (row["input_digest"], row["expected"]):
            raise ValueError(f"{key} 與凍結清單不符")
        if status not in ("pass", "fail", "blocked", "not_run"):
            raise ValueError(f"{key} 結果不明")
        if status != "not_run" or row["elapsed_seconds"]:
            seconds = float(row["elapsed_seconds"])
            if not math.isfinite(seconds) or seconds < 0:
                raise ValueError(f"{key} 秒數無效")
        if status == "pass" and not (row["actual"].strip() and row["evidence"].strip()):
            raise ValueError(f"{key} 缺少結果或證據")
        if status != "pass":
            if not row["blocker"].strip():
                raise ValueError(f"{key} 缺少原因")
            reasons.append([key, status, row["blocker"]])
        if row["external_tool"] != "none":
            names = [name.strip() for name in row["external_tool"].split(",")]
            if not all(names) or "none" in names:
                raise ValueError(f"{key} 須明列使用的外部工具或 none")
            tools.update(names)
            outside.add(key)
        if row["data_loss"] == "yes":
            losses.add(key)
        elif row["data_loss"] != "no":
            unknown.add(key)
        attempts[key].append(row)
    missing = sorted(plan.keys() - attempts.keys())
    passed = [k for k, history in attempts.items() if k not in outside
              and history[-1]["result"] == "pass" and history[-1]["reopened"] == "yes"]
    return dict(build=build, mode=mode, internal=len(passed), denominator=100,
                percent=len(passed) if attempts else None, missing=missing,
                tools=dict(tools), external_cases=sorted(outside), failures=reasons,
                loss_cases=sorted(losses), unverified_loss=sorted(unknown),
                threshold=len(passed) >= 95 and not (missing or losses or unknown))


if __name__ == "__main__":
    def read(path):
        with open(path, encoding="utf-8-sig", newline="") as source:
            return list(csv.DictReader(source))
    print(json.dumps(recompute(read(sys.argv[1]), read(sys.argv[2]), *sys.argv[3:]),
                     ensure_ascii=False, indent=2))
```

</details>

### 3.2 首次接入時間

| case_id | build | mode | input_digest | expected | actual | result | evidence | blocker |
|---|---|---|---|---|---|---|---|---|
| VAL-03B 強化 | 261219_1036 | 獨立首次試用 | 待提供 | <300 秒 | 0 筆，中位數未知 | blocked | 僅有範例及自動化試跑 | 缺未參與實作的開發者計時 |
| VAL-03B 預框 | 261219_1036 | 獨立首次試用 | 待提供 | <900 秒 | 0 筆，中位數未知 | blocked | 既有 scorecard 的首次接入是其他版本的瀏覽器案例 | 缺未參與實作的開發者計時 |

每類至少三筆獨立首次試用。每筆記錄匿名參與者代碼、既有函式版本、依賴安裝秒數、開始與結束時間、成功或中斷原因、卡住的操作及驗收證據。自讀到說明與函式起，包含修改宣告、匯入、信任、參數及試跑。強化以確認畫面結果為終點，預框須完成類別對應及接受一項。依賴安裝另列，兩類分別報原始結果和中位數，失敗也保留。

### 3.3 配對工時與盲審

| case_id | build | mode | input_digest | expected | actual | result | evidence | blocker |
|---|---|---|---|---|---|---|---|---|
| VAL-02B、03C、04A | 261219_1036 | A/B 與 B/A 交叉 | 待提供 | 工時節省 ≥50%，品質不退步且零非預期遺失 | 可覆核配對 0/100，工時、返工和品質變化均未知 | blocked | 上述真機資料只涵蓋工程驗收 | 缺配對作業時間及獨立盲審 |

以相同 case_id、不同輸入副本和預先定義的品質準則配對，逐項列 A、B 的耗時、等待、確認、重試、返工次數及耗時、外部工具、盲審錯誤及非預期遺失。工時包含等待、確認、重試與返工。由獨立覆核人重算 1 − 輔助總秒數 / 手動總秒數以及兩組錯誤率，另列未配對工作。兩組未完成或缺盲審時不報節省率。尚未驗證人工原生選擇器及真實 LV 離群資料供應端。

## 最終工程回歸

- 在隔離副本以 Python 3.11 跑 tests。初跑 761 項通過，缺選用 MCP 套件略過 1 項。依 requirements-mcp.txt 在測試環境補裝 mcp 後，重跑 762/762 通過。
- npm --prefix web test 初跑 548 項通過，1 項在匯出導覽可用前點擊。等候同一按鈕可用後再點擊，保留對衝突檔名、格式及禁止部分匯出的斷言，重跑 28 個檔案 549/549 通過。
- 另跑兩個工作台基準、五個本機服務基準、QC 和 QUE，Playwright 9/9。正式 bundle 的 VAL 另跑 3/3，真 X-AnyLabeling 1/1。以上數字只涵蓋所列的瀏覽器案例。
