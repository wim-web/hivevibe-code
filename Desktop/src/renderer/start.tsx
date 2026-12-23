import { useState, type PointerEvent } from "react";
import { ArrowRight, ChevronRight, FolderOpen, FolderPlus, History, MessageSquarePlus } from "lucide-react";
import type { Project } from "../domain";
import icon from "../../../Remote/public/icon-180.png";
import { t } from "../i18n";
import { ProjectIcon } from "../sidebar/controls";

export function Welcome({ appName, start, login, discover, busy }: {
  appName: string; start(): void; login(): void; discover(): void; busy: boolean;
}) {
  return <div className="hvc-welcome">
    <img className="hvc-brand" alt="" src={icon} />
    <h1>{t(`Welcome to ${appName}`, `${appName} へようこそ`)}</h1>
    <p>{t("Start with ChatGPT or choose another provider in Settings.", "ChatGPT で始めるか、設定で別のプロバイダーを選べます。")}</p>
    <div className="hvc-start-actions">
      <button type="button" onClick={login}>{t("Sign in…", "サインイン…")}</button>
      <button type="button" className="primary" disabled={busy} onClick={start}>{t("Start", "始める")}<ArrowRight size={15} /></button>
    </div>
    <button type="button" className="hvc-text-button" onClick={discover}><History size={15} />
      {t("Find Pi projects", "Pi のプロジェクトを探す")}
    </button>
  </div>;
}

export function Home({ projects, add, create }: {
  projects: Project[]; add(): void; create(projectID: string | null): void;
}) {
  const scratch = <button key="scratch" onClick={() => create(null)}><MessageSquarePlus size={18} />
    <span>{t("Start without a project", "プロジェクトなしで始める")}</span><kbd>⌥⌘N</kbd></button>;
  return <main className="hvc-home"><div>
    <h1>{t("New thread", "新しいスレッド")}</h1>
    <p>{t("Choose a project or start without one.", "プロジェクトを選ぶか、プロジェクトなしで始めます。")}</p>
    <div className="hvc-home-list">
      {projects.map(project => project.kind ? scratch :
        <button key={project.id} onClick={() => create(project.id)}>
          <ProjectIcon project={project} size={18} />
          <span>{project.title}<small>{project.path}</small></span><ChevronRight size={15} />
        </button>)}
      <button onClick={add}>{projects.length ? <FolderPlus size={18} /> : <FolderOpen size={18} />}
        <span>{t("Add project", "プロジェクトを追加")}</span><kbd>⌘O</kbd></button>
      {!projects.some(p => p.kind) && scratch}
    </div>
  </div></main>;
}

export function usePaneWidth(key: string, initial: number, minimum: number, maximum: number) {
  const clamp = (next: number) => Math.min(maximum, Math.max(minimum, next));
  const [preferred, set] = useState(() => Number(localStorage.getItem(key)) || initial);
  const width = clamp(preferred);
  const update = (next: number) => {
    const size = Math.round(clamp(next));
    set(size);
    localStorage.setItem(key, String(size));
  };
  function start(event: PointerEvent, sign: number) {
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const initialX = event.clientX;
    const resize = (move: globalThis.PointerEvent) => update(width + sign * (move.clientX - initialX));
    window.addEventListener("pointermove", resize);
    target.addEventListener("lostpointercapture", () => window.removeEventListener("pointermove", resize), { once: true });
  }
  return {
    width,
    divider: (sign: number) => <div role="separator" aria-orientation="vertical" aria-valuemin={minimum}
      aria-valuemax={maximum} aria-valuenow={width} tabIndex={0} className="hvc-divider" onPointerDown={event => start(event, sign)}
      onDoubleClick={() => update(initial)} onKeyDown={event => {
        if (event.key === "ArrowLeft") update(width - 10 * sign);
        if (event.key === "ArrowRight") update(width + 10 * sign);
      }} />,
  };
}
