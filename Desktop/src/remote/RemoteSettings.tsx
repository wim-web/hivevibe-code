import { Check, Copy, LoaderCircle, Plus } from "lucide-react";
import { toDataURL } from "qrcode";
import { useEffect, useRef, useState } from "react";
import { date } from "../domain";
import { t } from "../i18n";
import type { RemoteDevice, RemoteProblem, RemoteRequest, RemoteResponse } from "./contract";
import { Row, Section } from "../settings/components";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import "./remoteSettings.css";

const adminConsole = "https://login.tailscale.com/admin/dns";
const unknownStatus: RemoteResponse = { enabled: false, phase: { kind: "off" }, openPages: 0, devices: [] };

export interface RemoteSettingsProps {
  invoke: (request: RemoteRequest) => Promise<RemoteResponse>;
  response?: RemoteResponse;
  openExternal?: (url: string) => void | Promise<void>;
  writeClipboard?: (text: string) => void | Promise<void>;
}

function problemText(problem: RemoteProblem): string {
  switch (problem.kind) {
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

function PairingCard({ address, code, expiresAt, cancel, busy }: {
  address: string; code: string; expiresAt: number; cancel: () => void; busy: boolean;
}) {
  const [image, setImage] = useState("");
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    let live = true;
    void toDataURL(address, { errorCorrectionLevel: "M", width: 160, margin: 2 }).then(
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
    {image && <img src={image} width={144} height={144} alt={t(`QR code for ${address}`, `${address} の QR コード`)} />}
    <div className="hvc-remote-pairing-content">
      <p>{t("Scan the QR code or open the address on the device. Then enter this pairing code there.",
        "デバイスで QR コードを読み取るか、アドレスを開いてから、このペアリングコードを入力してください。")}</p>
      <strong className="hvc-remote-code" data-testid="remote-pairing-code">{code.slice(0, 4)} {code.slice(4)}</strong>
      <span className="hvc-remote-countdown">{t(`Expires in ${clock}`, `有効期限まで ${clock}`)}</span>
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

export function RemoteSettings({ invoke, response, openExternal, writeClipboard }: RemoteSettingsProps) {
  const [local, setLocal] = useState<RemoteResponse>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [copied, setCopied] = useState("");
  const [removing, setRemoving] = useState<string>();
  const active = useRef(false);
  const inFlight = useRef(false);
  const revision = useRef(0);
  const invokeRef = useRef(invoke);
  useEffect(() => { invokeRef.current = invoke; }, [invoke]);

  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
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
        if (live && current === revision.current) setLocal(status);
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
    setBusy(true);
    setError("");
    try {
      const next = await invokeRef.current(event);
      if (active.current) setLocal(next);
    } catch (error) {
      if (active.current) setError(error instanceof Error ? error.message : String(error));
    } finally {
      inFlight.current = false;
      if (active.current) setBusy(false);
    }
  };

  const status = response ?? local ?? unknownStatus;
  const ready = status.phase.kind === "ready" ? status.phase.address : undefined;
  const saving = busy || (!local && response === undefined && !error);
  const failure = status.phase.kind === "problem" ? status.phase.problem : undefined;
  const copy = async (address: string) => {
    try {
      if (writeClipboard) await writeClipboard(address);
      else await navigator.clipboard.writeText(address);
      if (active.current) setCopied(address);
    } catch {
      if (active.current) setError(t("Could not copy the address.", "アドレスをコピーできませんでした。"));
    }
  };

  const label = t("Remote access", "リモートアクセス");
  return <div className="flex flex-col gap-8" data-testid="remote-access-settings">
    <Section title={label} id="remote-access">
      <Row title={t("Allow remote access", "リモートアクセスを許可")} description={<span id="hvc-remote-access-description">{t(
        "Read your threads, start new ones, send messages and files, answer questions, and respond to approval requests from a phone or another computer on your tailnet. HiveVibe Code sets up Tailscale Serve and removes it when remote access is off or the app quits.",
        "tailnet 上のスマートフォンや別のコンピューターから、スレッドの閲覧や作成、メッセージやファイルの送信、質問への回答や承認依頼への応答ができます。HiveVibe Code は Tailscale Serve を設定し、オフにするかアプリを終了すると解除します。",
      )}</span>}>
        <Switch aria-label={label} aria-describedby="hvc-remote-access-description" checked={status.enabled} disabled={saving}
          onCheckedChange={enabled => { setCopied(""); setRemoving(undefined); void request({type: "setEnabled", enabled}); }} />
      </Row>
      {status.enabled && <Row title={t("Address", "アドレス")} description={
        ready ? <>
          <p className="mb-1 font-mono text-xs break-all text-foreground select-text" data-testid="remote-access-address">{ready}</p>
          <p role="status">{status.openPages > 0
            ? <><span className="me-1.5 inline-block size-1.5 rounded-full bg-success" />{t("A device is connected now.", "デバイスが接続しています。")}</>
            : t("Open this address on a device signed in to your tailnet.", "tailnet にサインインしたデバイスで、このアドレスを開いてください。")}</p>
        </> : failure
          ? <p role="status">{problemText(failure)}</p>
          : <p role="status">{t("Setting up Tailscale Serve…", "Tailscale Serve を設定しています…")}</p>
      }>
        {ready ? <Button size="sm" variant="outline" onClick={() => void copy(ready)}>
          {copied === ready ? <Check size={14} /> : <Copy size={14} />}
          {copied === ready ? t("Copied", "コピーしました") : t("Copy", "コピー")}
        </Button> : failure ? <div className="flex flex-wrap items-center gap-2 text-xs">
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
    {status.enabled && <Section title={t("Devices", "デバイス")} action={
      <Button size="xs" variant="ghost-muted" disabled={saving || !ready || Boolean(status.pairing)} onClick={() => void request({ type: "startPairing" })}>
        <Plus size={15} />{t("Pair a device", "デバイスをペアリング")}
      </Button>
    }>
      {status.pairing && ready && <PairingCard key={status.pairing.code} address={ready} {...status.pairing} busy={saving}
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
