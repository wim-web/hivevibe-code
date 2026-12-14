# HiveVibe Code のビルドと配布

[手元でビルドする手順](../README.md#electron-版をビルドする)で `dist/HiveVibe Code.app` を作成する。デスクトップの実装は [Desktop](../Desktop)、エージェントとの通信は [Sidecar](../Sidecar)、スマートフォン用の画面は [Remote](../Remote) にある。

## 正式版の出荷

[Release](../.github/workflows/release.yml) は `main` への push で動く。コミットの日付と短いハッシュからバージョンを作り、`v<バージョン>` の GitHub Release に `HiveVibe-Code.zip` を公開する。同じタグで再実行した場合は ZIP を置き換える。

GitHub Actions の既存のシークレット `TNCODE_CERTIFICATE_P12` と `TNCODE_CERTIFICATE_PASSWORD` を署名に使う。前者には PKCS#12 の Base64、後者にはパスワードを設定する。[証明書の指紋](../Desktop/src/update/release.ts) と照合し、一致しなければ出荷は失敗する。署名は自己署名で、初回起動時に macOS が確認を求める場合がある。

正式版は起動の15秒後、その後4時間ごとに新しいリリースを確認する。サイドバーの更新ボタンか「設定 → このアプリについて」でダウンロードし、再起動を確認する。展開後に署名、アプリ識別子、バージョン、コミットとヘルパーを検証し、編集中の内容を保存してから入れ替える。起動要求が失敗した場合は旧バンドルを戻す。

### 同梱する実行環境

アプリ本体、Sidecar、Remote は Electron Framework に入っている 1 つの Node.js を使う。開発時もパッケージ版も、Sidecar と Remote は標準入出力で本体と通信する別プロセスとして動く。`Helpers/node` は同じフレームワークから Node.js と国際化用の ICU データを読み込む[小さな起動プログラム](../Desktop/native/runtime.cc)。子プロセスが `process.execPath` や `/usr/bin/env node` で再起動できるようにファイル名を保っている。パッケージ版では Electron 本体の RunAsNode は無効にしている。

Electron の更新時は、[パッケージ作成](../Desktop/scripts/package-mac.mjs)でフレームワークが公開する関数へのリンク、日付の書式設定、ネイティブモジュール、Sidecar と Remote の読み込みを確認する。ライセンス画面の Node.js のバージョンとライセンス文は、このフレームワークと Electron の配布物から取得する。

## 保存先

| 種類 | 保存先 | アプリ識別子 | リンク | アプリ内更新 |
| --- | --- | --- | --- | --- |
| 正式版 | `~/.hvc` | `dev.hivevibe.code` | `hvc://` | 有効 |
| 手元のプレビュー | `~/.hvc-preview` | `dev.hivevibe.code.preview` | `hvc-preview://` | 無効 |

旧 tncode のワークスペース、設定、キーは読み込まない。データのコピーや移動、削除も行わない。外部のエージェント CLI と Pi はそれぞれのログイン情報を引き続き使う。`--workspace` で保存先を指定するとモデル用のキーチェーンも保存先別になり、Tailscale の自動検出とアプリ内更新は無効になる。

### エージェントと MCP

スレッドで使う MCP サーバーの名前は `hvc_threads`、`hvc_secrets`、`hvc_pull_requests`、`hvc_issues`、`hvc_ci`、`hvc_delegation`、`hvc_automations`、`hvc_visualize`。[サーバーの起動処理](../Sidecar/thread-mcp-servers.mjs)は、そのスレッドで使えるツールがあるものだけを起動する。Pi のツール指定には `mcp__hvc_threads__read_thread` のような完全名を使う。OpenCode では共有サーバー上でほかのスレッドと混ざらないように、接続ごとの識別子を付ける。

アプリから補助プロセスに渡す内部環境変数には `HVC_` を使う。ログインシェルや親プロセスから継承した `HVC_` と旧 `TNCODE_` はエージェントへの引き渡し前に除外する。

### モデルのキーチェーン確認

モデルのキーは `dev.hivevibe.code.model-key`、連携環境は `dev.hivevibe.code.linked-environment` に保存する。プロバイダー一覧では[項目の有無だけ](../Desktop/src/providers/keychainPresence.ts)を確認する。

パッケージ版は、モデルの API キー、OpenCode サーバーのパスワード、連携先の認証情報の読み書きと削除を [TypeScript 製の XPC サービス](../Desktop/src/keychain/service.ts)に任せる。アプリ本体とサービスは、XPC メッセージを送ったプロセスの識別子と署名証明書を互いに検証する。[本体](../Desktop/src/keychain/client.ts)は検証が終わるまでアカウント名もキーも送らない。サービスは接続時に本体の JavaScript を含む署名対象も検査する。認証に失敗すると操作を中断する。パッケージ化していない開発用の Electron は従来どおり直接キーチェーンにアクセスする。

**保存済みの項目を初めて使うときは、macOS が項目ごとに許可を求める場合がある。** たとえばパスワード付きの OpenCode サーバーを有効にしていれば、起動時の接続確認でパスワードを使う。以前のアプリに与えた許可や、今回だけの許可は、このサービスへの継続的な許可にはならない。

[パッケージ作成処理](../Desktop/scripts/keychain.mjs)は、初回にこの Mac のユーザー専用の署名鍵と証明書を `~/Library/Application Support/HiveVibe Code Signing/` に作り、次回から再利用する。秘密鍵は所有者だけが読み書きできるファイルで、アプリには含めない。この鍵にアクセスできるプロセスは同じ署名を作れるため、共有しないこと。Apple Silicon では 署名ツールの SHA-256 を確認して使う。

サービスは TypeScript から生成したスクリプトを署名対象の実行ファイルに埋め込み、macOS 標準の JavaScriptCore で実行する。[Objective-C の接続部分](../Desktop/native/keychain.m)が XPC の送信元を検証し、キーチェーン用の 4 つの API をスクリプトに渡す。サービスには Node.js、Electron、アプリのバージョン、ビルド先のパスへの依存がない。アプリ本体だけを更新しても、サービスの署名の識別値（CDHash）は変わらない。今回のヘルパー切り替えや署名鍵の作り直しなど、サービス自体が変わると再び許可が必要になることがある。

## 実装をたどる

[HiveVibe Code の操作ガイド](guide.md)を参照。共通の処理には [T3 Code v0.1.12](https://github.com/pingdotgg/t3code/tree/v0.1.12)、表示と操作には [v0.1.16](https://github.com/pingdotgg/t3code/tree/v0.1.16) の React コンポーネントとスタイルを取り入れた。[画面の比較記録](ui-parity.md) に、実際に確認した操作と tncode 固有の変更をまとめている。流用箇所には元ファイルを記し、[MIT ライセンス](../ThirdPartyNotices/T3-Code.txt)を同梱する。Swift 版で[削除された PR・Issue 一覧](https://github.com/wim-web/tncode/pull/113)は移行対象外。スレッドの「リンクされた項目」からリンク済みの PR と Issue を開ける。

| 調べたいこと | 入口 |
| --- | --- |
| アプリ起動、ウィンドウ、OS との連携 | [main/index.ts](../Desktop/src/main/index.ts)、[preload.ts](../Desktop/src/preload.ts)、[bridge.ts](../Desktop/src/bridge.ts) |
| インデックスの保存と復旧 | [workspace/store.ts](../Desktop/src/workspace/store.ts)、[domain.ts](../Desktop/src/domain.ts) |
| スレッド選択、送信、キュー、承認、分岐 | [main/host.ts](../Desktop/src/main/host.ts)、[main/turns.ts](../Desktop/src/main/turns.ts)、[sessions](../Desktop/src/sessions) |
| 会話、サイドバー、右パネル、設定 | [renderer/App.tsx](../Desktop/src/renderer/App.tsx)、[chat](../Desktop/src/chat)、[sidebar](../Desktop/src/sidebar)、[settings](../Desktop/src/settings) |
| モデルとアカウント、予約、委任、スマートフォン | [providers](../Desktop/src/providers)、[tasks](../Desktop/src/tasks)、[remote](../Desktop/src/remote) |
| 変更、レビュー、ブランチ、worktree | [git](../Desktop/src/git)、[github](../Desktop/src/github)、[tracking](../Desktop/src/tracking) |
| ファイル、ターミナル、ブラウザ | [files](../Desktop/src/files)、[terminal](../Desktop/src/terminal)、[browser](../Desktop/src/browser) |
| T3 Code から取り入れた処理の例 | [長い会話の表示と位置の復元](../Desktop/src/chat/MessageList.tsx)、[キー照合](../Desktop/src/keys/matching.ts)、[ブランチ名](../Desktop/src/git/branchNames.ts)、[ファイルリンク](../Desktop/src/files/links.ts)、[ターミナル分割](../Desktop/src/terminal/layout.ts) |

メインプロセスはワークスペースをロックして変更を保存し、画面に差分を送る。React は保存済みの状態に手元の編集中の内容を重ねて表示する。差分の版番号に抜けがあれば状態全体を取り直す。画面からの操作は preload のコマンドに限定し、メインプロセスで送信元と入力を検査する。ブラウザで開いたページと会話内の HTML 表示にはアプリ操作用の API を渡さない。

## ウィンドウを出さずに確認する

先に [依存パッケージのインストール](../README.md#electron-版をビルドする) を済ませる。次のコマンドは Electron 版の型チェック、ビルド、テストを実行する。テスト用のループバック通信を使用する。

```sh
npm --prefix Desktop run check
```

PR と同じヘッドレス検証では、Sidecar、Remote、Desktop の順でテストを実行する。

```sh
node scripts/verify-headless.mjs
```

- [flows](../Desktop/test/flows) は一時リポジトリ、模擬 Codex CLI、Pi 用のローカルモデルサーバーを使い、React 画面、メインプロセスの処理、実際の Sidecar を通して保存や復元を調べる。
- [boot.test.ts](../Desktop/test/boot.test.ts) は Electron のウィンドウと IPC をテスト用の実装に置き換え、起動中の更新や古い画面からの通知を調べる。

キーチェーンの更新テストは別に実行する。一時証明書で署名した 2 つの CLI と XPC サービスを使い、macOS の確認画面を無効にした状態でランダムなテスト用アカウントの作成、更新後の読み書き、署名の不一致と改変の拒否、削除を確認する。

```sh
npm --prefix Desktop run verify:keychain
```

配布のリハーサルは Remote と Desktop をビルドしてから実行する。一時証明書で配布 ZIP を作り、署名やバージョンの不一致、起動要求失敗時の復旧、正常な置き換えを一時フォルダ内で確認する。アプリの起動と公開は行わない。

```sh
node Desktop/scripts/verify-release.mjs
```

macOS の実ウィンドウ、IME、キーチェーンの確認画面、外部ブラウザでの認証、実際の Tailscale 接続はヘッドレステストの対象外。
