import { t } from "../i18n";
import { product, repository } from "./release";
import type { UpdateAction, UpdateState } from "./updater";

// How the sidebar's round update button looks, after T3 Code v0.1.16's resolveSidebarUpdatePresentation.
export function updateControl(state: UpdateState, now = Date.now()) {
  const {status, version = "", changes = [], percent, error} = state;
  const action: UpdateAction = status === "ready" ? "install" : version ? "download" : "check";
  const checking = status === "checking";
  const downloading = status === "downloading";
  const details = !checking && (action !== "check" || downloading);
  const tooltip = checking ? t("Checking for updates…", "更新を確認しています…")
    : !details ? t("Check for updates", "更新を確認")
    : downloading ? t(`Downloading update (${percent ?? 0}%)`, `更新をダウンロードしています (${percent ?? 0}%)`)
    : action === "install" ? t(`Update ${version} downloaded. Click to restart and install.`, `更新 ${version} をダウンロードしました。クリックすると再起動してインストールします。`)
    : status === "error" ? t(`Download failed for ${version}. Click to retry.`, `${version} のダウンロードに失敗しました。クリックして再試行してください。`)
    : t(`Update ${version} ready to download`, `更新 ${version} をダウンロードできます`);
  const days = state.published === undefined ? undefined
    : Math.round((new Date(now).setHours(0, 0, 0, 0) - new Date(state.published).setHours(0, 0, 0, 0)) / 86_400_000);
  const omitted = state.omitted ?? 0;
  return {
    action, tooltip,
    icon: checking ? "checking" : downloading ? "downloading" : action === "install" ? "downloaded" : action === "download" ? "available" : "idle",
    filled: details,
    detail: !details && status === "current" ? t("Up to date", "最新の状態です") : undefined,
    disabled: checking || downloading,
    notes: details && changes.length > 0 ? {
      title: status === "available" ? t("Update ready to download", "更新をダウンロードできます") : tooltip,
      subtitle: status !== "available" ? undefined
        : days === undefined ? version : version + " · " + (days <= 0 ? t("today", "今日") : t(days + "d ago", days + " 日前")),
      changes,
      link: omitted === 0 ? t("View release on GitHub", "GitHub でリリースを表示")
        : t(omitted === 1 ? "1 more change on GitHub" : omitted + " more changes on GitHub", "GitHub に他 " + omitted + " 件の変更"),
      url: `https://github.com/${repository}/releases` + (omitted === 0 ? "/tag/v" + version : ""),
    } : undefined,
    // The About page's version row, after AboutSection.
    about: {
      label: action === "download" && !downloading ? t("Download", "ダウンロード") : action === "install" ? t("Install", "インストール")
        : checking ? t("Checking…", "確認しています…") : downloading ? t("Downloading…", "ダウンロードしています…")
        : status === "current" ? t("Up to Date", "最新です") : t("Check for Updates", "更新を確認"),
      description: error ?? (details ? t("Update available.", "更新があります。") : undefined),
    },
    confirm: t(`Install update ${version} and restart ${product}?`, `更新 ${version} をインストールして ${product} を再起動しますか？`),
  } as const;
}

// What to tell the user when a step they started fails; `before` is the status it failed from.
export function updateFailure(before: UpdateState["status"] | undefined, state: UpdateState) {
  if (state.status !== "error" || !state.error || before === "error") return undefined;
  const title = before === "ready" ? t("Could not install update", "更新をインストールできませんでした")
    : before === "downloading" ? t("Could not download update", "更新をダウンロードできませんでした")
    : t("Could not check for updates", "更新を確認できませんでした");
  return title + ": " + state.error.replace(/^\w*Error: /, "");
}
