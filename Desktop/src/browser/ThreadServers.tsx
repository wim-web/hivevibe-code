import { ChevronDown, ChevronUp, Globe, LoaderCircle, Square } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { t } from "../i18n";
import type { BrowserInvoke, ThreadLocalServer } from "./contract";
import "./browser.css";

// List layout, page size, and modified click behavior from T3 Code v0.1.12
// apps/web/src/components/chat/ThreadServersPanel.tsx (MIT).
const pageSize = 4;

interface ThreadServersProps {
  threadID: string;
  invoke: BrowserInvoke;
  onOpen: () => void;
}

export function ThreadServers(props: ThreadServersProps) {
  return <ServerList key={props.threadID} {...props} />;
}

function ServerList({ threadID, invoke, onOpen }: ThreadServersProps) {
  const [servers, setServers] = useState<ThreadLocalServer[]>([]);
  const [limit, setLimit] = useState(pageSize);
  const [stopping, setStopping] = useState<string>();
  const [error, setError] = useState("");
  const refresh = useRef<() => void>(undefined);
  const active = useRef(false);

  useEffect(() => {
    active.current = true;
    let live = true;
    let scanning = false;
    let pending = false;
    const scan = () => {
      if (document.visibilityState === "hidden") return;
      if (scanning) {
        pending = true;
        return;
      }
      scanning = true;
      void invoke({ type: "servers", threadID }).then(result => {
        if (live && result.type === "servers") setServers(result.servers);
      }).catch(() => {})
        .finally(() => {
          scanning = false;
          if (live && pending) {
            pending = false;
            scan();
          }
        });
    };
    scan();
    refresh.current = scan;
    const interval = window.setInterval(scan, 3000);
    document.addEventListener("visibilitychange", scan);
    return () => {
      live = false;
      active.current = false;
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", scan);
      refresh.current = undefined;
    };
  }, [invoke, threadID]);

  function open(server: ThreadLocalServer, external: boolean) {
    setError("");
    void invoke({ type: "openServer", threadID, serverID: server.id, external }).then(result => {
      if (active.current && result.type === "state" && !external) onOpen();
    }).catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)));
  }

  function stop(server: ThreadLocalServer) {
    setError("");
    setStopping(server.id);
    void invoke({ type: "stopServer", threadID, serverID: server.id })
      .catch((failure: unknown) => setError(failure instanceof Error ? failure.message : String(failure)))
      .finally(() => {
        setStopping(undefined);
        refresh.current?.();
      });
  }

  if (!servers.length && !error) return null;
  const remaining = Math.min(pageSize, Math.max(0, servers.length - limit));
  return <section className="browser-servers" aria-label={t("Servers", "サーバー")}>
    <h3>{t("Servers", "サーバー")}</h3>
    {servers.slice(0, limit).map(server => {
      const address = `localhost:${server.port}`;
      const label = server.owner === "agent" ? t("Agent", "エージェント") : t("Terminal", "ターミナル");
      return <div className="browser-server-row" key={server.id}>
        <button type="button" className="browser-server-open"
          title={t("Open in the browser panel. Command-click for your browser.", "ブラウザパネルで開きます。⌘クリックで既定のブラウザを開きます。")}
          onClick={event => open(server, event.metaKey || event.ctrlKey)}
          onAuxClick={event => { if (event.button === 1) { event.preventDefault(); open(server, true); } }}>
          <Globe size={15} />
          <span><strong>{address}</strong><small>{[label, server.processName].filter(Boolean).join(" · ")}</small></span>
        </button>
        <button type="button" className="icon browser-server-stop" disabled={stopping !== undefined}
          title={t("Stop server", "サーバーを停止")} aria-label={t(`Stop ${address}`, `${address} を停止`)}
          data-stopping={stopping === server.id} onClick={() => stop(server)}>
          {stopping === server.id ? <LoaderCircle size={13} /> : <Square size={11} fill="currentColor" />}
        </button>
      </div>;
    })}
    {servers.length > pageSize && <button type="button" className="browser-server-more"
      onClick={() => setLimit(previous => remaining ? previous + pageSize : pageSize)}>
      {remaining ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
      {remaining ? t(`Show ${remaining} more`, `さらに ${remaining} 件を表示`) : t("Show less", "表示を減らす")}
    </button>}
    {error && <div className="browser-notice" role="alert">{error}</div>}
  </section>;
}
