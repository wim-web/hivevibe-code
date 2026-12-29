# HiveVibe Code

<img src="Desktop/assets/HiveVibe-Code-logo-bold.png" alt="HiveVibe Code" width="160">

HiveVibe Code は、Mac 上のプロジェクトで AI コーディングエージェントと作業するためのアプリです。Codex、Claude Code、GitHub Copilot、OpenCode、Pi を使えます。

プロジェクトごとに会話を整理し、エージェントが変更したファイルの差分を確認できます。内蔵ターミナルでテストを実行できます。複数の作業を並行して進めるときは、Git のワークツリーを分けられます。

## インストール

1. [GitHub Releases](https://github.com/wim-web/hivevibe-code/releases) から `HiveVibe-Code.zip` をダウンロードします。
2. ZIP を展開し、`HiveVibe Code.app` を「アプリケーション」フォルダに移動します。

インストール後はアプリ内から更新できます。

## 最初の会話を始める

1. HiveVibe Code を開き、**サインイン…** から ChatGPT にサインインします。ほかのエージェントを使う場合は **設定 → プロバイダー** で設定します。
2. **プロジェクトを追加**（⌘O）で作業するフォルダを選びます。フォルダを指定せずに試す場合は **プロジェクトなしで始める** を選びます。
3. 入力欄でモデルを選び、依頼を書いて Return を押します。`@` を入力すると、プロジェクト内のファイルを指定できます。

ワークスペースは `~/.hvc` に保存されます。

## スマホから接続する

Mac で **設定 → リモートアクセス → 接続方式** を開き、**Tailscale** または **WebRTC** を選びます。リモートアクセスがオンでも切り替えられます。現在の接続は切れますが、ペアリングは方式ごとに残ります。WebRTC を初めて選ぶと、設定のためリモートアクセスがオフになります。

- **Tailscale** が初期設定です。両方の端末を同じ tailnet に接続して使います。
- **WebRTC（試験機能）** はスマホのブラウザから使えます。専用アプリや VPN は不要です。初回は **Cloudflare を設定** を押し、ブラウザで承認します。アプリが自分の Cloudflare アカウントに Worker を公開し、TURN キーを作成します。[Mac を追加するときは、登録済みのどの Mac からでも承認できます](Remote/worker/README.md#mac-を追加する)。

リモートアクセスをオンにして **デバイスをペアリング** を押し、スマホで QR コードを読み取ります。Mac に表示された 8 桁のコードを 5 分以内に入力してください。外出中も Mac を起動したまま、HiveVibe Code を開いておきます。端末を紛失した場合は Mac のデバイス一覧から削除してください。

WebRTC で複数の Mac を使うときは、接続したい Mac ごとにペアリングします。スマホのスレッド一覧で **設定 → ペアリング済みの Mac** を開くと、接続先を切り替えられます。登録後は接続先の Mac だけを起動しておけば使えます。

## スクリーンショットを添付する

サイドバー左下のカメラボタン **「範囲を撮影」** をクリックして、撮りたい範囲をドラッグします。別のアプリを使っているときは **⌃⇧S** でポインタのある画面から始められます。マウスを離した後も、枠内をドラッグして移動、辺や角でサイズ変更、枠外で選び直しができます。Esc でキャンセルできます。

- **撮影して添付** を使うときは、添付先のスレッドを選びます。画面に表示中のスレッドが先に並び、ほかのスレッドも名前やプロジェクト名で検索できます。一覧の下の **新しいスレッド** からは、プロジェクトを選んで新しく始められます。Return を押すと、選んだスレッドが開いて下書きに画像が加わります。送信は手動です。
- **撮影のみ** を選ぶと、右下に画像が浮かびます。入力欄かサイドバーのスレッドにドラッグすると直接添付できます。ウィンドウの余白や Dock のアプリアイコンに落とすと、添付先を選べます。PNG・JPEG のファイルも同様に扱えます。

ショートカットを別のアプリが使用中なら、**ファイル → 範囲を撮影…** から開始できます。

撮影には macOS の画面収録の許可が必要です。許可がないときは、撮影バーの **システム設定を開く** を押します。設定の一覧でこのアプリをオンにし、見つからなければ、右下に出るアプリのアイコンを一覧にドラッグします。許可した後はアプリを再起動してください。

## Pi を使う

Pi 経由のモデル（ローカルモデルを含む）を使うには、Mac に [Pi CLI](https://pi.dev/) 1.10.0 以降をインストールします。すでにターミナルや Paseo、T3 Code で使っている場合は、同じ `pi` が PATH にあれば使えます。npm で検証済みの版を入れる場合は Node.js 22.19 以降が必要です。

```sh
npm install -g --ignore-scripts @earendil-works/pi-coding-agent@1.11.0
```

インストール後や Pi CLI の更新後は **設定 → プロバイダー → 更新** を押します。モデル一覧、起動前の確認、ログイン、認証の更新、会話の実行には同じ外部 Pi CLI を使います。Pi CLI がなくても保存済みの会話を読めます。Codex、Claude Code、GitHub Copilot、OpenCode を直接使う場合も Pi CLI は不要です。

### API キーを他の Pi クライアントと共有する

1. **設定 → プロバイダー** で、Pi の API キーを使うプロバイダーを選び、キーをキーチェーンに保存します。
2. **API キーを Pi と共有 → 共有…** を選び、アクセスに関する説明を確認します。単一の API キーを使うプロバイダーが対象です。
3. Pi が初めてキーを読むとき、macOS がアクセス許可を求める場合があります。「常に許可」を選ぶと、同じユーザー権限の別のプログラムも `/usr/bin/security` を通してそのキーを取得できるようになります。

共有は任意です。共有したキーはキーチェーンに残り、Pi の `auth.json` には [取得コマンド](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/providers.md#load-an-api-key-from-a-command) だけが入ります。既存の OAuth ログインや別の認証情報は上書きしません。**Pi の参照を削除** で共有を解除できます。すでに起動中の Pi が持つキャッシュや macOS 側のアクセス許可は別に残ります。

Pi の設定場所は通常 `~/.pi/agent` です。`PI_CODING_AGENT_DIR` で変更できます。HiveVibe Code は Pi の設定、スキル、拡張、対応する `models.json` のモデル定義を読み込みます。キーの送信先を保護するため、独自の認証コマンドやヘッダー、組み込みプロバイダーの接続先変更は取り込みません。会話はワークスペースの `sessions` 以下に Pi 形式で保存し、分岐しても元の会話を残します。別アプリの履歴一覧には自動で追加されません。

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

Pi SDK は開発用、配布用ともに依存関係に含めません。検証スクリプトは npm から固定バージョンの Pi CLI と拡張ローダーを取得し、ハッシュを照合して一時ディレクトリで実行します。初回はネットワーク接続が必要です。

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
