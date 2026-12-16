/**
 * Scripted Japanese demo meeting for `npm run dev -- --demo` and the E2E suite. Written for the
 * offline `DemoSummarizer` (one cue per line, see its rule table): three topics, an either-or
 * issue with a real disagreement, a tentative decision that is reversed later from another
 * topic, an issue whose options are combined, a tangent, and actions with owners and dues.
 */
export interface DemoScript {
  title: string;
  lines: Array<{ speaker: string; text: string }>;
}

// Stryker disable StringLiteral,ArrayDeclaration,ObjectLiteral: demo content (prose); what it turns into is pinned by the end-to-end test of the demo summarizer
export const DEMO_SCRIPT: DemoScript = {
  title: '定期購入機能 リリース判定ミーティング',
  lines: [
    { speaker: '佐藤', text: 'それでは始めます。最初に、リリース時期について話しましょう。' },
    { speaker: '佐藤', text: '定期購入のリリース時期は、どちらにしますか？' },
    { speaker: '佐藤', text: '案は二つで、どちらか一方を選びます。' },
    { speaker: '鈴木', text: 'A案は、11月24日に全店で一斉リリースです。' },
    { speaker: '田中', text: 'B案は、まず5店舗で試して12月に段階リリースです。' },
    { speaker: '鈴木', text: 'A案のメリットは、年末商戦に間に合うことです。' },
    { speaker: '田中', text: 'ただ、A案は決済の結合テストが終わらない懸念があります。' },
    { speaker: '鈴木', text: 'その懸念については、テスト要員を2名増やせば対応できます。' },
    { speaker: '高橋', text: 'データでは、年末商戦が売上の3割を占めるので、A案の根拠になります。' },
    { speaker: '田中', text: 'B案のメリットは、不具合の影響を5店舗に抑えられることです。' },
    { speaker: '鈴木', text: 'B案には反対です。年末商戦を逃します。' },
    { speaker: '佐藤', text: 'A案とB案は、商機と品質で対立していますね。' },
    { speaker: '高橋', text: '障害が出たときの返金対応が追いつかないリスクがあります。' },
    { speaker: '佐藤', text: 'では、A案でいきましょう。年末商戦を優先します。' },
    { speaker: '鈴木', text: '結合テストの増員は私が担当して、今週金曜までに手配します。' },
    { speaker: '佐藤', text: '次の議題は、告知とキャンペーンです。' },
    { speaker: '佐藤', text: '告知の手段はどれにしますか？ 組み合わせてもかまいません。' },
    { speaker: '山本', text: 'メール案は、既存会員への一斉配信です。' },
    { speaker: '山本', text: 'アプリ案は、プッシュ通知で初回割引を知らせます。' },
    { speaker: '高橋', text: 'アプリ案のメリットは、開封率が高いことです。' },
    { speaker: '田中', text: 'メール案は、配信停止が増えるかもしれないという懸念があります。' },
    { speaker: '山本', text: 'そういえば、ポイント制度の刷新も気になりますが、脱線なので別途話しましょう。' },
    { speaker: '佐藤', text: '両方でいきましょう。メール案とアプリ案を組み合わせます。' },
    { speaker: '山本', text: '告知文の下書きはやります。来週水曜までに共有します。' },
    { speaker: '高橋', text: 'キャンペーンの予算上限は未定です。' },
    { speaker: '佐藤', text: '次の議題は、サポート体制です。' },
    { speaker: '高橋', text: '前提として、問い合わせ窓口は平日10時から18時だけです。' },
    { speaker: '高橋', text: '事実として、先月の負荷試験では決済APIが想定の6割で頭打ちでした。' },
    { speaker: '田中', text: '先ほどのリリース時期の話に戻りますが、やっぱりA案は見直しが必要です。負荷試験では一斉リリースに耐えられません。' },
    { speaker: '鈴木', text: 'それなら、たぶんB案でいきましょう。段階リリースなら負荷を見ながら広げられます。' },
    { speaker: '佐藤', text: 'B案に切り替えるなら、5店舗の選定を誰がやるかは要確認です。' },
    { speaker: '佐藤', text: 'サポート窓口の受付時間は、どうしますか？' },
    { speaker: '高橋', text: 'チャット案は、有人チャットを20時まで延長します。' },
    { speaker: '山本', text: 'FAQ案は、よくある質問を整備して自己解決を促します。' },
    { speaker: '田中', text: 'チャット案は、夜間の人員をどう確保するかが未定です。' },
    { speaker: '高橋', text: 'FAQ案に賛成です。問い合わせ履歴からすぐに作れます。' },
    { speaker: '山本', text: 'FAQの整備は私が担当します。11/20までに終えます。' },
    { speaker: '田中', text: '5店舗の選定は、TODOとして私が持ちます。' },
    { speaker: '佐藤', text: '受付時間は今日は結論を出さず、次回に持ち越します。' },
    { speaker: '佐藤', text: '以上です。ありがとうございました。' },
  ],
};
