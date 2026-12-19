## Purpose

讓工作台能可靠分辨尚未檢查的影像、人工確認的正常樣本與已完成核驗的資料，並確保切換影像、重新開啟和匯出訓練資料時沿用同一份判定。

## ADDED Requirements

### Requirement: REV-01 工作狀態與既有審核相容

系統 SHALL 為每張圖傳回唯一的工作狀態，分別處理是否有物件、是否人工確認正常與是否已核驗。

#### Scenario: REV-01A 空圖與舊資料

- **WHEN** 讀取依序為缺標註檔、空 shapes、單框、舊 rejected、舊 approved 單框及舊 approved 有效負樣本的六張圖
- **THEN** 狀態依序為 unlabeled、unlabeled、labeled、needs_review、verified、verified，只有最後一張 review_negative 為真，讀取不修改原檔

#### Scenario: REV-01B 人工確認與核驗

- **WHEN** 對未標註的可讀空圖依次確認正常、重新開啟、核驗、重設
- **THEN** 依次得到 negative、negative、verified、unlabeled，核驗時仍是負樣本，重設後不再是負樣本

### Requirement: REV-02 決策保護

系統 SHALL 在同一個寫入鎖內檢查版本與合法轉移，拒絕不安全操作並保留已儲存的圖形。

#### Scenario: REV-02A 無效操作

- **WHEN** 對有圖形的圖要求確認正常、對未確認空圖直接核驗，或用過期 work_revision 送出決策
- **THEN** 回 409，既有審核、LabelMe 和分類內容均不變，使用者可重新載入比對

#### Scenario: REV-02B 失效與排除

- **WHEN** 修改已核驗影像的標註內容，或重新掃描一張有原因的明確排除影像
- **THEN** 前者不再核驗且不得沿用負樣本判定，後者仍是 excluded，只有明確重設才解除

### Requirement: REV-03 在標注工作台完成決策

工作台 SHALL 顯示狀態、原因及六種篩選，並只在當下可執行核驗時接受「確認並下一張」。

#### Scenario: REV-03A 有效核驗

- **WHEN** 使用者在已存檔、可寫、無進行中操作的 labeled 或 negative 影像執行 Shift+Enter
- **THEN** 成功回應後才移到原篩選順序的下一張，最後一張留在原圖，顯示已核驗

#### Scenario: REV-03B 阻止錯誤前進

- **WHEN** 仍在編輯、輸入文字、處於交接或唯讀中，或核驗請求失敗
- **THEN** 不切換影像，不丟失草稿，無效命令不寫檔，失敗時顯示可操作的原因

### Requirement: REV-04 匯出資格與預覽一致

系統 SHALL 讓所有 React 匯出格式共用對應政策的有效狀態，並在寫出前重驗預覽版本。

#### Scenario: REV-04A 訓練名單

- **WHEN** 六種狀態各一張，verified 為有效負樣本，labeled 為可輸出的框，選 qualified 偵測匯出
- **THEN** 一般名單僅含 labeled、negative、verified，負樣本數為二，僅核准時只含 verified。明確排除在相容模式也不輸出

#### Scenario: REV-04B 預覽過期

- **WHEN** 匯出預覽完成後將其中一張改為排除，再使用原 scope_revision 匯出
- **THEN** 回應 scope_changed，不建立輸出檔，重新預覽可見更新的名單與原因
