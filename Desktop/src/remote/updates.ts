import type { AppUpdate, Outcome, UpdateRequest } from "../../../Remote/src/shared/protocol";
import type { Snapshot } from "../domain";
import { isBusy } from "../main/state";
import type { Updater } from "../update/updater";

export interface UpdateOptions {
  updater: Updater;
  current: string;
  canRestart(): boolean;
  close(): void;
}

export function updateBlocker({ threads, terminalJobs }: Snapshot): AppUpdate["busy"] {
  if (Object.values(threads).some(thread => isBusy(thread) || thread.runningSubagentCount || thread.backgroundTasks?.length)) return "agent";
  if (terminalJobs && Object.values(terminalJobs).some(count => count > 0)) return "terminal";
}

export class RemoteUpdates {
  private restarting?: () => boolean;
  private cancelled = false;

  constructor(private readonly options: UpdateOptions, private readonly blocker: (fresh: boolean) => AppUpdate["busy"],
    private readonly changed: () => void) {}

  state(): AppUpdate {
    const { current, updater } = this.options;
    // Installer errors can include local paths. Only expose the state needed to offer a retry.
    const { status, version, changes, omitted, percent } = updater.state;
    return {
      current, status: this.restarting ? "restarting" : status, version, changes, omitted, percent,
      busy: status === "ready" ? this.blocker(false) : undefined,
      cancelled: status === "ready" && this.cancelled || undefined,
    };
  }

  async run(request: UpdateRequest, available: () => boolean): Promise<Outcome> {
    const { updater, canRestart, close } = this.options;
    const { status, version } = updater.state;
    const stale = { ok: false, error: "updateChanged" } as const;
    if (!available()) return { ok: false, error: "unpaired" };
    if (this.restarting || status === "checking" || status === "downloading") return stale;
    if (request.action !== "check" && request.version !== version) return stale;
    if (request.action !== "install") {
      if (status === "ready") return stale;
      // Checking and downloading can both outlive a phone request. Progress travels over the live stream.
      void updater.run(request.action);
      return { ok: true };
    }
    if (status !== "ready" || !canRestart()) return stale;
    if (this.blocker(true)) return { ok: false, error: "updateBusy" };
    let result: Outcome = stale;
    await updater.requestInstall(async staged => staged === request.version, () => {
      // Verifying the signed bundle takes time. A device can be revoked or a new turn can start meanwhile.
      const paired = available();
      if (!paired || !canRestart() || this.blocker(true)) {
        updater.cancelInstall();
        result = { ok: false, error: paired ? "updateBusy" : "unpaired" };
        return;
      }
      this.cancelled = false;
      this.restarting = available;
      this.changed();
      result = { ok: true };
      close();
    });
    return result;
  }

  // The window saves composer and file edits before acknowledging close. Check again at that boundary.
  finishClose(saved: boolean): boolean {
    if (!this.restarting) return saved;
    if (saved && this.restarting() && !this.blocker(true)) return true;
    this.restarting = undefined;
    this.cancelled = true;
    this.options.updater.cancelInstall();
    this.changed();
    return false;
  }
}
