---
name: release-install
description: ユーザーが HiveVibe Code の正式版のインストールを明示的に頼んだときだけ、署名済みの GitHub Release を検証して ~/Applications に入れる。
---

# 正式版をインストールする

正式版は main へのマージ後に GitHub Actions が署名して公開する。手元の未公開の変更は含まれない。チェックアウトの変更を試す場合は dev-build を使う。

1. [Releases](https://github.com/wim-web/tncode/releases) で指定された正式版、指定がなければ最新の正式版を確認する。`HiveVibe-Code.zip` がなければインストールを中止する。
2. `~/Applications/HiveVibe Code.app` が起動中なら入れ替えず、終了が必要なことを伝える。強制終了しない。既存の対象がシンボリックリンクや別のアプリの場合も中止する。
3. `~/Applications` 内の一時ディレクトリに ZIP をダウンロードし、macOS の ditto で展開する。Node.js 26 で [verifyBundle](../../../Desktop/src/update/installer.ts) に展開したアプリのパスとタグ先頭の v を除いたバージョンを渡す。署名者には既定値を使う。検証に失敗したら入れ替えない。
4. 既存のアプリは同じボリュームに退避し、検証済みのアプリを配置する。配置後にも同じ検証を行い、失敗したら元に戻す。復旧に失敗したら退避先を残して報告する。
5. 成功したらバージョン、コミット、インストール先の絶対パスをリンクで返信する。アプリは起動しない。

```markdown
[HiveVibe Code.app](</Users/…/Applications/HiveVibe Code.app>)
```
