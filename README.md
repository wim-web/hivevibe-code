# HiveVibe Code

<img src="Desktop/assets/HiveVibe-Code-logo-bold.png" alt="HiveVibe Code" width="160">

HiveVibe Code は、Mac 上のプロジェクトで AI コーディングエージェントと作業するためのアプリです。Codex、Claude Code、GitHub Copilot、OpenCode、Pi を使えます。

プロジェクトごとに会話を整理し、エージェントが変更したファイルの差分を確認できます。内蔵ターミナルでテストを実行できます。複数の作業を並行して進めるときは、Git のワークツリーを分けられます。

## インストール

1. [GitHub Releases](https://github.com/wim-web/tncode/releases) から `HiveVibe-Code.zip` をダウンロードします。
2. ZIP を展開し、`HiveVibe Code.app` を「アプリケーション」フォルダに移動します。

インストール後はアプリ内から更新できます。

## 最初の会話を始める

1. HiveVibe Code を開き、**サインイン…** から ChatGPT にサインインします。ほかのエージェントを使う場合は **設定 → プロバイダー** で設定します。
2. **プロジェクトを追加**（⌘O）で作業するフォルダを選びます。フォルダを指定せずに試す場合は **プロジェクトなしで始める** を選びます。
3. 入力欄でモデルを選び、依頼を書いて Return を押します。`@` を入力すると、プロジェクト内のファイルを指定できます。

ワークスペースは `~/.hvc` に保存されます。

## スクリーンショットを添付する

サイドバー左下のカメラボタン **「範囲を撮影」** をクリックして、撮りたい範囲をドラッグします。別のアプリを使っているときは **⌃⇧S** でポインタのある画面から始められます。マウスを離した後も、枠内をドラッグして移動、辺や角でサイズ変更、枠外で選び直しができます。Esc でキャンセルできます。

- **撮影して添付** を使うときは、表示中のスレッドから添付先を選びます。ウィンドウとプロジェクト名を確認して Return を押すと、そのスレッドの下書きに画像が加わります。送信は手動です。
- **撮影のみ** を選ぶと、右下に画像が浮かびます。入力欄かサイドバーのスレッドにドラッグすると直接添付できます。ウィンドウの余白や Dock のアプリアイコンに落とすと、添付先を選べます。PNG・JPEG のファイルも同様に扱えます。

ショートカットを別のアプリが使用中なら、**ファイル → 範囲を撮影…** から開始できます。初回に macOS が画面収録の許可を求めた場合は、システム設定の「プライバシーとセキュリティ」で許可してください。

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
