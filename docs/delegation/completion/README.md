# 要約後に追加指示が届いたら、完了と伝えてよいか

[全体の判断](../README.md)　[状態遷移図](../transitions.md)　[検査したモデル](Completion.tla)

**訂正を受け付けた後に、訂正前の要約で完了を伝えてはいけない。** 要約時に最新の報告を集めても、元の会話に掲載するまでに指示が変わり得る。掲載を確定する操作の中で、要求中の版と要約に使った版の一致を確認する案を採る。

## 二つの案の比較

一つの依頼に必須作業 A、B がある。B は一度報告する。A は一度だけ訂正され得る。A の作業終了と報告到着を分け、報告の重複と順序逆転を許した。要約時の確認は両案で同じ。TLA+ の `Recheck` で掲載時の照合だけを変え、TLC で到達できる状態を調べた。

| 掲載時の扱い | TLC の状態数 / 遷移数 | 結果 | 実装上の違い |
| --- | --- | --- | --- |
| [照合しない](unchecked/report.md) | 28 / 62 | 6 手で旧版の掲載に到達 | 保存が単純。要約後の訂正を見逃す |
| [照合する](guarded/report.md) | 25 / 56 | この範囲で違反なし | 比較と掲載を一緒に確定する必要がある。古い要約は作り直す |

検査した条件は、変数が範囲内にあること（`Types`）、必須の報告を受領していること（`AllRequired`）、掲載版が現在の要求版と一致すること（`CurrentAtPublish`）。終了後には何も変えない `Done` がある。どちらの案にも、次に可能な遷移が一つもない状態はなかった。これは作業が必ず進むことまでは意味しない。

## 状態図

### 要約時だけ照合

![古い版を掲載する経路がある状態図](unchecked/chart.svg)

9 状態、14 本の矢印。同じ表示に留まる 34 遷移を省略。[Mermaid 原本](unchecked/chart.mmd)

<details>
<summary>Mermaid を表示</summary>

```mermaid
---
title: "追加指示と完了報告"
---
stateDiagram-v2
  state "Legend" as legend {
    lg0: 掲載
    lg1: 準備
    lg2: 保留
    lg3: 集約
    lg4: Breaks CurrentAtPublish
    lg5: Path to the CurrentAtPublish bug
  }
  class lg0 teal
  class lg1 blue
  class lg2 orange
  class lg3 purple
  class lg4 breaks
  class lg5 bugPath
  s0: A と B の報告待ち
  s1: A の最新報告待ち
  s2: B の報告待ち
  s3: 両方の報告が到着
  s4: 掲載待ち
  s5: 最新の結果を掲載
  s6: A の再報告待ち
  s7: 旧版を誤って掲載
  s8: 要約の更新待ち
  [*] --> s0
  s0 --> s0: A の作業終了
  s0 --> s1: B の報告を受信
  s0 --> s2: A の報告を受信
  s2 --> s0: A に追加指示
  s2 --> s3: B の報告を受信
  s1 --> s3: A の報告を受信
  s3 --> s1: A に追加指示
  s3 --> s4: 結果を要約
  s4 --> s5: 元の会話に掲載
  s4 --> s6: A に追加指示
  s6 --> s7: 元の会話に掲載
  s6 --> s8: A の報告を受信
  s8 --> s4: 要約を更新
  s8 --> s7: 元の会話に掲載
  classDef breaks fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834
  class s0 purple
  class s0 bugPath
  class s1 purple
  class s2 purple
  class s2 bugPath
  class s3 purple
  class s3 bugPath
  class s4 blue
  class s4 bugPath
  class s5 teal
  class s6 orange
  class s6 bugPath
  class s7 teal
  class s7 breaks
  class s7 bugPath
  class s8 orange
```

</details>

### 掲載時にも照合

![要約を更新してから掲載する状態図](guarded/chart.svg)

8 状態、11 本の矢印。同じ表示に留まる 32 遷移を省略。[Mermaid 原本](guarded/chart.mmd)

<details>
<summary>Mermaid を表示</summary>

```mermaid
---
title: "追加指示と完了報告"
---
stateDiagram-v2
  state "Legend" as legend {
    lg0: 掲載
    lg1: 準備
    lg2: 保留
    lg3: 集約
  }
  class lg0 teal
  class lg1 blue
  class lg2 orange
  class lg3 purple
  s0: A と B の報告待ち
  s1: A の最新報告待ち
  s2: B の報告待ち
  s3: 両方の報告が到着
  s4: 掲載待ち
  s5: 最新の結果を掲載
  s6: A の再報告待ち
  s7: 要約の更新待ち
  [*] --> s0
  s0 --> s1: B の報告を受信
  s0 --> s2: A の報告を受信
  s2 --> s0: A に追加指示
  s2 --> s3: B の報告を受信
  s1 --> s3: A の報告を受信
  s3 --> s1: A に追加指示
  s3 --> s4: 結果を要約
  s4 --> s5: 元の会話に掲載
  s4 --> s6: A に追加指示
  s6 --> s7: A の報告を受信
  s7 --> s4: 要約を更新
  class s0 purple
  class s1 purple
  class s2 purple
  class s3 purple
  class s4 blue
  class s5 teal
  class s6 orange
  class s7 orange
```

</details>

<details>
<summary>表示条件・反例・訂正版の到達確認</summary>

[表示用の名前とグループ](view.mjs)で、同じ見え方の状態をまとめた。図は到達可能な遷移を示す。各時点で可能な操作は [TLA+ の条件](Completion.tla)で決まる。同じ表示に留まる遷移は、反例の経路上にあるものを除き省略される。例えば A が終了して報告を待つ間、古い報告や重複の受信、掲載後の待機が該当する。表示関数で特定の操作を非表示にはしていない。

`CurrentAtPublish` 違反の最短経路は **① A の作業終了 → ② A の報告受信 → ③ B の報告受信 → ④ 要約 → ⑤ A に追加指示 → ⑥ 旧版を掲載**。⑤で要求が第 2 版になり、掲載された要約は第 1 版のままになる。

9 手の経路を再現する場合は、照合する案のコピーで `Edit` の条件に `/\ draft = 1` を加える。モジュールの末尾の区切りの前に `NotPublished2 == published # 2`、設定ファイルに `INVARIANT NotPublished2` を追記する。この追加条件だけが破れると、第 2 版を掲載できる経路を読める。

</details>

## この実験で言える範囲

- 実装前の設計上の反例。製品には自動委譲の処理がまだない。既存の Turn 遷移の証明とは対象が異なる。
- A の指示の版を 1 と 2 に限り、B は報告受信までを一つの操作とした。最初の掲載でこの依頼を閉じる。報告の宛先・担当の交代・複数 PJ・レビュー・中止・再起動・失敗・承認・通信断は表現していない。
- 同じ報告が何度でも届き得る。実行順の公平性や必ず掲載に至る性質は検査していない。掲載の原子性と一度だけの掲載はモデルの前提。
- 次の検査では対象作業の増減、指示と成果物の版、レビュー結果の版、掲載先の応答消失を足す。

## 再現

リポジトリ直下で実行する。pstack の `statechart` スキルの `scripts/statechart` を PATH から実行できる環境を使うか、環境変数 `STATECHART` にその絶対パスを指定する。初回はツールが mise を使って Java と TLC を取得する。各コマンドは別々の一時ディレクトリで検査し、Mermaid とレポートを出力する。掲載した SVG は各 Mermaid から Pele 1.9.0 で描画した。

照合しない案の終了コードは 1。上の反例が出る。

```sh
d=$(mktemp -d) && cp docs/delegation/completion/Completion.tla docs/delegation/completion/unchecked.cfg docs/delegation/completion/view.mjs "$d/" && (cd "$d" && "${STATECHART:-statechart}" Completion.tla --config unchecked.cfg --view view.mjs --out "$d/unchecked")
```

照合する案の終了コードは 0。

```sh
d=$(mktemp -d) && cp docs/delegation/completion/Completion.tla docs/delegation/completion/guarded.cfg docs/delegation/completion/view.mjs "$d/" && (cd "$d" && "${STATECHART:-statechart}" Completion.tla --config guarded.cfg --view view.mjs --out "$d/guarded")
```
