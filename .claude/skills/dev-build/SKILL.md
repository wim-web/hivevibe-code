---
name: dev-build
description: 手元の変更を試せる HiveVibe Code のプレビュー版をビルドする。
---

```sh
npm --prefix Desktop run package:mac
```

正式版には触れず、成果物は残す。成功時だけ今回の出力のリンクと Git 情報を返信する。

別のプレビュー版が動いていれば、開く前に終了するよう伝える。失敗時は手元で直せる原因を直して再試行する。依存関係は [README](../../../README.md#開発者向け) を参照。
