# HiveVibe Code

<img src="Desktop/assets/HiveVibe-Code-logo-bold.png" alt="HiveVibe Code" width="160">

HiveVibe Code は、Mac 上のプロジェクトで AI コーディングエージェントと作業するためのアプリです。Codex、Claude Code、GitHub Copilot、OpenCode、Pi を使えます。

プロジェクトごとに会話を整理し、エージェントが変更したファイルの差分を確認できます。内蔵ターミナルでテストを実行できます。複数の作業を並行して進めるときは、Git のワークツリーを分けられます。

## インストール

1. [GitHub Releases](https://github.com/wim-web/tncode/releases) から `HiveVibe-Code.zip` をダウンロードします。
2. ZIP を展開し、`HiveVibe Code.app` を「アプリケーション」フォルダに移動します。

## 最初の会話を始める

1. HiveVibe Code を開き、**サインイン…** から ChatGPT にサインインします。ほかのエージェントを使う場合は **設定 → プロバイダー** で設定します。
2. **プロジェクトを追加**（⌘O）で作業するフォルダを選びます。フォルダを指定せずに試す場合は **プロジェクトなしで始める** を選びます。
3. 入力欄でモデルを選び、依頼を書いて Return を押します。`@` を入力すると、プロジェクト内のファイルを指定できます。

ワークスペースは `~/.hvc` に保存されます。詳しい使い方は[操作ガイド（英語）](docs/guide.md)をご覧ください。

## 開発者向け

<details>
<summary>ソースからビルドする手順（macOS）</summary>

Xcode Command Line Tools、Node.js 26、npm を用意し、リポジトリのルートで次のコマンドを順に実行します。Intel Mac では署名ツール `rcodesign` を PATH に追加してください。Apple Silicon では自動で取得します。

```sh
npm --prefix Sidecar ci --ignore-scripts --omit=optional --omit=peer
```

```sh
npm --prefix Remote ci --ignore-scripts
```

```sh
npm --prefix Desktop ci --ignore-scripts
```

```sh
npm --prefix Desktop run package:mac
```

プレビュー版は `dist/HiveVibe Code.app` に作成され、データは `~/.hvc-preview` に保存されます。初回ビルド時にローカル署名鍵を生成します。詳細は[ビルドと検証](docs/electron.md)をご覧ください。

</details>

[サードパーティライセンス](ThirdPartyNotices)
