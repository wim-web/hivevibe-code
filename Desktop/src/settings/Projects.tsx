import { folderProjects, orderedProjects } from "../workspace/project-order";
import { useRef, useState } from "react";
import { Archive, ArchiveX, ChevronRight, Folder, Laptop, Trash2, Info, FolderOpen } from "lucide-react";
import { workingDirectory, type Project, type Snapshot } from "../domain";
import type { WorkspaceInvoke } from "../commands";
import { t } from "../i18n";
import type { ProviderInvoke } from "../providers/contract";
import { ProjectIconPicker } from "./ProjectIconPicker";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { PageEmptyState, PageEmptyTile, PageEmptyTiles } from "../ui/PageEmptyState";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ProjectIcon } from "../sidebar/controls";
import { Choice, ConfirmBox, DraftField, Row, Section, Toggle } from "./components";
import { macIconExtension, type SettingsProjectIcon } from "./contract";
import { DefaultModel, type SaveSettings } from "./WorkspaceSettings";

async function importIcon(file: File): Promise<SettingsProjectIcon> {
  if (file.size > 8 * 1024 * 1024 || !/^image\/(png|jpeg|webp|gif|avif|bmp|x-icon|vnd.microsoft.icon|svg\+xml)$/.test(file.type)) {
    throw new Error(t("Choose a supported image of 8 MiB or smaller.", "対応する8 MiB以下の画像を選んでください。"));
  }
  const bitmap = await createImageBitmap(file);
  try {
    const canvas = document.createElement("canvas");
    const scale = Math.min(1, 128 / Math.max(bitmap.width, bitmap.height));
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d");
    if (!context) throw new Error(t("Could not prepare the project icon.", "プロジェクトアイコンを作成できませんでした。"));
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    return { image: { png: canvas.toDataURL("image/png").split(",")[1] ?? "" } };
  } finally { bitmap.close(); }
}

export type WorkspaceAction = (request: Parameters<WorkspaceInvoke>[0]) => Promise<boolean>;
export function ProjectSettings({ snapshot, project, projectID, choose, save, run, providerInvoke, machineName }: {
  snapshot: Snapshot; project?: Project; projectID?: string; choose: (projectID?: string) => void; save: SaveSettings;
  run: WorkspaceAction; providerInvoke?: ProviderInvoke; machineName?: string;
}) {
  const [removing, setRemoving] = useState(false);
  const [choosingIcon, setChoosingIcon] = useState(false);
  const [error, setError] = useState("");
  const image = useRef<HTMLInputElement>(null);
  const projects = folderProjects(snapshot.workspace);
  if (!project) {
    if (projectID) return <p>{t("This project is no longer available.", "このプロジェクトは利用できなくなりました。")}</p>;
    if (!projects.length) return <p>{t("Add a project from the sidebar to configure it here.", "ここで設定するにはサイドバーからプロジェクトを追加してください。")}</p>;
    return <div className="flex flex-col gap-4">
      <PageEmptyState className="pt-8" icon={<FolderOpen />} title={t("Choose a project", "プロジェクトを選択")}
        description={t("Choose a project to manage its name, icon, checkouts and actions.",
          "名前、アイコン、チェックアウト、アクションを管理するプロジェクトを選択してください。")} />
      <Section>
        {projects.map(project => <button type="button" data-slot="project-choice"
          className="flex w-full cursor-pointer items-center gap-3 px-4 py-3 text-left text-sm hover:bg-muted/25"
          key={project.id} onClick={() => choose(project.id)}>
          <ProjectIcon project={project}/><span className="min-w-0 flex-1 truncate">{project.title}
            <span className="block truncate text-xs text-muted-foreground">{project.path}</span>
          </span><ChevronRight className="size-3.5 text-muted-foreground" />
        </button>)}
      </Section>
    </div>;
  }
  const projectAction = (operation: "pin" | "unpin" | "detach" | "relink") =>
    run({ action: "project", projectID: project.id, operation });
  const setIcon = (icon: SettingsProjectIcon | undefined) => save({ action: "project", projectID: project.id, patch: { icon: icon ?? null } });
  const chooseImage = async (file: File) => {
    setError("");
    const extension = macIconExtension.safeParse(file.name.split(".").pop()?.toLowerCase());
    if (!extension.success) return setIcon(await importIcon(file));
    if (file.size > 8 * 1024 * 1024) throw new Error(t("Choose an image of 8 MiB or smaller.", "8 MiB以下の画像を選んでください。"));
    return save({ action: "projectIcon", projectID: project.id, extension: extension.data, bytes: new Uint8Array(await file.arrayBuffer()) });
  };
  const pinned = project.pinned === true;
  const currentBusy = project.conversations.some(thread => ["starting", "running", "stopping"].includes(snapshot.threads[thread.id]?.phase ?? ""));
  const icon = project.icon;
  const iconLabel = !icon ? t("Automatic", "自動") : "image" in icon ? t("Image", "画像") : "emoji" in icon ? icon.emoji._0
    : "symbol" in icon ? icon.symbol._0 + " · " + icon.symbol._1 : icon.monogram._0 + " · " + icon.monogram._1;
  return <>
    <Alert variant="info">
      <Info aria-hidden />
      <AlertDescription>{t("Can't find a setting? Keep this project picked above and hop to any other settings page.",
        "設定が見つかりませんか？上でこのプロジェクトを選択したまま、他の設定ページに移動できます。")}</AlertDescription>
    </Alert>
    <Section id="project-overview">
      <Row title={t("Name", "名前")} description={t("The name shown in the sidebar and thread lists.", "サイドバーとスレッド一覧に表示される、このプロジェクトの名前です。")}>
        <DraftField className="w-full sm:w-64" label={t("Project name", "プロジェクト名")} value={project.title}
          onSave={title => save({ action: "project", projectID: project.id, patch: { title } })}/>
      </Row>
      <Row title={t("Project icon", "プロジェクトのアイコン")} description={iconLabel} reset={project.icon ? () => void setIcon(undefined) : undefined}>
        <ProjectIcon project={project} size={24}/>
        <Button variant="outline" size="sm" aria-label={t("Choose a project icon", "プロジェクトのアイコンを選択")}
          onClick={() => setChoosingIcon(true)}>{t("Choose icon", "アイコンを選択")}</Button>
        <Button variant="outline" size="sm" aria-label={t("Choose a project icon file", "プロジェクトのアイコンファイルを選択")}
          onClick={() => image.current?.click()}>{t("Choose file", "ファイルを選択")}</Button>
        <input type="file" ref={image} hidden accept="image/png,image/jpeg,image/webp,image/gif,image/avif,image/bmp,image/x-icon,image/svg+xml,.ico,.icns,.tif,.tiff,.heic,.heif"
          onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void chooseImage(file)
              .catch(error => setError(error instanceof Error ? error.message : String(error)));
          }}/>
      </Row>
      {error && <p className="settings-error" role="alert">{error}</p>}
      <Row title={t("Pin", "ピン留め")} description={t("Pinned projects come first in project pickers.", "ピン留めしたプロジェクトは、プロジェクトの選択メニューで先頭に表示されます。")}>
        <Toggle label={t("Pin project", "プロジェクトをピン留めする")} value={pinned}
          onChange={value => void projectAction(value ? "pin" : "unpin")}/>
      </Row>
    </Section>
    <Section title={t("New threads", "新規スレッド")}>
      <DefaultModel workspace={snapshot.workspace} project={project} invoke={providerInvoke}/>
    </Section>
    <Section title={t("Checkouts", "チェックアウト")}>
      <Row title={machineName ?? t("This computer", "このコンピュータ")} description={project.path}>
        <Button variant="outline" size="sm" disabled={currentBusy} onClick={() => void projectAction("relink")}>
          <Folder size={14}/>{t("Relink folder…", "フォルダを再リンク…")}
        </Button>
      </Row>
    </Section>
    <Section title={t("Danger", "危険な操作")}>
      <Row title={t("Remove project", "プロジェクトを削除")} description={t(
        "Remove the project from the sidebar. Its folder and threads stay on disk.", "サイドバーから取り除きます。フォルダとスレッドはディスク上に残ります。")}>
        <Button size="sm" variant="destructive-outline" onClick={() => setRemoving(true)}>
          <Trash2 size={14}/>{t("Remove project", "プロジェクトを削除")}
        </Button>
      </Row>
    </Section>
    {choosingIcon && <ProjectIconPicker project={project} close={() => setChoosingIcon(false)}
      apply={async icon => { const saved = await setIcon(icon); if (saved) setChoosingIcon(false); return saved; }}/>}
    {removing && <ConfirmBox title={t(`Remove “${project.title}”?`, `「${project.title}」を削除しますか？`)}
      label={t("Remove project", "プロジェクトを削除")} description={project.path} cancel={() => setRemoving(false)}
      confirm={() => void projectAction("detach").then(saved => { if (saved) { setRemoving(false); choose(); } })}/>}
  </>;
}

export function ArchiveSettings({ snapshot, projectID, run }: { snapshot: Snapshot; projectID?: string; run: WorkspaceAction }) {
  const [checkout, setCheckout] = useState("");
  const project = snapshot.workspace.projects.find(p => p.id === projectID);
  const projects = project ? [project] : orderedProjects(snapshot.workspace).filter(p => !p.detached);
  const paths = project ? [...new Set([project.path, ...project.conversations.map(thread => workingDirectory(project, thread))])].sort() : [];
  const groups = projects.map(project => ({
    project, threads: project.conversations.filter(thread => thread.archived && (!checkout || workingDirectory(project, thread) === checkout))
      .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0)),
  })).filter(group => group.threads.length);

  if (projectID && !project) return <p>{t("This project is no longer available.", "このプロジェクトは利用できなくなりました。")}</p>;
  return <>
    {paths.length > 1 && <div className="settings-scope"><Laptop size={14}/>
      <Choice label={t("Checkout scope", "対象のチェックアウト")} value={checkout}
        choices={[["", t("All checkouts", "すべてのチェックアウト")], ...paths.map(path => [path, path] as const)]}
        onChange={setCheckout}/>
    </div>}
    {!groups.length && <section id="archive" tabIndex={-1} className="flex flex-1 flex-col justify-center pt-20">
      <h2 className="sr-only">{t("Archived threads", "アーカイブ済みのスレッド")}</h2>
      <PageEmptyState icon={<Archive />} title={t("No archived threads", "アーカイブ済みのスレッドはありません")}
        description={t("Threads you archive stay here and can be restored at any time.", "アーカイブしたスレッドはここに残り、いつでも復元できます。")}>
        <PageEmptyTiles>
          <PageEmptyTile icon={<Archive />} title={t("Archive a thread", "スレッドをアーカイブ")}
            description={t("From its menu in the sidebar.", "サイドバーのスレッドのメニューから行えます。")} />
          <PageEmptyTile icon={<ArchiveX />} title={t("Restore a thread", "スレッドを復元")}
            description={t("Use the unarchive button in this list.", "この一覧でアーカイブを解除します。")} />
        </PageEmptyTiles>
      </PageEmptyState>
    </section>}
    {groups.map(({ project, threads }, index) => <Section title={project.title} key={project.id} id={index === 0 ? "archive" : undefined}>
      {threads.map(thread => {
        const active = [thread.id, ...(thread.sideChats ?? []).map(side => side.id)]
          .some(id => ["starting", "running", "stopping"].includes(snapshot.threads[id]?.phase ?? ""));
        return <Row key={thread.id} title={thread.title} description={workingDirectory(project, thread)}>
          <Tooltip>
            <TooltipTrigger render={<Button variant="outline" size="icon-sm" disabled={active || !!thread.worktreeLaunch}
              aria-label={t("Unarchive " + thread.title, thread.title + "のアーカイブを解除")}
              onClick={() => void run({action: "archive", threadID: thread.id, archived: false})} />}>
              <ArchiveX className="size-3.5" />
            </TooltipTrigger>
            <TooltipPopup>{t("Unarchive", "アーカイブを解除")}</TooltipPopup>
          </Tooltip>
        </Row>;
      })}
    </Section>)}
  </>;
}
