# HiveVibe Code 刷新資料

**委譲**　[プレビューで仕事を頼む](../Desktop/README.md#assistantに仕事を頼む)　[Assistant への依頼を完了報告まで通すための引き継ぎ](delegation/handoff.md)　[今回必要な設定画面の範囲](delegation/handoff.md#settings)

[複数のThreadを使うプレビュー版を起動・検証する](../Desktop/README.md)

[一式を開く](index.html)　[最終モック](hvc-final-mock.html)　[ドメインモデル](domain-model.html)　[回答表](answers.xlsx)　[回答原本](answers.json)　[技術構成と採用理由](architecture.md)

**基本ユースケース**　[Assistantに一度頼んで、元の会話で結果を受け取るまで](coordinator-threads.md)　[統合時の食い違い](coordinator-threads.md#統合時の食い違い)　[指示と記憶の適用範囲](coordinator-threads.md#指示と記憶の適用範囲)

**委譲の仕様と検証**　[委譲のドメインモデルと形式検証の判断](delegation/README.md)　[16 の状態遷移図](delegation/transitions.md)　[完了報告と追加指示が交差する例](delegation/completion/README.md)

詳細　[担当選択と委譲の比較](assistant-coordinator.md)　[設定項目と適用範囲](settings.md)　[設定モック](settings-mock.html)

**採用内容の判断では、本人の回答とその後の明示的な決定を優先する。** モックは操作を確認するための原版。たとえばアーカイブ後も作業フォルダを残す。モックに現れない機能も、非表示を理由に廃止しない。

## ドメインモデル

![全体図](overview.svg)

![Thread詳細](thread-detail.svg)

## 本人の回答

回答原本は第114版。回答表の3シート目で各操作の回答元を開ける。

| 対象 | 回答 |
| --- | --- |
| 最初の12問に対応する86操作 | 9問の選択と3問の自由記述を原文で収録 |
| 残る269操作のうち40機能・210操作 | 必要 |
| 同じく11機能・59操作 | 機能を残して使い方を見直す |

## この対話で決まったこと

**相談相手と仕事**　[Claude Duet](https://support.claude.com/en/articles/17631495-get-started-with-claude-duet)と[Claude Projects](https://code.claude.com/docs/ja/claude-projects)を参考にする。本人専属のAssistantはPJをまたいで相談を受け、必要に応じて担当Coordinatorに依頼する。本人はCoordinatorにも個別のThreadにも直接入れる。

**依頼の受け取り先**　Assistantからの新しい依頼は、本人が宛先を指定しなければ、担当PJで最後に使ったCoordinatorとの会話に届く。追記と再送は元の依頼を受け取った会話に届ける。依頼ごとに受付用の会話は作らない。Coordinatorは内容に応じて、その場で回答するか、既存の作業Threadに追記するか、新しい作業Threadを起動する。

**担当の選択と指示**　登録済みの全PJが依頼先の候補になる。設定画面の「Coordinatorへの指示」は、デフォルトをPJごとに上書きできる。設定文はCoordinatorだけに適用し、Assistantや作業Threadには渡さない。本人が今回の依頼で指定した条件は引き継ぐ。

**作業の確認と報告**　作業Threadが成果物を確認する。Coordinatorは作業中の質問やレビュー指摘を受け、担当と調整し、本人に判断を仰ぐ必要があるかを決める。必要な場合は状況・選択肢・影響・推奨理由を添えて元の会話で尋ねる。Assistant経由なら結果も同じチャットに返す。独立レビューは本人の依頼やCoordinatorへの指示に応じて別のThreadが担当する。

**担当ごとの権限**　Assistant、Coordinator、作業Threadは、それぞれに設定された権限で動く。たとえばAssistantが「会話のみ」でも、本人が頼んだ編集を「フルアクセス」の作業Threadに任せられる。逆に作業Threadが「会話のみ」なら編集できない。「調査だけ」など本人が指定した制約は全員が守る。

**ProjectとMemoryの関係**　Coordinatorは担当Projectと、そのPJ用のMemoryを1つずつ持つ。Assistantも自分専用のMemoryを1つ持つ。ハーネスやモデルを変更しても担当PJのCoordinatorとそのMemoryは変わらない。

**PJ内での記憶の共有**　共有メモリはすべてのPJで常にオン。切り替え設定は設けない。CoordinatorとそのPJの全作業Threadが同じMemoryを直接読み書きする。作業Threadごとに専用のMemoryは持たない。本人はCoordinatorとの相談でも作業Threadでも「覚えて」「忘れて」と頼める。

**会話履歴とMemory**　各Threadは自分の会話履歴を使って作業を続ける。他のThreadの会話は自動共有しない。Coordinatorは今回の依頼に必要な情報を作業Threadに渡す。

**次の作業への引き継ぎ**　[Claude Projectsのクラウドスレッド](https://code.claude.com/docs/ja/claude-projects)と同様に、新しい作業Threadは所属PJの `MEMORY.md` を索引として読み、必要に応じて詳細のMarkdownファイルを開く。たとえば「このPJの通知は4秒で消す。覚えておいて」と伝えると、同じPJの次の作業にも反映される。ほかのPJやAssistant専用のMemoryは変わらない。

**同時に更新するとき**　書き込む前に対象のメモの最新版を読む。読んだ後に別の更新が入った場合、HVCは古い版に基づく上書きを拒否する。書き手は最新版を読み直して変更内容を見直す。PJ全体の方針との整合性までは自動で判定しない。

**書き手を絞る場合**　「作業Threadは残したい内容をCoordinatorに伝え、Coordinatorが書く」とPJの指示で指定できる。これは任意の運用ルールで、作業Threadの書き込み権限は変わらない。

**共通のThread**　Assistantとの相談、Coordinatorとの相談、個別作業をすべてThreadとして扱う。全体図ではThreadにまとめ、内部の関係はThread詳細に示す。

**発言と実行**　Messageは本人やAIの1つの発言。TurnはAIの1回の実行。Threadはそれぞれを記録する。実行中の追加指示と、まだ実行に渡っていない予約を区別する。

**AgentとHarness**　Agentは作業するAI。すべてのAI実行はHarnessを介する。役割で固定せず、CodexとClaude Codeはそのまま使う。ModelやEffortはハーネスが対応する範囲で選べる。同じThreadでAIを切り替えられる。Sessionはハーネス側の実装概念。

**決定の記録**　PJのMemoryにはハイブリッド方式（C）で記録する。AIが本人の発言から明確な決定を自動記録し、曖昧なものは候補に留める。候補を決定として扱わない。Contextは今回のTurnでAIが使う情報。

**本人の判断**　AIの返答が完了したこと、実行が終わったこと、本人が読んだこと、対応を終えたことを分けて扱う。既読だけで対応済みにはしない。

## 選択・自由記述から確定した方針

**Q01　ターミナル**　作業ごとの下部に端末を集約。複数グループと各組の最大4分割を残し、右側の端末も統合する。

**Q02　並べて相談**　親の文脈を引き継ぐ。独立した仕事は通常の新規作成から始める。

**Q04　作業の再開**　窓ごとにタブと分割配置を復元。重い表示は開いたときに読み込み、コマンドは再実行しない。

**Q05　一覧のカスタマイズ**　その後の決定により、今回は既存APIで標準画面を作る。汎用Custom UI基盤は保留。生成画面の操作はQ09を適用する。

**Q06　あとで見る**　「あとで見る」に統一。ワンクリックで期限なし、必要なときに日時を指定する。

**Q07　作業中の送信**　既定の送り方の設定と、送信ごとに割り込み・予約を切り替える操作の両方を残す。

**Q08　Coordinator**　入力中のリアルタイム判定と正規表現による振り分けは採用しない。宛先の判定と着手を区別する。

**Q09　AIが作る画面**　選択結果を会話に渡し、事前に許可したHVC操作も使える。選択だけでは送信・実行許可は成立しない。

**Q10　マージ後の整理**　自動整理の条件と設定を維持。PR終了が理由なら全関連PRの終了を確認し、下書きや残作業がある会話を残す。

**Q11　依頼外の変更**　依頼外の変更は、戻すための差分を提案してから本人の確認を経て反映する。

**Q12　アーカイブ**　アーカイブ後も履歴と作業フォルダは残し、復元できるようにする。

設計原則と本人の回答原文は [index.html](index.html) に収録。最終モックのAI応答、音声、端末、GitHub連携はデモ用の動作。
