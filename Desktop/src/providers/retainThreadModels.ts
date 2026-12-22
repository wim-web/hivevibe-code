import { isDeepStrictEqual } from "node:util";
import { account, effectiveModel, type ModelSettings, type Project, type Workspace } from "../domain";

// Run before changing the default so existing conversations can retain their original account.
export function retainThreadModels(workspace: Workspace, project: Project, next: ModelSettings, busy?: (id: string) => boolean) {
  const previous = project.modelOverride ?? workspace.model;
  if (isDeepStrictEqual(previous, next)) return;
  for (const thread of project.conversations) {
    if (thread.modelSelection || thread.importedPiSessionID) continue;
    const running = busy?.(thread.id);
    const started = thread.historyModel != null || thread.isDraft === false || thread.forkOrigin ||
      thread.composerSubmission || thread.worktreeLaunch?.stage === "sendPrompt";
    if (running || started && account(previous) !== account(next)) {
      thread.historyModel = effectiveModel(workspace, project, thread);
      if (running) thread.retainsHistoryModel = true;
    }
  }
}
