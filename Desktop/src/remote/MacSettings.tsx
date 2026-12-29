import { useEffect, useState } from "react";
import { t } from "../i18n";
import { Row } from "../settings/components";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { macFingerprint, macName, macRegistration, managedWorkerOrigin, type MacRegistration, type RemoteRequest, type RemoteResponse } from "./contract";

interface Props {
  busy: boolean;
  request: (event: RemoteRequest) => Promise<RemoteResponse | undefined>;
  copy: (value: string) => Promise<void>;
  copied: string;
}

function EnrollmentExpiry({ expiresAt }: { expiresAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const remaining = `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return <span className="text-xs text-muted-foreground">{t(`Expires in ${remaining}`, `有効期限まで ${remaining}`)}</span>;
}

export function MacRegistrationSettings({ status, busy, request, copy, copied, machineName }: Props & {
  status: RemoteResponse; machineName?: string;
}) {
  const [editing, setEditing] = useState(false);
  const [forget, setForget] = useState(false);
  const [origin, setOrigin] = useState("");
  const [name, setName] = useState(() => {
    const label = macName.safeParse(machineName?.trim());
    return label.success ? label.data : t("This Mac", "この Mac");
  });
  const enrollment = status.macEnrollment;
  const nameLabel = t("Mac name", "Mac の名前");

  if (status.rtcRole === "member") return status.enabled ? null : <Row title={t("Registered Mac", "登録済みの Mac")}
    description={forget ? t("Remove the keys and phone pairings from this Mac?", "この Mac からキーとスマホとのペアリングを削除しますか？") : undefined}>
    {forget ? <>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => setForget(false)}>{t("Cancel", "キャンセル")}</Button>
      <Button size="sm" variant="destructive-outline" disabled={busy} onClick={async () => {
        if (await request({ type: "forgetRtc" })) setForget(false);
      }}>{t("Remove registration", "登録を削除")}</Button>
    </> : <Button size="sm" variant="outline" disabled={busy} onClick={() => setForget(true)}>{t("Remove registration", "登録を削除")}</Button>}
  </Row>;

  const title = t("Register with an existing Worker", "既存の Worker に登録");
  if (enrollment) {
    const { registration, step } = enrollment;
    const exported = JSON.stringify(registration);
    return <Row title={title} description={<>
      <p className="font-mono break-all select-text">{enrollment.origin}</p>
      <p>{t("Paste the request on a registered Mac and compare this fingerprint. Finish registration after approval.",
        "登録済みの Mac でリクエストを貼り付け、照合コードが一致することを確認してください。承認されたら登録を完了します。")}</p>
    </>} body={<div className="grid gap-2 pt-2 pb-2">
      <div className="flex flex-wrap items-center gap-2">
        <code className="text-sm select-text">{macFingerprint(registration.id)}</code>
        <EnrollmentExpiry key={registration.id} expiresAt={enrollment.expiresAt} />
      </div>
      {step !== "waiting" && <p role="status" className="text-xs text-muted-foreground">{step === "checking"
        ? t("Checking approval…", "承認を確認しています…") : t("Saving to Keychain…", "キーチェーンに保存しています…")}</p>}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={step === "saving"} onClick={() => void copy(exported)}>
          {copied === exported ? t("Copied", "コピーしました") : t("Copy registration request", "登録リクエストをコピー")}
        </Button>
        <Button size="sm" disabled={busy || step !== "waiting"} onClick={() => void request({ type: "finishMacEnrollment", id: registration.id })}>
          {t("Finish registration", "登録を完了")}
        </Button>
        <Button size="sm" variant="outline" disabled={busy || step === "saving"} onClick={() => void request({ type: "cancelMacEnrollment", id: registration.id })}>
          {t("Cancel registration", "登録をキャンセル")}
        </Button>
      </div>
    </div>} />;
  }

  const worker = managedWorkerOrigin.safeParse(origin);
  return <Row title={title} description={t("Copy the Worker URL from a Mac that is already set up.",
    "設定済みの Mac から Worker URL をコピーしてください。")}
    body={editing && <div className="grid gap-2 pt-2 pb-2">
      <label className="grid gap-1 text-xs text-muted-foreground">Worker URL
        <Input nativeInput size="sm" type="url" value={origin} autoComplete="off" spellCheck={false} autoCapitalize="off" maxLength={120}
          aria-invalid={origin.length > 0 && !worker.success} disabled={busy} onChange={event => setOrigin(event.target.value)} />
      </label>
      <label className="grid gap-1 text-xs text-muted-foreground">{nameLabel}
        <Input nativeInput size="sm" value={name} autoComplete="off" maxLength={128} disabled={busy}
          onChange={event => setName(event.target.value)} />
      </label>
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="outline" disabled={busy} onClick={() => setEditing(false)}>{t("Cancel", "キャンセル")}</Button>
        <Button size="sm" disabled={busy || !worker.success || !macName.safeParse(name.trim()).success}
          onClick={() => { if (worker.success) void request({ type: "beginMacEnrollment", origin: worker.data, name: name.trim() }); }}>
          {t("Create registration request", "登録リクエストを作成")}
        </Button>
      </div>
    </div>}>
    {!editing && <Button size="sm" variant="outline" disabled={busy} onClick={() => setEditing(true)}>{t("Register this Mac", "この Mac を登録")}</Button>}
  </Row>;
}

function parseRegistration(text: string): MacRegistration | undefined {
  try { return macRegistration.parse(JSON.parse(text)); } catch { return undefined; }
}

export function AddMacSettings({ busy, request, copy, copied, origin }: Props & { origin: string }) {
  const [expanded, setExpanded] = useState(false);
  const [text, setText] = useState("");
  const [approved, setApproved] = useState(false);
  const registration = parseRegistration(text);
  const label = t("Registration request", "登録リクエスト");
  return <Row title={t("Mac registration", "Mac の登録")} description={<p className="font-mono break-all select-text">{origin}</p>}
    body={expanded && <div className="grid gap-2 pt-2 pb-2">
      <label className="grid gap-1 text-xs text-muted-foreground">{label}
        <Textarea size="sm" rows={2} value={text} maxLength={1024} disabled={busy} autoComplete="off" spellCheck={false}
          placeholder={t("Paste the request copied from the other Mac", "相手の Mac でコピーしたリクエストを貼り付け")}
          aria-invalid={text.trim().length > 0 && !registration} onChange={event => {
            setText(event.target.value);
            setApproved(false);
          }} />
      </label>
      {registration && <div className="flex flex-wrap items-center gap-2">
        <p className="flex-1 text-xs text-muted-foreground">{t("Compare this fingerprint on both Macs before approving.", "承認する前に両方の Mac で照合コードが一致することを確認してください。")}{" "}
          <bdi>{registration.name}</bdi>{" "}<code className="text-foreground select-text">{macFingerprint(registration.id)}</code>
        </p>
        <Button size="sm" disabled={busy} onClick={async () => {
          const result = await request({ type: "approveMac", registration });
          if (result?.approvedMacID === registration.id) {
            setText("");
            setApproved(true);
          }
        }}>{t("Approve Mac", "Mac を承認")}</Button>
      </div>}
      {approved && <p role="status" className="text-xs text-muted-foreground">{t("Mac approved. Finish registration on the other Mac.",
        "Mac を承認しました。相手の Mac で登録を完了してください。")}</p>}
    </div>}>
    <Button size="sm" variant="outline" onClick={() => void copy(origin)}>
      {copied === origin ? t("Copied", "コピーしました") : t("Copy Worker URL", "Worker URL をコピー")}
    </Button>
    <Button size="sm" variant="outline" aria-expanded={expanded} disabled={busy} onClick={() => {
      setExpanded(!expanded);
      setApproved(false);
    }}>{expanded ? t("Close", "閉じる") : t("Add a Mac", "Mac を追加")}</Button>
  </Row>;
}
