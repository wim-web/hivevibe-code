import { useEffect, useRef, useState } from "react";
import { phone, usingRtc } from "../peer/connection";
import type { PreviewSource } from "../shared/protocol";
import { useText } from "./text";

export function ThreadPreview({ threadID, messageID, source, title }: {
  threadID: string; messageID: string; source: PreviewSource; title: string;
}) {
  const t = useText();
  const frame = useRef<HTMLIFrameElement>(null);
  const [height, setHeight] = useState(220);
  const query = new URLSearchParams({ threadID, messageID, kind: source.kind });
  if (source.kind === "visualization") query.set("line", String(source.line));

  const path = "/api/preview?" + query;
  useEffect(() => {
    if (!usingRtc) return;
    const controller = new AbortController();
    function receive(event: MessageEvent) {
      if (event.origin !== "null" || event.source !== frame.current?.contentWindow ||
          event.data !== "hvc-preview-ready" || !event.ports[0]) return;
      window.removeEventListener("message", receive);
      const port = event.ports[0];
      void phone.request(path, { signal: controller.signal }).then(response => response.text()).then(html => {
        if (!controller.signal.aborted) port.postMessage(html);
      }).catch(() => {}).finally(() => port.close());
    }
    window.addEventListener("message", receive);
    frame.current!.src = "/frame";
    return () => {
      controller.abort();
      window.removeEventListener("message", receive);
    };
  }, [path]);

  useEffect(() => {
    function resize(event: MessageEvent) {
      if (event.origin !== "null" || event.source !== frame.current?.contentWindow
          || event.data?.type !== "hvc-preview-height") return;
      const { height } = event.data;
      if (typeof height === "number" && Number.isFinite(height)) setHeight(Math.min(720, Math.max(44, Math.ceil(height))));
    }
    window.addEventListener("message", resize);
    return () => window.removeEventListener("message", resize);
  }, []);

  return <iframe ref={frame} className="thread-preview" title={title || t("HTML preview", "HTMLプレビュー")}
    src={usingRtc ? undefined : path} sandbox="allow-scripts" loading="lazy" referrerPolicy="no-referrer" height={height} />;
}
