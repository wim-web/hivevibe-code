import { t } from "../i18n";
import type { UpdateAction, UpdateState } from "./updater";

export function updateControl(state: UpdateState, invoke: (action: UpdateAction) => void) {
  const {status, version, changes, percent, error} = state;
  const action = status === "ready" ? "install" : version ? "download" : "check";
  const label = status === "downloading" ? t("Downloading", "ダウンロード中") + " " + percent + "%"
    : status === "checking" ? t("Checking…", "確認中…")
    : status === "error" ? t("Retry", "再試行")
    : action === "install" ? t("Restart to update", "再起動して更新")
    : action === "download" ? t("Download update", "更新をダウンロード")
    : t("Check for updates", "アップデートを確認");
  const description = error ?? (version ? [version, ...(changes ?? [])].join("\n")
    : status === "current" ? t("You’re up to date.", "最新版です。")
    : t("Check for new versions of HiveVibe Code.", "HiveVibe Code の新しいバージョンを確認します。"));
  return {label, description, disabled: status === "checking" || status === "downloading", check: () => invoke(action)};
}
