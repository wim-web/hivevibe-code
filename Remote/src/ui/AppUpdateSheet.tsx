import { useServerFn } from "@tanstack/react-start";
import { useEffect, useState } from "react";
import { updateApp } from "../api";
import type { AppUpdate, UpdateRequest } from "../shared/protocol";
import { attempt, problem } from "./Composer";
import { Icon } from "./icons";
import { live } from "./live";
import { Sheet } from "./Sheet";
import { useText, type Text } from "./text";

export function updateLabel(update: AppUpdate, t: Text) {
  switch (update.status) {
    case "idle": return t("Check for updates", "更新を確認");
    case "checking": return t("Checking…", "確認中…");
    case "current": return t("Up to date", "最新です");
    case "available": return t("Update available", "更新あり");
    case "downloading": return t("Downloading…", "ダウンロード中…");
    case "ready": return update.busy ? t("Mac busy", "作業中") : t("Downloaded", "ダウンロード済み");
    case "restarting": return t("Restarting…", "再起動中…");
    case "error": return t("Try again", "再試行");
  }
}

function updateError(error: string, t: Text) {
  switch (error) {
    case "updateChanged": return t("The update changed. Check the version and try again.", "更新状況が変わりました。バージョンを確認して再試行してください。");
    case "updateBusy": return t("Wait for work on your Mac to finish.", "Mac での作業が終わるまでお待ちください。");
    case "updateUnavailable": return t("This app can’t update itself.", "このアプリでは更新を利用できません。");
    default: return problem(error, t);
  }
}

interface Props {
  appName: string;
  machine: string;
  update: AppUpdate;
  online: boolean;
  back(): void;
  close(): void;
}

export function AppUpdateSheet({ appName, machine, update, online, back, close }: Props) {
  const t = useText();
  const send = useServerFn(updateApp);
  const { status, current, version, busy, changes, percent } = update;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [confirm, setConfirm] = useState<string>();
  const [waiting, setWaiting] = useState<string>();
  // Keep the exact offer until the next Mac event. A lost POST reply says nothing about whether it restarted.
  const [restart, setRestart] = useState<AppUpdate | undefined>(status === "restarting" ? update : undefined);
  const [timedOut, setTimedOut] = useState(false);
  const [retry, setRetry] = useState(0);
  const done = !!restart && restart.version === current;
  const restarting = status === "restarting" || (!!restart && restart === update);
  const locked = restarting && !timedOut;
  const confirming = !!confirm && confirm === version && status === "ready" && !busy && online;
  const title = t("App update", "アプリの更新");

  useEffect(() => {
    if (status === "restarting" && !restart) setRestart(update);
    if (busy || status !== "ready" || !online || confirm !== version) setConfirm(undefined);
    if (waiting && !busy && status === "ready" && waiting === version && online) setConfirm(waiting);
    if (!busy || status !== "ready" || !online || waiting !== version) setWaiting(undefined);
  }, [busy, status, online, restart, update, version, confirm, waiting]);

  useEffect(() => {
    setTimedOut(false);
    if (!restarting && online) return;
    const timer = setTimeout(() => setTimedOut(true), 60_000);
    return () => clearTimeout(timer);
  }, [online, restarting, retry]);

  async function run(request: UpdateRequest) {
    if (!online || pending) return;
    setError("");
    setPending(true);
    setConfirm(undefined);
    setRestart(request.action === "install" ? update : undefined);
    const result = await attempt(() => send({ data: request }));
    setPending(false);
    if (!result.ok) {
      // The app can close the connection before the POST gets its reply. Never resend an install automatically.
      if (request.action === "install" && ["network", "closed", "timeout"].includes(result.error)) return;
      setRestart(undefined);
      setError(updateError(result.error, t));
    }
  }

  const dismiss = () => {
    if (locked) return;
    if (confirming) setConfirm(undefined);
    else close();
  };
  function actions() {
    if (done) return <>
      <p className="update-success"><Icon name="circleCheck" />{t(`Updated and reconnected to ${machine}.`, `${machine} に再接続しました。更新が完了しました。`)}</p>
      <button type="button" className="primary" onClick={() => window.location.reload()}>{t("Back to threads", "スレッド一覧に戻る")}</button>
      <small>{t("This reloads the page. Close to keep unsent drafts.", "ページを再読み込みします。下書きを残すには × で閉じてください。")}</small>
    </>;
    if (restarting || !online) return timedOut ? <>
      <p className="error">{t("Couldn’t confirm the update. Check that the app is open on your Mac and Tailscale is connected.",
        "更新結果を確認できません。Mac でアプリが開いていることと、Tailscale の接続を確かめてください。")}</p>
      <button type="button" className="primary" onClick={() => { live.reconnect(); setRetry(n => n + 1); }}>
        {t("Reconnect", "もう一度接続")}</button>
    </> : <p className="update-message"><Icon name="refresh" />
      {online ? t("Restarting the app…", "アプリを再起動中…") : t("Reconnecting to your Mac…", "Mac に再接続中…")}</p>;
    if (confirming) return <>
      <strong>{t(`Restart ${appName} on your Mac?`, `Mac 上の ${appName} を再起動しますか？`)}</strong>
      <p className="muted">{t("The phone will reconnect automatically. Refreshing the page clears unsent drafts and attachments.",
        "接続が一度切れたあと、自動で再接続します。更新後にページを読み直すと、スマホの未送信の下書きと添付ファイルは消えます。")}</p>
      <button type="button" className="primary" disabled={pending}
        onClick={() => run({ action: "install", version: confirm, confirmRestart: true })}>{t("Update and restart app", "更新してアプリを再起動")}</button>
      <button type="button" onClick={() => setConfirm(undefined)}>{t("Cancel", "キャンセル")}</button>
    </>;
    if (status === "downloading") return <>
      <div className="update-version"><strong>{updateLabel(update, t)}</strong>{percent ? <span>{percent}%</span> : null}</div>
      <progress aria-label={updateLabel(update, t)} max={100} value={percent || undefined} />
      <small>{t("The download continues if you close this sheet.", "この画面を閉じてもダウンロードは続きます。")}</small>
    </>;
    if (status === "ready" && version) {
      if (busy) return <>
        <strong>{busy === "terminal" ? t("A terminal command is running.", "ターミナルでコマンドを実行中です。")
          : t("An agent is working.", "エージェントが作業中です。")}</strong>
        <p className="muted">{waiting ? t("Waiting to show the restart confirmation…", "作業が終わり次第、再起動の確認を表示します。")
          : t("You can confirm the restart once work finishes.", "作業が終わると、再起動の確認に進めます。")}</p>
        <button type="button" className={waiting ? "" : "primary"} onClick={() => setWaiting(waiting ? undefined : version)}>
          {waiting ? t("Stop waiting", "待機をやめる") : t("Wait for work to finish", "作業の完了を待つ")}</button>
        <button type="button" onClick={close}>{t("Later", "あとで")}</button>
      </>;
      return <>
        <button type="button" className="primary" disabled={pending} onClick={() => { setError(""); setConfirm(version); }}>
          <Icon name="refresh" size={18} />{t("Continue to install", "インストールに進む")}</button>
        <small>{t("Downloaded on your Mac.", "Mac にダウンロードしました。")}</small>
      </>;
    }
    if (status === "checking") return <p className="update-message">{t("Checking for updates…", "更新を確認しています…")}</p>;
    if (version) return <>
      {status === "error" ? <p className="error">{t("Couldn’t prepare the update. Try downloading again.", "更新を準備できませんでした。もう一度ダウンロードしてください。")}</p> : null}
      <button type="button" className="primary" disabled={pending} onClick={() => run({ action: "download", version })}>
        <Icon name="download" size={18} />{t("Download on Mac", "Mac にダウンロード")}</button>
      <small>{t("You’ll be asked before the app restarts.", "インストール前に再起動の確認が表示されます。")}</small>
    </>;
    return <>
      {status === "current" ? <p className="update-success"><Icon name="circleCheck" />{t("You’re up to date.", "最新の状態です。")}</p> : null}
      {status === "error" ? <p className="error">{t("Couldn’t check for updates.", "更新を確認できませんでした。")}</p> : null}
      <button type="button" className="primary" disabled={pending} onClick={() => run({ action: "check" })}>
        <Icon name="refresh" size={18} />{t("Check for updates", "更新を確認")}</button>
    </>;
  }

  return <Sheet label={title} className="app-update" close={dismiss}>
    <header className="update-nav">
      {!locked && !done ? <button type="button" onClick={confirming ? dismiss : back}><Icon name="back" size={18} />
        {confirming ? t("Back", "戻る") : t("Settings", "設定")}</button> : <span />}
      <h2>{title}</h2>
      {!locked ? <button type="button" aria-label={t("Close", "閉じる")} onClick={dismiss}><Icon name="x" size={18} /></button> : null}
    </header>
    <div className="sheet-list">
      <div className="update-app">
        <img src="/icon-180.png" width="52" height="52" alt="" />
        <div><strong>{appName}</strong><div className="muted" data-online={online}>
          {online ? t(`Connected to ${machine}`, `${machine} に接続中`) : t(`${machine} · Offline`, `${machine} · 未接続`)}
        </div></div>
      </div>
      <div className="update-version">{t("Current version", "現在のバージョン")}<code>{current}</code></div>
      {version ? <div className="update-version">{t("Latest version", "最新バージョン")}<code className="update-label">{version}</code></div> : null}
      {!confirming && !restarting && !busy && !done && changes?.length ? <section>
        <strong>{t("What’s new", "主な変更点")}</strong>
        <ul>{changes.map((change, i) => <li key={i}>{change}</li>)}</ul>
        {update.omitted ? <small className="muted">{t(`And ${update.omitted} more`, `ほか ${update.omitted} 件`)}</small> : null}
      </section> : null}
      <div className="update-actions" aria-live="polite">
        {online && !confirming && !done && !restarting && !busy && status !== "error" && (error || update.cancelled || restart) ?
          <p className="error">{error || t(`The update wasn’t applied. Your Mac is running ${current}.`,
            `更新は適用されませんでした。Mac では ${current} が動作中です。`)}</p> : null}
        {actions()}
      </div>
    </div>
  </Sheet>;
}
