# HiveVibe Code

<img src="Desktop/assets/HiveVibe-Code-logo-bold.png" alt="HiveVibe Code" width="160">

ローカルのプロジェクトで Codex、Claude Code、GitHub Copilot、OpenCode、Pi と会話する macOS アプリ。Electron と React、TypeScript で実装している。[T3 Code](https://github.com/pingdotgg/t3code) の非公式な派生プロジェクトで、T3 Tools Inc. とは関係がなく、承認も受けていない。

## インストールと更新

[Releases](https://github.com/wim-web/tncode/releases) から `HiveVibe-Code.zip` をダウンロードし、展開した `HiveVibe Code.app` を自分が書き込める Applications フォルダに置く。正式版の保存先は `~/.hvc`。旧 tncode のインストールやデータの移行は不要。次回からはサイドバー下部または「設定 → このアプリについて」で更新できる。

`main` にマージすると GitHub Actions が Electron 版をビルドし、署名して公開する。配布の詳細は[ビルドと検証](docs/electron.md)、操作方法は[ガイド](docs/guide.md)を参照。

## Electron 版をビルドする

[Desktop](Desktop) がデスクトップの実装。macOS に Xcode Command Line Tools、ビルド用の Node.js（検証環境は 26）、npm を用意し、リポジトリの直下で実行する。アプリの実行には Electron 内蔵の Node.js を使う。

初回のパッケージ作成時に[キーチェーン用のローカル署名鍵](docs/electron.md#モデルのキーチェーン確認)を生成する。Apple Silicon では署名ツールを自動取得する。Intel Mac では `rcodesign` を PATH に用意する。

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

ビルド先は `dist/HiveVibe Code.app`。手元のプレビューには `~/.hvc-preview` を使う。ビルドだけではアプリは起動しない。

## 構成

| パス | 中身 |
|---|---|
| [Desktop](Desktop) | Electron のメインプロセス、React の画面、署名と自動更新 |
| [Sidecar](Sidecar) | Pi を動かす補助プロセス（Node.js） |
| [Remote](Remote) | スマートフォンから開くリモートアクセスの画面とサーバー（TypeScript・TanStack Start） |
| [Desktop/scripts](Desktop/scripts) | macOS アプリのビルド・署名と配布の検証 |
| [scripts](scripts) | リポジトリ全体のヘッドレス検証 |
| [reference](reference) | 手本にした T3 Code の画面仕様 |
| [ThirdPartyNotices](ThirdPartyNotices) | T3 Code の MIT License と Lucide の ISC License |
