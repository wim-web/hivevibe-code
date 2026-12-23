import "../ui/tokens.css";
import "./style.css";
import { useEffect, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { AlertTriangle, FolderOpen, LoaderCircle } from "lucide-react";
import type { Desktop, Startup } from "../bridge";
import { applyChanges } from "../changes";
import { setLanguage, t } from "../i18n";
import { defaultDeviceSettings } from "../settings/contract";
import { applyDeviceSettings, deviceLanguage } from "../settings/theme";
import { App } from "./App";
import { TooltipProvider } from "../ui/tooltip";

function LoadingWorkspace() {
  return <div className="hvc-splash" role="status">
    <LoaderCircle className="hvc-spin" aria-hidden="true" />
    <strong>{t("Opening workspace…", "ワークスペースを開いています…")}</strong>
  </div>;
}

export function DesktopRoot({ bridge }: { bridge: Desktop }) {
  const [startup, setStartup] = useState<Startup>();
  const [pending, setPending] = useState(false);
  const [retry, setRetry] = useState<"retry" | "restore">();
  const theme = startup?.status === "ready" ? startup.snapshot.deviceSettings ?? defaultDeviceSettings : defaultDeviceSettings;
  const language = deviceLanguage(theme, navigator.language);
  setLanguage(language);
  useLayoutEffect(() => {
    document.documentElement.lang = language;
    const system = window.matchMedia("(prefers-color-scheme: dark)");
    const apply = () => { applyDeviceSettings(document.documentElement, theme, system.matches); };
    apply();
    system.addEventListener("change", apply);
    return () => system.removeEventListener("change", apply);
  }, [theme, language]);

  useEffect(() => {
    let active = true;
    let current: Startup | undefined;
    async function load() {
      setPending(true);
      try {
        const next = await bridge.load(retry);
        if (active) { current = next; setStartup(next); }
      } catch (error) {
        if (active) setStartup({ status: "failed", path: "", message: String(error), canRestore: false });
      } finally {
        if (active) setPending(false);
      }
    }
    const stop = bridge.on("changes", patch => {
      if (current?.status !== "ready") return;
      const snapshot = applyChanges(current.snapshot, patch);
      if (!snapshot) { void load(); return; }
      current = { ...current, snapshot };
      setStartup(current);
    });
    void load();
    return () => { active = false; stop(); };
  }, [bridge, retry]);

  useEffect(() => {
    if (!startup) return;
    bridge.ready();
    if (startup.status === "failed") {
      return bridge.on("menu", event => {
        if (event === "shutdown" || event === "close") bridge.finishClose(true);
      });
    }
  }, [bridge, startup?.status]);

  if (!startup || (startup.status === "failed" && pending)) return <LoadingWorkspace />;
  if (startup.status === "failed") {
    return <div className="hvc-splash"><div className="hvc-recovery">
      <AlertTriangle size={24} />
      <h1>{t("Could not open this workspace", "ワークスペースを開けませんでした")}</h1>
      <p>{startup.message}</p>
      {startup.path && <code><FolderOpen size={14} /> {startup.path}</code>}
      <div>
        <button className="primary" disabled={pending} onClick={() => setRetry(retry === "retry" ? undefined : "retry")}>
          {t("Retry", "再試行")}
        </button>
        {startup.canRestore && <button disabled={pending} onClick={() => {
          if (window.confirm(t("Restore the previous workspace and keep the damaged file?", "破損したファイルを残し、前回の状態に復元しますか？"))) setRetry("restore");
        }}>{t("Restore previous workspace", "前のワークスペースに復元")}</button>}
      </div>
    </div></div>;
  }
  return <TooltipProvider delay={600} timeout={400}><App bridge={bridge} startup={startup} device={theme} /></TooltipProvider>;
}

const root = document.getElementById("root");
if (root && window.hvc) createRoot(root).render(<DesktopRoot bridge={window.hvc} />);

if (root && window.hvcCapture) {
  const bridge = window.hvcCapture;
  document.documentElement.classList.add("hvc-capture");
  void import("../capture/Overlay").then(({ Overlay }) => createRoot(root).render(<Overlay bridge={bridge} />));
}
