@board @presence @security
Feature: 参加者が互いに見える
  同じボードを開いている人は名前で見え、選んでいるカードも伝わる。
  表示名は常に文字として扱われ、悪意のある名前でも何も実行されない。

  @V4 @SPEC-RT-09
  Scenario: 参加者は名前で見え合い、悪意のある表示名は文字のまま表示されてダイアログも出ない
    Given 会議「デモ会議」が始まり、ボードのリンクがNotionのページに貼られている
    And デモ会議の1行目から14行目が話され、AIが整理していずれかの論点が仮決定になる
    And 佐藤が会議のボードをマップ表示で開く
    And 『<img src=x onerror=alert(1)>』が会議のボードをマップ表示で開く
    Then 佐藤の画面に『<img src=x onerror=alert(1)>』の参加者アイコンが表示される
    And 『<img src=x onerror=alert(1)>』の画面に佐藤の参加者アイコンが表示される
    # 悪意のある名前の人がカードを選び、決定を確定する
    When 『<img src=x onerror=alert(1)>』のマップは、ライブ追従を切って全体が見える状態になっている
    And 佐藤のマップは、ライブ追従を切って全体が見える状態になっている
    And 『<img src=x onerror=alert(1)>』が選択肢カード「A案」を選ぶ
    Then 佐藤の画面に「<img src=x onerror=alert(1)>が選択中」と表示される
    When 『<img src=x onerror=alert(1)>』が論点の枠「リリース時期の問い」の「決定の確認」の枠の「確定」ボタンを押す
    Then 佐藤の画面に「<img src=x onerror=alert(1)>が確定」と表示される
    And サーバーに保存された状態で、論点「リリース時期の問い」の確定者は「<img src=x onerror=alert(1)>」である
    And 佐藤の画面には名前から作られた要素もイベント属性もない
    And 『<img src=x onerror=alert(1)>』の画面には名前から作られた要素もイベント属性もない
    # 遅れて鳴るアラートがないか、サーバーを一往復させて確かめる
    When デモ会議の15行目が話される
    Then 佐藤の画面にアクションカード「テスト増員のアクション」が表示される
