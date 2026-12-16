# HiveVibe Code

<img src="Desktop/assets/HiveVibe-Code-logo-bold.png" alt="HiveVibe Code" width="160">

HiveVibe Code は、Mac 上のプロジェクトで AI コーディングエージェントと作業するためのアプリです。Codex、Claude Code、GitHub Copilot、OpenCode、Pi を使えます。

プロジェクトごとに会話を整理し、エージェントが変更したファイルの差分を確認できます。内蔵ターミナルでテストを実行できます。複数の作業を並行して進めるときは、Git のワークツリーを分けられます。

## インストール

1. [GitHub Releases](https://github.com/wim-web/tncode/releases) から `HiveVibe-Code.zip` をダウンロードします。
2. ZIP を展開し、`HiveVibe Code.app` を「アプリケーション」フォルダに移動します。

バンドル ID が `dev.hivevibe.code` の旧版から `com.hivevibe.code` の正式版に移るときは、一度だけアプリを終了して上の手順で入れ替えてください。ワークスペースは引き続き `~/.hvc` を使います。以降はアプリ内から更新できます。

## 最初の会話を始める

1. HiveVibe Code を開き、**サインイン…** から ChatGPT にサインインします。ほかのエージェントを使う場合は **設定 → プロバイダー** で設定します。
2. **プロジェクトを追加**（⌘O）で作業するフォルダを選びます。フォルダを指定せずに試す場合は **プロジェクトなしで始める** を選びます。
3. 入力欄でモデルを選び、依頼を書いて Return を押します。`@` を入力すると、プロジェクト内のファイルを指定できます。

ワークスペースは `~/.hvc` に保存されます。詳しい使い方は[操作ガイド（英語）](docs/guide.md)をご覧ください。

## 開発者向け

<details>
<summary>ビルドと検証（macOS）</summary>

Xcode Command Line Tools、Node.js 26、npm を用意し、リポジトリのルートで依存パッケージをインストールします。

```sh
npm --prefix Server ci --ignore-scripts --omit=optional --omit=peer
```

```sh
npm --prefix Remote ci --ignore-scripts
```

```sh
npm --prefix Desktop ci --ignore-scripts
```

### プレビュー版のビルド

Intel Mac では署名ツール `rcodesign` を PATH に追加してください。Apple Silicon では自動で取得します。

```sh
npm --prefix Desktop run package:mac
```

プレビュー版は `dist/HiveVibe Code Preview.app`（バンドル ID は `com.hivevibe.code.preview`）に作成され、データは `~/.hvc-preview` に保存されます。初回ビルド時に `~/Library/Application Support/HiveVibe Code Signing/` に生成される秘密鍵は共有しないでください。

### ヘッドレス検証

依存パッケージのインストール後、アプリを起動せずに[PR と同じ検証](.github/workflows/verify.yml)を実行できます。

```sh
node scripts/verify-headless.mjs
```

配布の検証には上でビルドした成果物を使います。

```sh
npm --prefix Desktop run verify:release
```

キーチェーンの更新前後の動作は個別に検証できます。

```sh
npm --prefix Desktop run verify:keychain
```

</details>
