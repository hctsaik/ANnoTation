# 模型介面與候選生命週期

## Context

`annotation_web/segmentation_handoff.py` 和 `web/src/segmentationHandoff.ts` 負責整張影像交接。已檢查的 NativeApp `vision.mask.propose@1.0.0` 只接受 `roi_xyxy`。SegVision 自己的 MobileSAM 後端另有互動解碼與 mask prompt。不能將「可開啟 Segmentation」當作「可在畫布點選 SAM」的訊號。

## Goals / Non-Goals

框選、前景點起始、背景點修正及手工覆蓋必須可分別驗收。先以可替換的後端分開測試，再接真實環境。保持現有跨 App 任務格式，不把影像交給第三方服務，不改其他專案或安裝版。

## Decisions

1. 新增 `annotation_web/inline_sam.py` 定義 `capabilities`、`propose`、`refine`、`cancel`、`release`。由授權的 manifest/item 查原圖，輸入座標以顯示方向為準，整數框 `[x0,y0,x1,y1)`，點為整數像素 `{x,y,kind:"fg"|"bg"}`。檢查範圍、衝突與最多 64 點。無框時第一點必須為前景，若後端要求框，使用覆蓋整張影像的有效 ROI，明列支援限制。只有支援轉換原圖方向的後端可接旋轉 EXIF 輸入。
2. HTTP 共用 `/api/manifests/{manifest_id}/items/{item_id}/sam`。`GET .../capabilities` 回應 `{box,points,mask_prompt,reasons}`。`POST .../proposals` 傳 `{request_id,revision,roi_xyxy?,points,previous_id?,seed_shape_index?}`。`previous_id` 必須綁定同一會話、項目、版本和後端，舊提示用完整列表重播。已有形狀索引僅從已儲存文件取得，進入前先安全儲存或取消。首版回傳一筆 `{request_id,proposal_id,revision,mask_patch,score?,provider}`。候選採 add-mask-editing 的 MaskPatch，空遮罩拒絕。`POST .../cancel` 以 request_id 取消，重送冪等。沿用本機 token，拒絕任意檔案路徑。
3. 本機宿主適配器只在相容 SDK、合法工作階段 grant 及模型可用時啟用。先由 `NativeAppClient.resolve_capability` 查證，`invoke_capability` 綁定 grant、相對路徑與媒體型別，工作輪詢與取消有界。v1 box-only provider 限 8-bit PNG/JPEG、最長邊 2048，僅用於已允許的本機評估。回傳 `row-major-packbits-little-zlib-base64-v1` 須限量解壓至 `ceil(W*H/8)` bytes，逐列 little bit order，校驗尺寸與模型識別後轉遮罩。若現有宿主沒授予該能力，保持停用並記錄缺口。
4. 點修正使用已安裝的相容 SegVision backend，透過獨立 worker 包裝 `encode/decode/release` 與支援時的 `mask_prompt_from_binary`。參考 SegVision 的 `providers/mobile_sam_torch_cpu.py`，不把框服務的 packbits 當成 logits。跨後端須重新編碼，無合法初始狀態則由提示重算。保留一個活動 session，換圖、取消、90 秒逾時或閒置 5 分鐘釋放。未配置時回報 unsupported，不宣稱點修正完成。
5. `web/src/InlineSamPanel.tsx` 和畫布共用 `idle → pending → preview → accepted/cancelled`。每次更新帶有單調遞增請求序號及目前形狀 ID/草稿代數。只接受最後一個回覆。以「加筆集合、擦除集合」對結果做最後覆蓋，最後一筆優先，再核對目前所有點；違規、空值、逾時回退至前一有效候選。畫面標明新增或取代對象，按 Enter 確認、Esc 取消。未接受不啟動自動儲存，已接受走正常 commit 與儲存策略。關閉與切圖先結束或取消。禁止把純 mask 靜默送給只收 polygon 的交接。

## Risks / Trade-offs

真實宿主、權重及互動後端是可用性條件。缺少時可完成手動工具和離線測試，真機驗收維持未勾選。不得用手繪遮罩或固定回傳值冒充推論。
