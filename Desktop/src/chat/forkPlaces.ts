import type { ThreadEnvironment } from "../domain";
import { t } from "../i18n";

export interface ForkPlace {
  id: ThreadEnvironment;
  label: string;
  detail: string;
}

/** Where a fork can run, for the fork button's menu here and the fork sheet on the phone. */
export const forkPlaces = (): [ForkPlace, ...ForkPlace[]] => [
  { id: "local", label: t("Same place", "同じ場所"), detail: t("Shares files with the original thread", "元のスレッドとファイルを共有") },
  { id: "worktree", label: t("New worktree", "新しいワークツリー"), detail: t("Only the files in Git", "Git で管理しているファイルだけ") },
  { id: "cow", label: t("New worktree (CoW)", "新しいワークツリー（CoW）"),
    detail: t("Also copies node_modules, .env and other ignored files", "node_modules や .env なども複製") },
];
