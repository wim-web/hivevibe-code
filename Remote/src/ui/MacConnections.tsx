import { useEffect, useState, type FormEvent } from "react";
import { acceptAccessFragment, forgetAccess, invitation, readAccess, savedMacs, selectDevice } from "../peer/access";
import { phone } from "../peer/connection";
import { useText } from "./text";

export function reloadMacHome() {
  phone.reset();
  location.replace("/");
}

export function MacConnections({ unreachable = false, showPairingLink = false }: {
  unreachable?: boolean; showPairingLink?: boolean;
}) {
  const t = useText();
  const [error, setError] = useState("");
  const [, refresh] = useState(0);
  useEffect(() => {
    const changed = () => refresh(value => value + 1);
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, []);

  const macs = savedMacs();
  const current = readAccess();
  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const link = String(new FormData(event.currentTarget).get("link") ?? "").trim();
    const url = URL.parse(link);
    if (url?.origin !== location.origin || !invitation(url.hash)) {
      setError(t("Paste a pairing link for this site.", "このサイトのペアリングリンクを貼り付けてください。"));
      return;
    }
    acceptAccessFragment(url.hash);
    reloadMacHome();
  };

  return <div className="pair">
    {macs.length > 0 && <section aria-label={t("Paired Macs", "ペアリング済みの Mac")}>
      <h2 className="sheet-label">{t("Paired Macs", "ペアリング済みの Mac")}</h2>
      {macs.map(mac => {
        const distinguish = !mac.name || macs.some(other => other.id !== mac.id && other.name === mac.name);
        const label = distinguish ? `${mac.name || "Mac"} · ${mac.id.slice(-6)}` : mac.name;
        return <button type="button" key={mac.id} className="option" disabled={mac.active} onClick={() => {
          selectDevice(mac.id);
          reloadMacHome();
        }}>
          <span className="option-name">{label}</span>
          {mac.active && <small className="muted">{t("Selected", "選択中")}</small>}
        </button>;
      })}
    </section>}
    {unreachable && current && current.id !== "invite" && <button type="button" className="destructive" onClick={() => {
      if (!window.confirm(t("Forget this Mac on this device? You’ll need to pair again to reconnect.",
        "このデバイスからこの Mac を削除しますか？再接続するにはペアリングが必要です。"))) return;
      forgetAccess(current);
      reloadMacHome();
    }}>{t("Forget this Mac", "この Mac を削除")}</button>}
    <details open={showPairingLink || undefined}>
      <summary>{macs.length > 0 ? t("Add another Mac", "別の Mac を追加") : t("Add a Mac", "Mac を追加")}</summary>
      <form className="pair" onSubmit={add}>
        <p className="sheet-note">{t("On your Mac, open Settings › Remote access, choose Pair a device, and copy the pairing link.",
          "Mac の「設定 › リモートアクセス」で「デバイスをペアリング」を選び、ペアリングリンクをコピーしてください。")}</p>
        <label className="sheet-search">
          <input name="link" aria-label={t("Pairing link", "ペアリングリンク")} type="password" autoComplete="off"
            placeholder={t("Paste pairing link", "ペアリングリンクを貼り付け")} required />
        </label>
        <button type="submit">{t("Open pairing link", "ペアリングリンクを開く")}</button>
        {error && <p className="status" role="status">{error}</p>}
      </form>
    </details>
  </div>;
}
