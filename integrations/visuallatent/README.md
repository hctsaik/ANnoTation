# LV 與 Annotation 的 SAM 遮罩交接

[LV 修補檔](annotation-sam-readback.patch) 適用於 VisualLatent 0.2.13 的原始碼。日常版 0.2.14 已包含這項修正。兩個版本的差異包含 CleanLab 讀回遮罩的處理、錯誤提示和回歸測試。

在 LV 0.2.13 的乾淨原始碼目錄執行以下命令，將 `PATCH` 設成此修補檔的絕對路徑。檢查未通過時請先核對版本。套用後須重新打包 LV。

```sh
git apply --check "$PATCH" && git apply "$PATCH"
PYTHONPATH=scripts python3 -m pytest -q tests/test_cleanlab_sam_readback.py
```

NativeApp 須支援保存和恢復 LV 交接批次的限定授權。Annotation 只會恢復同一路徑、同一批次和相同影像內容的授權。如果舊批次從未保存授權，請從 LV 重新送出。

在 CleanLab 選取下一批，按「送副本至 Annotation」。在 Annotation 選擇「SAM 遮罩」，用框提示或前景點產生候選，按「接受遮罩」及「保存並返回 LV」。在 LV 核對類別和框後，按「確認採用回傳框」。

Annotation 保留原始 LabelMe 遮罩。LV 偵測工作流只讀取二值遮罩的非零像素外接框，並使用該批次的類別順序轉為 YOLO 座標。空遮罩、超出原圖的座標、尺寸不符或未列入批次的類別都會被拒收。
