@notion @auto-start
Feature: Notionの会議ノートから会議ボードが自動で作られる
  誰も何も操作しなくても、Notionで会議ノートの文字起こしが始まると会議ボードが作られ、
  そのリンクがNotionのページに貼られる。

  @G1a @SPEC-DET-01 @SPEC-DET-03 @SPEC-DET-04 @SPEC-DET-06
  Scenario: Notionからの通知で会議が始まり、ボードのリンクがページに貼られる
    Given Notionのページ「G1 Webhook 定例」で会議ノートの文字起こしが始まっている
    Then Notionが何も知らせていないうちは、そのページにボードのリンクは貼られていない
    When Notionがそのページの更新を署名付きで知らせる
    Then ボードのリンクがNotionのページに1件だけ貼られる
    And 貼られたリンクはNotionのページ上の囲みブロックである
    And サーバーに保存された状態で、会議のタイトルは「G1 Webhook 定例」である
    And サーバーに保存された状態で、会議の状態は「進行中」である
    When Notionがそのページの更新を署名付きで知らせる
    Then Notionのページのボードのリンクは1件のままである
    When 秘密のパスを含まない宛先にNotionの通知を装った要求が届く
    Then その要求は何も明かさずただの「見つかりません」として扱われる
    When 佐藤が会議のボードを開く
    Then 佐藤の画面に会議名「G1 Webhook 定例」が表示される
    And 佐藤の画面のヘッダーに「LIVE」と表示される

  @G1b @SPEC-DET-05
  Scenario: 通知が来なくても、定期巡回が会議ノートを見つけてボードのリンクを貼る
    Given Notionのページ「G1 Sweep 定例」で会議ノートの文字起こしが始まっている
    Then Notionが何も知らせていないうちは、そのページにボードのリンクは貼られていない
    When 定期巡回が走る
    Then 定期巡回が会議を1件以上作った
    And ボードのリンクがNotionのページに1件だけ貼られる
    And サーバーに保存された状態で、会議のタイトルは「G1 Sweep 定例」である
    And サーバーに保存された状態で、会議の状態は「進行中」である
    When 定期巡回が走る
    Then Notionのページのボードのリンクは1件のままである
    When 田中が会議のボードを開く
    Then 田中の画面に会議名「G1 Sweep 定例」が表示される
