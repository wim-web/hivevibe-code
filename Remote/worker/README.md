# スマホから WebRTC で接続する

この Mac に接続するスマホは、同じ Worker と TURN キーを使います。設定は Mac で一度だけ行います。スマホごとに Cloudflare にログインする必要はありません。

## Mac で初回設定する

利用量は承認した Cloudflare アカウントに計上されます。利用前に [Workers の料金](https://developers.cloudflare.com/workers/platform/pricing/) と [TURN の料金](https://developers.cloudflare.com/realtime/sfu/platform/pricing/) を確認してください。

1. **設定 → リモートアクセス** を開きます。リモートアクセスがオンの場合はオフにします。
2. **Cloudflare を設定** を押します。ブラウザで Cloudflare にログインし、同梱の Cloudflare CLI にアクセスを許可します。コードを求められたら Mac に表示された認証コードを入力します。
3. アカウントが複数ある場合は、Worker と TURN キーを作成するアカウントを選びます。
4. 設定が完了したら **リモートアクセスを許可** をオンにします。

HiveVibe Code がスマホ用の画面と接続処理を専用の Worker に公開します。新しい TURN キーを発行し、接続に必要な値を Mac のキーチェーンに保存します。手元の TURN キーをそのまま使いたい場合は、[手動設定](#手動で設定する)を参照してください。

## スマホを追加する

1. Mac で **デバイスをペアリング** を押します。
2. 追加するスマホで QR コードを読み取ります。Mac の 8 桁のペアリングコードを 5 分以内に入力します。
3. 次回からは同じブラウザで Worker URL を開きます。外出中も Mac を起動したまま HiveVibe Code を開いておきます。

ペアリングのリンクとコードは他人に共有しないでください。1 台の登録が完了すると、リンクとコードは無効になります。スマホを追加する場合は、新しい QR コードを表示します。

iPhone で通知を受け取る場合は、Safari のペアリング画面で **ペアリングリンクをコピー** を押し、共有メニューから **ホーム画面に追加** します。ホーム画面のアイコンから開き、リンクを貼り付けてから 8 桁のコードを入力します。最後にスレッド一覧の設定から通知を許可してください。Safari で登録済みの場合は、Mac で新しい QR コードを作成します。

## 更新や設定をやり直す

- リモート画面の更新時は、接続をオフにして **WebRTC → Worker を更新** を押し、初回と同じアカウントで承認します。既存の Worker と TURN キーを再利用します。
- 初回に `workers.dev` の登録を求められたら、Cloudflare の **Workers & Pages** でサブドメインを登録し、Mac で再試行します。
- 初回設定が中断したら、同じアカウントで再試行します。TURN キーが発行済みで秘密鍵を保存できなかった場合は、アプリが示す名前を確認してから **Realtime → TURN Server** でそのキーを削除し、再試行します。
- 中断した設定を破棄する場合は **WebRTC → 詳細設定 → 設定をリセット** を選びます。設定済みの場合は **WebRTC → 詳細設定 → 削除 → キーと端末を削除** を選びます。Mac の設定と WebRTC のペアリングが消えます。Cloudflare 上の Worker と TURN キーは残るため、不要な場合は Cloudflare 側でも削除してください。

## データと接続の管理

- Worker はスマホ用のコードを配信し、接続を確立するまでの情報を中継します。Worker を変更できる人はスマホ上で動くコードを変更できるため、自分で管理する専用のオリジンを使ってください。
- 接続情報は QR コードの招待情報または登録済み端末の情報で認証・暗号化します。会話、添付ファイル、承認操作は WebRTC の暗号化されたデータチャネルを流れます。直接接続できない場合の [TURN 中継](https://developers.cloudflare.com/realtime/turn/faq/) では IP アドレスや接続時刻などの情報は中継側に見えます。通知は別途 Web Push で送ります。
- 長期キーは Mac のキーチェーン、再接続用のトークンはスマホのブラウザのサイトデータに保存します。サイトデータを削除したら再ペアリングが必要です。Worker のドメインを手放す前に端末を削除し、サイトデータを消してください。

## 手動で設定する

すでに専用の Worker と TURN キーを持っている場合は、**WebRTC → 詳細設定** を開きます。**Worker URL**、**Worker トークン**、**Turn Token ID**、**API Token (TURN)** を入力して **キーチェーンに保存** を押します。Worker URL は自分の Worker の HTTPS アドレスです。パスやクエリは不要です。

<details>
<summary>ソースから Worker を手動で公開する場合</summary>

1. [Cloudflare Realtime の手順](https://developers.cloudflare.com/realtime/turn/generate-credentials/)に従って専用の TURN キーを作成し、Turn Token ID と API Token を控えます。Cloudflare アカウント全体の API トークンはアプリに入力しません。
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

手動で公開した Worker は、スマホ画面を更新するときも同じ名前でビルドして再デプロイします。

</details>
