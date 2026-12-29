import { Check, Copy, LoaderCircle, Plus } from "lucide-react";
import { toDataURL } from "qrcode";
import { useEffect, useRef, useState } from "react";
import { date } from "../domain";
import { t } from "../i18n";
import { managedWorkerOrigin, rtcConfig } from "./contract";
import { Input } from "../ui/input";
import type { CloudflareSetup, RemoteDevice, RemoteProblem, RemoteRequest, RemoteResponse } from "./contract";
import { AddMacSettings, MacRegistrationSettings } from "./MacSettings";
import { Row, Section } from "../settings/components";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import "./remoteSettings.css";

const adminConsole = "https://login.tailscale.com/admin/dns";
const unknownStatus: RemoteResponse = { enabled: false, phase: { kind: "off" }, openPages: 0, devices: [] };

export interface RemoteSettingsProps {
  invoke: (request: RemoteRequest) => Promise<RemoteResponse>;
  response?: RemoteResponse;
  machineName?: string;
  openExternal?: (url: string) => void | Promise<void>;
  writeClipboard?: (text: string) => void | Promise<void>;
}

function problemText(problem: RemoteProblem): string {
  switch (problem.kind) {
    case "rtcSetup": return t("Turn access off and check your WebRTC settings and Keychain.", "リモートアクセスをオフにして WebRTC 設定とキーチェーンを確認してください。");
    case "rtcOffline": {
      const code = problem.httpStatus;
      if (code === undefined) return t("Could not connect to the Worker. Reconnecting automatically.",
        "Worker に接続できませんでした。自動で再接続します。");
      if (code === 401 || code === 403) return t(`The Worker refused the connection (HTTP ${code}). Retrying automatically.`,
        `Worker が接続を拒否しました（HTTP ${code}）。自動で再試行します。`);
      if (code >= 500) return t(`The Worker returned HTTP ${code}. Reconnecting automatically. If you just deployed the Worker, give it a moment.`,
        `Worker が HTTP ${code} を返しました。自動で再接続します。公開直後はそのまま少しお待ちください。`);
      return t(`The Worker returned HTTP ${code}. Reconnecting automatically.`, `Worker が HTTP ${code} を返しました。自動で再接続します。`);
    }
    case "rtcTurn": return t("Could not get TURN credentials. Check the TURN key and network. Retrying…", "TURN の認証情報を取得できません。キーとネットワークを確認してください。再試行中です。");
    case "rtcRevoked": return t("The Worker did not accept this Mac’s registration. Turn off remote access and remove its registration to register again.",
      "Worker がこの Mac の登録を受け付けませんでした。再登録するにはリモートアクセスをオフにして、登録を削除してください。");
    case "tailscaleMissing":
      return t("Tailscale is not installed on this Mac. Install it, sign in, then try again.",
        "この Mac に Tailscale がインストールされていません。インストールしてサインインし、もう一度お試しください。");
    case "tailscaleStopped":
      return t("Tailscale is not connected. Connect it from the menu bar, then try again.",
        "Tailscale に接続していません。メニューバーから接続し、もう一度お試しください。");
    case "httpsDisabled":
      return t("Your tailnet does not issue HTTPS certificates yet. Enable HTTPS Certificates on the DNS page of the Tailscale admin console, then try again.",
        "tailnet で HTTPS 証明書の発行が有効になっていません。Tailscale 管理コンソールの DNS ページで HTTPS Certificates を有効にし、もう一度お試しください。");
    case "portsTaken":
      return t("Tailscale Serve already uses ports 443, 8443 and 10000 on this Mac. HiveVibe Code does not replace them. Free one, then try again.",
        "この Mac では Tailscale Serve がポート 443、8443、10000 を使用しています。空きポートを作ってから、もう一度お試しください。");
    case "tailscaleFailed": return t(`Tailscale Serve could not be set up · ${problem.detail}`, `Tailscale Serve を設定できませんでした · ${problem.detail}`);
    case "serverFailed": return t(`The remote access server could not start · ${problem.detail}`, `リモートアクセスサーバーを起動できませんでした · ${problem.detail}`);
  }
}

function PairingCard({ address, code, expiresAt, cancel, busy, copyInvite, copied }: {
  address: string; code: string; expiresAt: number; cancel: () => void; busy: boolean;
  copyInvite?: () => void; copied: boolean;
}) {
  const [image, setImage] = useState("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let live = true;
    void toDataURL(address, { errorCorrectionLevel: "M", width: 320, margin: 3 }).then(
      (image) => { if (live) setImage(image); }, () => {},
    );
    return () => { live = false; };
  }, [address]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const left = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const clock = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  return <div className="hvc-remote-pairing">
    {image && <img src={image} width={copyInvite ? 184 : 144} height={copyInvite ? 184 : 144} alt={t("Pairing QR code", "ペアリング用の QR コード")} />}
    <div className="hvc-remote-pairing-content">
      <p>{copyInvite ? t("Scan this QR code on your phone and enter the code below. Keep the pairing link private.",
        "スマホで QR コードを読み取り、下のコードを入力してください。リンクを他人に共有しないでください。") : t("Scan the QR code or open the address on the device. Then enter this pairing code there.",
        "デバイスで QR コードを読み取るか、アドレスを開いてから、このペアリングコードを入力してください。")}</p>
      <strong className="hvc-remote-code" data-testid="remote-pairing-code">{code.slice(0, 4)} {code.slice(4)}</strong>
      <span className="hvc-remote-countdown">{t(`Expires in ${clock}`, `有効期限まで ${clock}`)}</span>
      {copyInvite && <Button size="sm" variant="outline" disabled={busy} onClick={copyInvite}>
        {copied ? t("Copied", "コピーしました") : t("Copy pairing link", "ペアリングリンクをコピー")}
      </Button>}
      <Button size="sm" variant="outline" disabled={busy} onClick={cancel}>{t("Cancel", "キャンセル")}</Button>
    </div>
  </div>;
}

function deviceDetails(device: RemoteDevice) {
  const locale = t("en-US", "ja-JP");
  const paired = new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(date(device.pairedAt));
  const seen = device.lastSeenAt === undefined ? undefined
    : new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(date(device.lastSeenAt));
  return [device.login, t(`Paired ${paired}`, `ペアリング日 ${paired}`), seen ? t(`Last seen ${seen}`, `前回の接続 ${seen}`) : undefined,
    device.notifications ? t("Notifications on", "通知オン") : undefined]
    .filter(Boolean).join(" · ");
}

function cloudflareProgress(step: CloudflareSetup["step"]): string {
  switch (step.kind) {
    case "starting": return t("Preparing Cloudflare setup…", "Cloudflare の設定を準備しています…");
    case "login": return t("Approve in your browser. If asked, enter this code.", "ブラウザで承認してください。コードを求められたら、下のコードを入力します。");
    case "account": return t("Choose the account to use for this Mac.", "この Mac で使用するアカウントを選んでください。");
    case "publishing": return t("Publishing your Worker and phone app…", "Worker とスマホ用のアプリを公開しています…");
    case "turn": return t("Setting up TURN…", "TURN を設定しています…");
    case "saving": return t("Saving your setup to Keychain…", "設定をキーチェーンに保存しています…");
    case "cancelling": return t("Cancelling setup…", "設定をキャンセルしています…");
  }
}

function CloudflareSettings({ status, busy, request, openExternal, openFailed }: {
  status: RemoteResponse;
  busy: boolean;
  request: (event: RemoteRequest) => Promise<unknown>;
  openExternal?: RemoteSettingsProps["openExternal"];
  openFailed: () => void;
}) {
  const setup = status.cloudflareSetup;
  const step = setup?.step;
  const update = Boolean(status.rtcManaged && status.rtcOrigin);
  const approval = t(
    "Approval gives the Cloudflare CLI permission to edit Workers and Realtime. When setup ends, the app asks Cloudflare to revoke the CLI tokens.",
    "承認すると Cloudflare CLI に Workers と Realtime の書き込み権限を与えます。完了時も中断時も、アプリは Cloudflare に CLI トークンの失効を要求します。",
  );
  return <Row title={t("Phone access with Cloudflare", "Cloudflare でスマホから接続")} description={step
    ? <span role="status">{cloudflareProgress(step)}</span>
    : update
      ? t(`Cloudflare is ready. Turn on remote access to pair a phone. Worker updates keep your pairings. ${approval}`,
        `リモートアクセスをオンにすると、スマホをペアリングできます。Worker を更新してもペアリングは残ります。${approval}`)
      : t(`${approval} The app deploys a Worker and saves the Mac token and TURN key in Keychain and as Worker secrets. All phones you pair share this setup. Cloudflare usage fees may apply.`,
        `${approval}アプリは Worker を公開し、Mac の接続用トークンと TURN キーをキーチェーンと Worker のシークレットに保存します。利用量に応じて Cloudflare の料金がかかる場合があります。`)}
    body={step?.kind === "login" ? <div className="flex flex-wrap items-center gap-3 py-2">
      <strong className="hvc-remote-code select-text">{step.code}</strong>
      <a className="text-sm underline" href={step.url} target="_blank" rel="noreferrer noopener"
        onClick={openExternal ? async event => {
          event.preventDefault();
          try { await openExternal(step.url); } catch { openFailed(); }
        } : undefined}>{t("Open Cloudflare", "Cloudflare を開く")}</a>
    </div> : setup && step?.kind === "account" ? <div className="flex flex-wrap gap-2 py-2" role="group"
      aria-label={t("Cloudflare accounts", "Cloudflare アカウント")}>
      {step.accounts.map(({ id, name }) => <Button key={id} size="sm" variant="outline" disabled={busy}
        onClick={() => void request({ type: "chooseCloudflareAccount", attempt: setup.id, id })}>{name}</Button>)}
    </div> : undefined}>
    {setup ? <Button size="sm" variant="outline" disabled={busy || step?.kind === "saving" || step?.kind === "cancelling"}
      onClick={() => void request({ type: "cancelCloudflare", attempt: setup.id })}>{t("Cancel setup", "設定をキャンセル")}</Button>
      : <Button size="sm" disabled={busy} onClick={() => void request({ type: "setupCloudflare", update })}>
        {update ? t("Update Worker", "Worker を更新") : t("Set up Cloudflare", "Cloudflare を設定")}
      </Button>}
  </Row>;
}

function WebRTCSettings({ origin, busy, request }: {
  origin?: string; busy: boolean; request: (event: RemoteRequest) => Promise<unknown>;
}) {
  const [editing, setEditing] = useState(false);
  const [forget, setForget] = useState(false);
  const [draft, setDraft] = useState({ origin: origin ?? "", hostToken: "", turnID: "", turnSecret: "" });
  const parsed = rtcConfig.safeParse(draft);
  if (forget || (origin && !editing)) return <Row title="Cloudflare" description={forget
    ? t("Remove saved setup, keys and WebRTC pairings from this Mac? Your Worker and TURN key will remain.",
      "この Mac から設定とキー、WebRTC のペアリングを削除しますか？Worker と TURN キーは残ります。") : origin}>
    {forget ? <>
      <Button size="sm" variant="outline" onClick={() => setForget(false)}>{t("Cancel", "キャンセル")}</Button>
      <Button size="sm" variant="destructive-outline" disabled={busy} onClick={async () => {
        if (await request({ type: "forgetRtc" })) setForget(false);
      }}>
        {t("Remove keys and devices", "キーと端末を削除")}
      </Button>
    </> : <>
      <Button size="sm" variant="outline" onClick={() => setEditing(true)}>{t("Edit", "編集")}</Button>
      <Button size="sm" variant="destructive-outline" onClick={() => setForget(true)}>{t("Remove", "削除")}</Button>
    </>}
  </Row>;
  return <Row title="Cloudflare" description={t(
    "Use your own Worker and TURN key. Only use a Worker you control. It serves your phone's app. Secrets are stored in Keychain.",
    "自分で管理する Worker と TURN キーを使用します。Worker がスマホ用の画面を配信します。認証情報はキーチェーンに保存します。")}
    body={<div className="grid gap-2 pt-3 pb-2">
      {([["origin", "Worker URL"], ["hostToken", t("Worker token", "Worker トークン")],
        ["turnID", "Turn Token ID"], ["turnSecret", "API Token (TURN)"]] as const).map(([key, label]) =>
        <label key={key} className="grid gap-1 text-xs text-muted-foreground">
          {label}
          <Input nativeInput size="sm" type={key === "hostToken" || key === "turnSecret" ? "password" : "text"}
            aria-label={label} autoComplete="off" spellCheck={false} autoCapitalize="off"
            placeholder={key === "origin" ? "https://hvc-remote.example.workers.dev" : undefined}
            disabled={busy} value={draft[key]} onChange={event => setDraft({ ...draft, [key]: event.target.value })} />
        </label>)}
      <div className="flex justify-end gap-2">
        {origin
          ? <Button size="sm" variant="outline" onClick={() => setEditing(false)}>{t("Cancel", "キャンセル")}</Button>
          : <Button size="sm" variant="outline" onClick={() => setForget(true)}>{t("Reset setup", "設定をリセット")}</Button>}
        <Button size="sm" disabled={busy || !parsed.success} onClick={async () => {
          if (!parsed.success) return;
          if (await request({ type: "saveRtc", config: parsed.data })) {
            setDraft({ origin: parsed.data.origin, hostToken: "", turnID: "", turnSecret: "" });
            setEditing(false);
          }
        }}>{t("Save to Keychain", "キーチェーンに保存")}</Button>
      </div>
    </div>} />;
}

export function RemoteSettings({ invoke, response, machineName, openExternal, writeClipboard }: RemoteSettingsProps) {
  const [local, setLocal] = useState<RemoteResponse>();
  const [pending, setPending] = useState<RemoteRequest["type"]>();
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const [removing, setRemoving] = useState<string>();
  const [manual, setManual] = useState(false);
  const active = useRef(false);
  const ownedCloudflare = useRef<string | undefined>(undefined);
  const inFlight = useRef(false);
  const revision = useRef(0);
  const invokeRef = useRef(invoke);
  useEffect(() => { invokeRef.current = invoke; }, [invoke]);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      const attempt = ownedCloudflare.current;
      if (attempt) void invokeRef.current({ type: "cancelCloudflare", attempt }).catch(() => {});
    };
  }, []);

  useEffect(() => {
    if (response !== undefined) return;
    let live = true;
    let reading = false;
    const refresh = async () => {
      if (reading || inFlight.current) return;
      reading = true;
      const current = revision.current;
      try {
        const status = await invokeRef.current({ type: "status" });
        if (live && current === revision.current) {
          if (!status.cloudflareSetup) ownedCloudflare.current = undefined;
          setLocal(status);
        }
      } catch (error) {
        if (live && current === revision.current) setError(error instanceof Error ? error.message : String(error));
      } finally {
        reading = false;
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 1000);
    return () => { live = false; clearInterval(timer); };
  }, [response === undefined]);

  const request = async (event: RemoteRequest) => {
    if (inFlight.current) return;
    inFlight.current = true;
    revision.current++;
    setPending(event.type);
    setError("");
    try {
      const next = await invokeRef.current(event);
      if (event.type === "setupCloudflare" && next.cloudflareSetup) {
        const attempt = next.cloudflareSetup.id;
        if (active.current) ownedCloudflare.current = attempt;
        else void invokeRef.current({ type: "cancelCloudflare", attempt }).catch(() => {});
      }
      if (active.current) setLocal(next);
      return next;
    } catch (error) {
      if (active.current) setError(error instanceof Error ? error.message : String(error));
    } finally {
      inFlight.current = false;
      if (active.current) setPending(undefined);
    }
  };

  const status = response ?? local ?? unknownStatus;
  const login = status.cloudflareSetup?.step;
  const loginURL = login?.kind === "login" ? login.url : undefined;
  const attempt = status.cloudflareSetup?.id;
  const openedLogin = useRef<string>(undefined);
  useEffect(() => {
    if (!attempt || !loginURL || !openExternal || ownedCloudflare.current !== attempt || openedLogin.current === attempt) return;
    openedLogin.current = attempt;
    void Promise.resolve().then(() => openExternal(loginURL)).catch(() => {
      if (active.current && ownedCloudflare.current === attempt) setError(t("Could not open Cloudflare.", "Cloudflare を開けませんでした。"));
    });
  }, [attempt, loginURL, openExternal]);
  const ready = status.phase.kind === "ready" ? status.phase.address : undefined;
  const saving = !!pending || (!local && response === undefined && !error);
  const switching = pending === "transport";
  const failure = status.phase.kind === "problem" ? status.phase.problem : undefined;
  const copy = async (address: string) => {
    try {
      if (writeClipboard) await writeClipboard(address);
      else await navigator.clipboard.writeText(address);
      if (active.current) setCopied(address);
    } catch {
      if (active.current) setError(t("Could not copy to the clipboard.", "クリップボードにコピーできませんでした。"));
    }
  };

  const selected = status.mode ?? "tailscale";
  const rtc = selected === "webrtc";
  const configuring = Boolean(status.cloudflareSetup || status.macEnrollment);
  const showCloudflare = !status.enabled && !status.macEnrollment && !status.rtcRole && (status.cloudflareSetup || (status.cloudflareAvailable
    && (!status.rtcOrigin || (rtc && status.rtcManaged))));
  const showRegistration = status.rtcRole === "member" || (!status.enabled && !status.rtcOrigin && !status.cloudflareSetup && status.macEnrollmentAvailable);
  const worker = (status.rtcManaged || status.rtcRole === "member") && !configuring && managedWorkerOrigin.safeParse(status.rtcOrigin);
  const label = t("Remote access", "リモートアクセス");
  const connectionHelp = !rtc && !status.rtcOrigin
    ? t("Selecting WebRTC turns off remote access so you can set it up.", "WebRTC は未設定です。選択すると、設定のためリモートアクセスがオフになります。")
    : t("Switching disconnects current sessions and keeps pairings for each connection type.",
      "切り替えると現在の接続は切れます。ペアリングは接続方式ごとに残ります。");
  return <div className="flex flex-col gap-8" data-testid="remote-access-settings">
    <Section title={label} id="remote-access">
      <Row title={t("Connection", "接続方式")} description={switching
        ? <span role="status">{t("Switching connection…", "接続方式を切り替えています…")}</span>
        : status.enabled ? connectionHelp : undefined}>
        {(["tailscale", "webrtc"] as const).map(mode => <Button key={mode} size="sm"
          variant={selected === mode ? "default" : "outline"} aria-pressed={selected === mode}
          disabled={saving || configuring} onClick={() => {
            if (selected === mode) return;
            setCopied("");
            setRemoving(undefined);
            setManual(false);
            void request({ type: "transport", mode });
          }}>
          {mode === "webrtc" ? "WebRTC" : "Tailscale"}
        </Button>)}
      </Row>
      {showCloudflare && <CloudflareSettings status={status} busy={saving} openExternal={openExternal}
        openFailed={() => setError(t("Could not open Cloudflare.", "Cloudflare を開けませんでした。"))}
        request={event => {
          if (event.type === "setupCloudflare") setManual(false);
          return request(event);
        }} />}
      {showRegistration && <MacRegistrationSettings status={status} busy={saving} request={request} copy={copy} copied={copied} machineName={machineName} />}
      {worker && worker.success && <AddMacSettings key={worker.data} origin={worker.data} busy={saving}
        request={request} copy={copy} copied={copied} />}
      {rtc && !status.enabled && !configuring && !status.rtcRole && <Row title={t("Manual WebRTC settings", "WebRTC の手動設定")}
        description={status.rtcOrigin} body={manual && <div id="manual-webrtc">
          <WebRTCSettings key={status.rtcOrigin} origin={status.rtcOrigin} busy={saving} request={request} />
        </div>}>
        <Button size="sm" variant="outline" aria-expanded={manual} aria-controls={manual ? "manual-webrtc" : undefined}
          onClick={() => setManual(open => !open)}>
          {manual ? t("Hide advanced settings", "詳細設定を閉じる") : t("Advanced settings", "詳細設定")}
        </Button>
      </Row>}
      <Row title={t("Allow remote access", "リモートアクセスを許可")} description={<span id="hvc-remote-access-description">{rtc ? t(
        "Connect directly from your phone, using Cloudflare TURN if necessary. Keep this Mac awake with HiveVibe Code running.",
        "スマホから直接接続し、必要な場合は Cloudflare TURN を経由します。Mac をスリープさせず HiveVibe Code を開いておいてください。") : t(
        "Read your threads, start new ones, send messages and files, answer questions, and respond to approval requests from a phone or another computer on your tailnet. HiveVibe Code sets up Tailscale Serve and removes it when remote access is off or the app quits.",
        "tailnet 上のスマートフォンや別のコンピューターから、スレッドの閲覧や作成、メッセージやファイルの送信、質問への回答や承認依頼への応答ができます。HiveVibe Code は Tailscale Serve を設定し、オフにするかアプリを終了すると解除します。",
      )}</span>}>
        <Switch aria-label={label} aria-describedby="hvc-remote-access-description" checked={status.enabled}
          disabled={saving || configuring || (rtc && !status.rtcOrigin)}
          onCheckedChange={enabled => { setCopied(""); setRemoving(undefined); void request({type: "setEnabled", enabled}); }} />
      </Row>
      {status.enabled && !switching && <Row title={t("Address", "アドレス")} description={
        ready ? <>
          <p className="mb-1 font-mono text-xs break-all text-foreground select-text" data-testid="remote-access-address">{ready}</p>
          <p role="status">{status.openPages > 0
            ? <><span className="me-1.5 inline-block size-1.5 rounded-full bg-success" />{t("A device is connected now.", "デバイスが接続しています。")}</>
            : rtc ? t("Pair a device below, then open this address on that device.", "下でペアリングした端末からこのアドレスを開きます。")
            : t("Open this address on a device signed in to your tailnet.", "tailnet にサインインしたデバイスで、このアドレスを開いてください。")}</p>
        </> : failure
          ? <p role="status">{problemText(failure)}</p>
          : <p role="status">{rtc ? t("Connecting to Cloudflare…", "Cloudflare に接続しています…") : t("Setting up Tailscale Serve…", "Tailscale Serve を設定しています…")}</p>
      }>
        {ready ? <Button size="sm" variant="outline" onClick={() => void copy(ready)}>
          {copied === ready ? <Check size={14} /> : <Copy size={14} />}
          {copied === ready ? t("Copied", "コピーしました") : t("Copy", "コピー")}
        </Button> : failure?.kind === "rtcRevoked" ? undefined : failure ? <div className="flex flex-wrap items-center gap-2 text-xs">
          {failure.kind === "httpsDisabled" && <a href={adminConsole} target="_blank" rel="noreferrer noopener"
            onClick={openExternal ? (event) => { event.preventDefault(); void openExternal(adminConsole); } : undefined}>
            {t("Open admin console", "管理コンソールを開く")}
          </a>}
          <Button size="sm" variant="outline" disabled={saving} onClick={() => void request({ type: "retry" })}>
            {t("Try again", "再試行")}
          </Button>
        </div> : <LoaderCircle className="shrink-0 text-muted-foreground motion-safe:animate-spin" size={16} aria-hidden="true" />}
      </Row>}
    </Section>
    {status.saveError && <p className="settings-error" role="alert">{t(
      `Remote access settings could not be saved · ${status.saveError}`, `リモートアクセス設定を保存できませんでした · ${status.saveError}`,
    )}</p>}
    {error && <p className="settings-error" role="alert">{error}</p>}
    {showCloudflare && status.cloudflareError && <p className="settings-error" role="alert">{status.cloudflareError}</p>}
    {showRegistration && status.macEnrollmentError && <p className="settings-error" role="alert">{status.macEnrollmentError}</p>}
    {status.enabled && !switching && <Section title={t("Devices", "デバイス")} action={
      <Button size="xs" variant="ghost-muted" disabled={saving || !ready || Boolean(status.pairing)} onClick={() => void request({ type: "startPairing" })}>
        <Plus size={15} />{t("Pair a device", "デバイスをペアリング")}
      </Button>
    }>
      {status.pairing && ready && <PairingCard key={status.pairing.code} {...status.pairing} address={status.pairing.address ?? ready} busy={saving}
        copied={copied === status.pairing.address}
        copyInvite={status.pairing.address ? () => void copy(status.pairing!.address!) : undefined}
        cancel={() => void request({ type: "cancelPairing" })} />}
      {status.devices.length > 0 && <p className="text-xs text-muted-foreground">{t(
        "To get notifications, open Settings on your phone’s thread list.",
        "スマホで通知を受け取るには、スマホのスレッド一覧から設定を開いてください。",
      )}</p>}
      {status.devices.map(device => <div key={device.id}>
        <Row title={device.name} description={deviceDetails(device)}>
          <Button size="sm" variant="destructive-outline" disabled={saving || removing === device.id} onClick={() => setRemoving(device.id)}>
            {t("Remove", "削除")}
          </Button>
        </Row>
        {removing === device.id && <div className="border-t border-border/50" role="group" aria-label={t("Remove this device?", "このデバイスを削除しますか？")}>
          <Row title={t("Remove this device?", "このデバイスを削除しますか？")}
            description={t(`${device.name} will need a new pairing code to connect again.`, `${device.name} を再接続するには、新しいペアリングコードが必要です。`)}>
            <Button size="sm" variant="outline" onClick={() => setRemoving(undefined)} autoFocus>{t("Cancel", "キャンセル")}</Button>
            <Button size="sm" variant="destructive-outline" disabled={saving}
              onClick={() => { void request({ type: "removeDevice", id: device.id }); setRemoving(undefined); }}>
              {t("Remove device", "デバイスを削除")}
            </Button>
          </Row>
        </div>}
      </div>)}
      {!status.devices.length && <Row title={t("No paired devices", "ペアリング済みのデバイスがありません")}
        description={t("A device reaches your threads only after you pair it here.", "ここでペアリングしたデバイスからスレッドにアクセスできます。")} />}
      {status.pairingNotice === "attempts" && <p role="alert" className="settings-error">{t(
        "That code was entered wrong too many times. Create a new one.",
        "ペアリングコードの入力を何度も誤ったため、新しいコードを作成してください。",
      )}</p>}
    </Section>}
  </div>;
}
