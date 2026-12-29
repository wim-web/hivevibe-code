import { useEffect, useState } from "react";
import { notificationKinds, type BrowserSubscription, type NotificationKind, type Outcome, type PushSettings, type PushUpdate } from "../shared/protocol";
import { useText } from "./text";

type DevicePush = PushSettings & { manager: PushManager; subscription: PushSubscription | null };
type State = "loading" | "unsupported" | "unavailable" | DevicePush;
type Preference = NotificationKind | "thisDeviceOnly";

async function pushManager(settings: PushSettings) {
  const workers = navigator.serviceWorker;
  if (!settings.perMac) {
    await workers.register("/push.js");
    return (await workers.ready).pushManager;
  }
  const registration = await workers.register("/push.js", { scope: "/push/" + encodeURIComponent(settings.publicKey) + "/" });
  const worker = registration.installing ?? registration.waiting;
  if (!registration.active && worker) await new Promise<void>((resolve, reject) => {
    const changed = () => {
      if (worker.state !== "activated" && worker.state !== "redundant") return;
      worker.removeEventListener("statechange", changed);
      if (registration.active) resolve();
      else reject(new Error("Notification worker failed"));
    };
    worker.addEventListener("statechange", changed);
    changed();
  });
  return registration.pushManager;
}

// Prepare the worker and key ahead of the tap. The permission prompt needs a user gesture.
export async function preparePush(read: () => Promise<PushSettings>): Promise<State> {
  if (!("serviceWorker" in navigator && "PushManager" in window && "Notification" in window)) return "unsupported";
  const settings = await read();
  const manager = await pushManager(settings);
  return { ...settings, manager, subscription: await manager.getSubscription() };
}

function serverKey(encoded: string) {
  return Uint8Array.from(atob(encoded.replaceAll("-", "+").replaceAll("_", "/")), char => char.charCodeAt(0));
}

export async function enablePush(device: DevicePush, save: (subscription: BrowserSubscription) => Promise<PushSettings>) {
  if (Notification.permission !== "granted" && await Notification.requestPermission() !== "granted") {
    throw new Error("permission");
  }
  const applicationServerKey = serverKey(device.publicKey);
  const previous = device.subscription?.options.applicationServerKey;
  if (previous && !new Uint8Array(previous).every((byte, index) => applicationServerKey[index] === byte)) {
    await device.subscription?.unsubscribe();
  }
  const subscription = await device.manager.subscribe({ userVisibleOnly: true, applicationServerKey });
  const { p256dh, auth } = subscription.toJSON().keys ?? {};
  if (!p256dh || !auth) throw new Error("subscription");
  const settings = await save({ endpoint: subscription.endpoint, keys: { p256dh, auth } });
  return { ...device, ...settings, subscription };
}

export function PushNotifications({ request }: { request: (options: { data: PushUpdate }) => Promise<Outcome> }) {
  const t = useText();
  const [state, setState] = useState<State>("loading");
  const [pending, setPending] = useState<Preference | "subscription" | null>(null);
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);

  useEffect(() => {
    let active = true;
    void preparePush(async () => {
      const outcome = await request({ data: {} });
      if (!outcome.ok || !outcome.push) throw new Error("unavailable");
      return outcome.push;
    }).then(value => { if (active) setState(value); }, () => { if (active) setState("unavailable"); });
    return () => { active = false; };
  }, [request, attempt]);

  if (state === "unsupported") return <p className="sheet-note">{t(
    "Notifications are unavailable here. On iPhone or iPad, add this page to the Home Screen and open it there.",
    "このブラウザでは通知を使えません。iPhone・iPad では「ホーム画面に追加」して、そこから開いてください。",
  )}</p>;
  if (state === "unavailable") return <button type="button" onClick={() => { setState("loading"); retry(attempt + 1); }}>
    {t("Retry loading notifications", "通知設定を再読み込み")}</button>;
  if (state === "loading") return <p className="sheet-note" role="status">{t("Checking notifications…", "通知設定を確認中…")}</p>;

  const denied = Notification.permission === "denied";
  const enabled = state.enabled && (Boolean(state.subscription) || denied);
  const labels = {
    done: t("Work finished", "作業完了"),
    failed: t("Errors", "エラー"),
    approval: t("Approval requests", "承認待ち"),
    question: t("Agent questions", "エージェントからの質問"),
    thisDeviceOnly: t("Only requests from this device", "この端末からの依頼のみ"),
  };
  const change = async (target: Preference | "subscription") => {
    setPending(target);
    setError("");
    const save = async (data: PushUpdate) => {
      const outcome = await request({ data });
      if (!outcome.ok || !outcome.push) throw new Error("push");
      return outcome.push;
    };
    try {
      if (target !== "subscription") {
        const update = target === "thisDeviceOnly"
          ? { thisDeviceOnly: !state.thisDeviceOnly }
          : { kinds: state.kinds.includes(target) ? state.kinds.filter(kind => kind !== target) : [...state.kinds, target] };
        setState({ ...state, ...update });
        const settings = await save(update);
        setState({ ...state, ...settings });
      } else if (enabled) {
        const settings = await save({ subscription: null });
        await state.subscription?.unsubscribe().catch(() => false);
        setState({ ...state, ...settings, subscription: null });
      } else {
        setState(await enablePush(state, subscription => save({ subscription })));
      }
    } catch {
      setState(state);
      if (target !== "subscription" || enabled || Notification.permission !== "denied") setError(t(
        "Couldn’t update notifications. Check your connection and try again.",
        "通知設定を変更できませんでした。接続を確認して、もう一度お試しください。",
      ));
    } finally {
      setPending(null);
    }
  };
  const preference = (target: Preference) => {
    const on = target === "thisDeviceOnly" ? state.thisDeviceOnly : state.kinds.includes(target);
    return <button type="button" key={target} className="option" role="switch" aria-checked={on}
      disabled={pending !== null} onClick={() => change(target)}>
      <span className="option-name">{labels[target]}</span>
      <span className={on ? "switch on" : "switch"} aria-hidden="true" />
    </button>;
  };
  return <div className="device-notifications">
    <button type="button" onClick={() => change("subscription")} disabled={pending !== null || (!enabled && (denied || !state.kinds.length))}>
      {pending === "subscription" ? t("Updating…", "変更中…") : enabled ? t("Turn off notifications", "通知をオフにする") : t("Turn on notifications", "通知をオンにする")}
    </button>
    <p className="sheet-note" role="status">{denied
      ? t("Allow notifications in device or browser settings.", "端末またはブラウザの設定で通知を許可してください。")
      : !state.kinds.length ? t("Select a type to receive notifications.", "通知を受け取るには種類を選んでください。")
      : enabled ? t("Notifications show the project name and event.", "通知にはプロジェクト名と作業状況が表示されます。")
      : t("Notifications show the project name. Turning them on sends a test notification.", "通知にはプロジェクト名が表示されます。オンにすると確認通知が届きます。")}</p>
    <div role="group" aria-label={t("Notification types", "通知の種類")}>
      {notificationKinds.map(preference)}
    </div>
    <div role="group" aria-label={t("Request source", "依頼元")}>
      {preference("thisDeviceOnly")}
    </div>
    {error && <p className="error" role="alert">{error}</p>}
  </div>;
}
