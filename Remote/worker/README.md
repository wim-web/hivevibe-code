# 自分の Cloudflare アカウントで WebRTC を使う

HiveVibe Code の試験機能です。Mac 1 台につき専用の Worker を 1 つ用意します。スマホはブラウザだけで使えます。自宅ルーターのポート開放や Tailscale のインストールは不要です。

## 初回の準備

Cloudflare アカウントで Workers と Realtime TURN を利用できることを確認してください。利用量はこのアカウントに計上されます。[TURN の料金](https://developers.cloudflare.com/realtime/sfu/platform/pricing/)と [Workers の料金](https://developers.cloudflare.com/workers/platform/pricing/)も確認してください。

1. [Cloudflare Realtime の手順](https://developers.cloudflare.com/realtime/turn/generate-credentials/)に従って専用の TURN キーを作成し、Key ID と Key Secret を控えます。Cloudflare アカウント全体の API トークンはアプリに入力しません。
2. リポジトリのルートで [開発用の依存パッケージ](../../README.md#開発者向け) をインストールします。以下のコマンドもすべてルートで実行します。
3. `Remote/worker/wrangler.jsonc` の `name` は `hvc-remote` です。同じアカウントですでにこの名前を使っている場合は、デプロイ前に未使用の名前に変更してください。同じ名前でデプロイすると既存の Worker が更新されます。

### Worker を準備する

Mac アプリと同じソースからスマホ用の画面をビルドします。

```sh
npm --prefix Remote run build
```

自分のアカウントにログインします。

```sh
npx --yes wrangler@4.177.0 login
```

Worker と静的ファイルを公開します。出力された `https://…workers.dev` が **Worker URL** です。公開直後はトークンが未設定なので接続は拒否されます。

```sh
npx --yes wrangler@4.177.0 deploy --config Remote/worker/wrangler.jsonc
```

Mac と Worker の間で使うランダムなトークンを生成し、クリップボードに入れます。既存のクリップボードの内容は置き換わります。

```sh
openssl rand -hex 32 | tr -d '\n' | pbcopy
```

次のコマンドの入力欄にトークンを貼り付けます。同じ値を後で Mac の設定にも入力します。TURN キーは Worker に登録しません。

```sh
npx --yes wrangler@4.177.0 secret put HVC_HOST_TOKEN --config Remote/worker/wrangler.jsonc
```

## 接続する

1. Mac の **設定 → リモートアクセス** で、オフの状態で **WebRTC** を選択します。
2. **Worker URL**、**Worker トークン**、**TURN Key ID**、**TURN Key Secret** を入力して **キーチェーンに保存** します。専用の Worker の URL だけを使用してください。パスやクエリは不要です。
3. リモートアクセスをオンにし、接続できたら **デバイスをペアリング** を押します。
4. スマホで QR コードを読み取り、Mac の 8 桁のコードを入力します。ペアリング用のリンクとコードは他人に共有しないでください。5 分経過、5 回の入力失敗、初回登録成功のいずれかで無効になります。
5. 次回からは同じブラウザで Worker URL を開けます。Wi-Fi とモバイル回線の切り替えなどで切断された場合は、開いていたスレッドに自動で再接続します。送信結果が不明なときは、再送する前にスレッドを確認してください。

iPhone で通知を受け取る場合は、Safari のペアリング画面で **ペアリングリンクをコピー** を押し、共有メニューから **ホーム画面に追加** します。ホーム画面のアイコンから開き、リンクを貼り付けてから 8 桁のコードを入力します。最後にスレッド一覧の設定から通知を許可してください。Safari で登録済みの場合は、Mac で新しい QR コードを作成します。

## データと接続の管理

- Worker はスマホ用のコードを配信し、接続を確立するまでの情報を中継します。Worker を変更できる人はスマホ上で動くコードを変更できるため、自分で管理する専用のオリジンを使ってください。
- 接続情報は QR コードの招待情報または登録済み端末の情報で認証・暗号化します。会話、添付ファイル、承認操作は WebRTC の暗号化されたデータチャネルを流れます。直接接続できない場合の [TURN 中継](https://developers.cloudflare.com/realtime/turn/faq/) では IP アドレスや接続時刻などの情報は中継側に見えます。通知は別途 Web Push で送ります。
- 長期キーは Mac のキーチェーン、再接続用のトークンはスマホのブラウザのサイトデータに保存します。サイトデータを削除したら再ペアリングが必要です。Worker のドメインを手放す前に端末を削除し、サイトデータを消してください。
- オフにすると接続を終了します。**削除 → キーと端末を削除** で Mac 上の WebRTC 設定と端末登録を削除できます。Cloudflare 上の Worker と TURN キーは残るため、使わなくなったら Cloudflare 側でも削除してください。
- アプリとスマホ用の画面は同じ版を使います。リモート機能の更新時は対応するソースから再ビルドし、同じ Worker に再デプロイしてからスマホのページを再読み込みしてください。
