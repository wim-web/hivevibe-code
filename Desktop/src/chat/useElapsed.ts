import { useEffect, useState } from "react";
import { t } from "../i18n";

export function useElapsed(startMs: number | undefined) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (startMs === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startMs]);
  const seconds = startMs === undefined ? 0 : Math.max(0, Math.floor((now - startMs) / 1000));
  return seconds < 60 ? t(`${seconds}s`, `${seconds}秒`)
    : seconds < 3_600
      ? t(`${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, "0")}s`,
        `${Math.floor(seconds / 60)}分 ${String(seconds % 60).padStart(2, "0")}秒`)
      : t(`${Math.floor(seconds / 3_600)}h ${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}m`,
        `${Math.floor(seconds / 3_600)}時間 ${String(Math.floor(seconds / 60) % 60).padStart(2, "0")}分`);
}
