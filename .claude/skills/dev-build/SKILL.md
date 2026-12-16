---
name: dev-build
description: HiveVibe Code のプレビュー版を手元のチェックアウトからビルドして、開けるリンクを返信する。Dev 版を試したいときに使う。
---

# プレビュー版をビルドする

macOS と Node.js 26 を使う。依存関係が未準備なら README のインストール手順に従う。リポジトリの直下で次を実行し、署名と検証が終わるまで待つ。

```sh
npm --prefix Desktop run package:mac
```

出力は `dist/HiveVibe Code Preview.app`、保存先は `~/.hvc-preview`。起動中のアプリを終了させない。ビルドに失敗した場合は原因を確認し、このチェックアウトで修正できる問題を直して再試行する。前の成果物を新しいビルドとして案内しない。

成功したら次の形式で実際の絶対パスを返信する。

```markdown
[HiveVibe Code Preview.app](</Users/…/dist/HiveVibe Code Preview.app>)
```

ブランチ、コミット、未コミットの変更の有無、実機でしか確認できない項目を添える。別のプレビュー版が起動中なら、先に終了してから開くよう伝える。

アプリは起動しない。成果物を削除せず、正式版のインストール先も変更しない。
