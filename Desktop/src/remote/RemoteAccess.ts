import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isDeepStrictEqual } from "node:util";
import { generateVAPIDKeys, sendNotification, WebPushError } from "web-push";
import { z } from "zod";
import { notificationKinds, type AppCommand, type AppEvent, type AppUpdate, type BrowserSubscription, type NotificationKind,
  type Outcome, type PushUpdate } from "../../../Remote/src/shared/protocol";
import type { Snapshot } from "../domain";
import { t } from "../i18n";
import { repository } from "../update/release";
import type { FromPeer, MemberRtcConfig, OwnerRtcConfig, RtcConfig, ToPeer } from "../../../Remote/src/shared/rtc";
import type { CredentialVault } from "../providers/credentials";
import { CloudflareSetupError, managedWorkerOrigin, memberRtcConfig, rtcConfig, remoteRequest, type CloudflareSetup, type CloudflareStep,
  type MacEnrollment, type MacRegistration,
  type RemoteAction, type RemotePairing, type RemotePhase, type RemoteResponse } from "./contract";
import { RemoteTailscale } from "./RemoteTailscale";
import { RemoteThreadFeed, type FeedOptions } from "./RemoteThreadFeed";
import { loadAttachments, stageMedia, type ReadSentImage, type ResizeImage } from "./media";
import { approveMac, checkMac, macIDForToken, MacEnrollmentError } from "./macEnrollment";
import { pushKinds, pushSubscription } from "./pushSubscription";
import { device, port, serverEvent } from "./serverEvents";
import { remoteThread } from "./threadRows";
import type { RemoteUpdates } from "./updates";

const savedDevice = device.extend({
  pairedAt: z.number(), lastSeenAt: z.number().nullish().transform((value) => value ?? undefined),
  push: pushSubscription.optional().catch(undefined),
  pushKinds: pushKinds.optional().catch([]),
  pushThisDeviceOnly: z.boolean().optional().catch(true),
});
const settingsSchema = z.object({
  mode: z.enum(["tailscale", "webrtc"]).default("tailscale"),
  rtcOrigin: z.string().optional(),
  rtcManaged: z.boolean().optional(),
  rtcRole: z.literal("member").optional(),
  enabled: z.boolean().nullish().transform((value) => value ?? false),
  port: port.nullish().transform((value) => value ?? undefined),
  served: z.object({ httpsPort: port, localPort: port }).nullish().transform((value) => value ?? undefined),
  devices: z.array(savedDevice).nullish().transform((value) => value ?? []),
  vapid: z.strictObject({ publicKey: z.string().length(87), privateKey: z.string().length(43) }).optional().catch(undefined),
});
type Settings = z.infer<typeof settingsSchema>;
type RequestEvent = Extract<AppEvent, { id: string; device: string }>;
type Result = Extract<AppCommand, { type: "result" }>;
const fileName = "remote-access.json";
const pairingLifetime = 300_000;
const macEnrollmentLifetime = 10 * 60_000;
const steadyRun = 10_000;
const maxRestarts = 5;
const timestamp = (milliseconds: number) => (milliseconds - Date.UTC(2001, 0, 1)) / 1000;
const detail = (error: unknown) => error instanceof Error ? error.message : String(error);
const keychainError = () => new CloudflareSetupError(t("Check Keychain access.", "キーチェーンへのアクセスを確認してください。"));
const expiredMacEnrollment = () => t("The registration request expired. Create a new one.", "登録リクエストの有効期限が切れました。新しく作成してください。");

function loadSettings(root: string): Settings {
  try {
    return settingsSchema.parse(JSON.parse(readFileSync(join(root, fileName), "utf8")));
  } catch {
    return settingsSchema.parse({});
  }
}

function saveSettings(root: string, settings: Settings) {
  mkdirSync(root, { mode: 0o700, recursive: true });
  const temporary = join(root, `.${fileName}-${randomUUID()}`);
  try {
    writeFileSync(temporary, JSON.stringify(settings, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    renameSync(temporary, join(root, fileName));
  } finally {
    rmSync(temporary, { force: true });
  }
}

export type PeerFactory = (receive: (id: string, packet: FromPeer) => void, failed: () => void) => {
  send(id: string, packet: ToPeer): void;
  close(): void;
};

export interface CloudflareOptions {
  signal: AbortSignal;
  progress: (step: CloudflareStep) => void;
  onRevokeFailure: () => void;
  choose: (accounts: { id: string; name: string }[]) => Promise<string>;
  vault: CredentialVault;
  account: string;
  previous?: OwnerRtcConfig;
}

interface CloudflareAttempt {
  state: CloudflareSetup;
  controller: AbortController;
  choose?: { resolve: (id: string) => void; reject: (error: unknown) => void };
  finished?: Promise<void>;
}

interface MacEnrollmentAttempt {
  state: MacEnrollment;
  config: MemberRtcConfig;
  controller: AbortController;
  expiry: NodeJS.Timeout;
  finished?: Promise<void>;
}

interface Server {
  peer?: ReturnType<PeerFactory>;
  phoneKey?: string;
  child: ChildProcessWithoutNullStreams;
  input: ReturnType<typeof createInterface>;
  uploads: string;
  closed: Promise<void>;
  listeningSince?: number;
  feed?: RemoteThreadFeed;
  update?: AppUpdate;
}

export interface RemoteAccessOptions extends FeedOptions {
  root: string;
  nodePath: string;
  entry: string;
  env?: NodeJS.ProcessEnv;
  appName?: string;
  dev?: boolean;
  snapshot: () => Snapshot;
  updates?: Pick<RemoteUpdates, "state" | "run">;
  perform: (request: RemoteAction, available?: () => boolean) => Promise<Outcome>;
  resizeImage?: ResizeImage;
  readSentImage?: ReadSentImage;
  onChange?: () => void;
  vault?: CredentialVault;
  peerFactory?: PeerFactory;
  setupCloudflare?: (options: CloudflareOptions) => Promise<OwnerRtcConfig>;
  findTailscale?: () => RemoteTailscale | undefined;
  clock?: () => number;
}

export class RemoteAccess {
  private settings: Settings;
  private readonly rtcAccount: string;
  private editingRtc = false;
  private cloudflare?: CloudflareAttempt;
  private cloudflareError?: string;
  private macEnrollment?: MacEnrollmentAttempt;
  private macEnrollmentError?: string;
  private readonly macApprovalController = new AbortController();
  private phase: RemotePhase = { kind: "off" };
  private pairing?: RemotePairing;
  private pairingNotice?: "attempts";
  private pairingTimer?: NodeJS.Timeout;
  private saveError?: string;
  private openPages = 0;
  private server?: Server;
  private tailnet: Promise<void> = Promise.resolve();
  private switching?: Promise<void>;
  private connecting?: Server;
  private tailscale?: RemoteTailscale;
  private terminated = false;
  private portRetries = 0;
  private restarts = 0;
  private readonly clock: () => number;

  constructor(private readonly options: RemoteAccessOptions) {
    this.settings = loadSettings(options.root);
    this.rtcAccount = "remote.webrtc." + createHash("sha256").update(options.root).digest("hex");
    this.clock = options.clock ?? Date.now;
  }

  start(): void {
    if (this.settings.enabled && !this.server && !this.switching && !this.terminated) this.startServer();
  }

  status(): RemoteResponse {
    return {
      mode: this.settings.mode, rtcOrigin: this.settings.rtcOrigin,
      rtcManaged: this.settings.rtcManaged, cloudflareAvailable: Boolean(this.options.setupCloudflare && this.options.vault && this.options.peerFactory),
      rtcRole: this.settings.rtcRole, macEnrollmentAvailable: Boolean(this.options.vault && this.options.peerFactory),
      macEnrollment: this.macEnrollment?.state, macEnrollmentError: this.macEnrollmentError,
      cloudflareSetup: this.cloudflare?.state, cloudflareError: this.cloudflareError,
      enabled: this.settings.enabled, phase: this.phase, pairing: this.pairing,
      pairingNotice: this.pairingNotice, openPages: this.openPages, saveError: this.saveError,
      devices: this.settings.devices.filter(device => !!device.webrtc === (this.settings.mode === "webrtc"))
        .map(({ id, name, login, pairedAt, lastSeenAt, push, pushKinds }) =>
        ({ id, name, login, pairedAt, lastSeenAt, notifications: Boolean(push) && pushKinds?.length !== 0 })),
    };
  }

  async invoke(value: unknown): Promise<RemoteResponse> {
    const request = remoteRequest.parse(value);
    if (this.terminated) return this.status();
    if (request.type === "cancelCloudflare" || request.type === "chooseCloudflareAccount") {
      const attempt = this.cloudflare;
      if (attempt?.state.id === request.attempt) {
        if (request.type === "cancelCloudflare") this.cancelCloudflare(attempt);
        else if (attempt.state.step.kind === "account" && attempt.choose) {
          if (!attempt.state.step.accounts.some(account => account.id === request.id)) {
            throw new Error(t("Choose a listed Cloudflare account.", "一覧から Cloudflare アカウントを選んでください。"));
          }
          const choice = attempt.choose;
          attempt.choose = undefined;
          this.cloudflareStep(attempt, { kind: "starting" });
          choice.resolve(request.id);
        }
      }
      return this.status();
    }
    if (this.cloudflare && request.type === "setupCloudflare") {
      throw new Error(t("Setup is already in progress on this Mac.", "この Mac では設定が進行中です。"));
    }
    if (request.type === "cancelMacEnrollment" || request.type === "finishMacEnrollment") {
      const attempt = this.macEnrollment;
      if (attempt?.state.registration.id === request.id && attempt.state.step !== "saving") {
        if (request.type === "cancelMacEnrollment") this.clearMacEnrollment(attempt);
        else this.finishMacEnrollment(attempt);
      }
      return this.status();
    }
    if (this.editingRtc || this.cloudflare || this.macEnrollment) return this.status();
    switch (request.type) {
      case "transport": {
        if (this.settings.mode === request.mode) break;
        this.settings.mode = request.mode;
        if (!this.settings.enabled) {
          this.save();
          break;
        }
        const switching = this.removeServe(this.closeServer());
        this.switching = switching;
        if (request.mode === "webrtc" && !this.settings.rtcOrigin) this.settings.enabled = false;
        this.phase = { kind: this.settings.enabled ? "starting" : "off" };
        this.resetRetries();
        this.save();
        await switching;
        if (this.switching === switching) {
          this.switching = undefined;
          this.start();
        }
        break;
      }
      case "setupCloudflare":
        this.beginCloudflare(request.update);
        break;
      case "beginMacEnrollment":
        this.beginMacEnrollment(request.origin, request.name);
        break;
      case "approveMac": {
        const approvedMacID = await this.approveMac(request.registration);
        return { ...this.status(), approvedMacID };
      }
      case "saveRtc":
      case "forgetRtc": {
        if (this.settings.enabled || (request.type === "saveRtc" && this.settings.rtcRole === "member")) break;
        const { vault, peerFactory } = this.options;
        if (!vault || !peerFactory) throw new Error(t("WebRTC is unavailable here.", "この環境では WebRTC を利用できません。"));
        this.editingRtc = true;
        try {
          if (request.type === "saveRtc") {
            await vault.set(this.rtcAccount, JSON.stringify(request.config));
            this.settings.rtcOrigin = request.config.origin;
            this.settings.mode = "webrtc";
          } else {
            await vault.remove(this.rtcAccount + ".setup");
            await vault.remove(this.rtcAccount);
            delete this.settings.rtcOrigin;
            delete this.settings.rtcRole;
            this.settings.devices = this.settings.devices.filter(device => !device.webrtc);
          }
          delete this.settings.rtcManaged;
          this.cloudflareError = undefined;
          this.macEnrollmentError = undefined;
          this.save();
        } catch {
          throw new Error(t("Check Keychain access.", "キーチェーンへのアクセスを確認してください。"));
        } finally {
          this.editingRtc = false;
        }
        break;
      }
      case "setEnabled":
        if (request.enabled === this.settings.enabled) break;
        this.settings.enabled = request.enabled;
        this.save();
        if (request.enabled) {
          this.resetRetries();
          this.start();
        } else {
          this.closeServer();
          this.setPhase({ kind: "off" });
          await this.removeServe();
        }
        break;
      case "retry":
        if (!this.settings.enabled || this.switching) break;
        this.resetRetries();
        if (this.settings.mode === "webrtc") {
          this.closeServer();
          this.startServer();
        } else if (this.server?.listeningSince !== undefined) this.connect(this.server);
        else if (!this.server) this.startServer();
        break;
      case "startPairing":
        if (this.phase.kind === "ready" && this.server && !this.pairing) {
          const code = String(randomInt(100_000_000)).padStart(8, "0");
          const invitation = this.server.phoneKey ? randomBytes(32).toString("base64url") : undefined;
          const address = invitation ? this.phase.address + "/#hvc=" + this.server.phoneKey + "." + invitation : undefined;
          this.pairing = { code, expiresAt: this.clock() + pairingLifetime, ...(address && { address }) };
          this.pairingNotice = undefined;
          this.send(this.server, { type: "pairing", code, expiresAt: this.pairing.expiresAt, invitation });
          this.pairingTimer = setTimeout(() => this.cancelPairing(), pairingLifetime);
          this.pairingTimer.unref();
          this.publish();
        }
        break;
      case "cancelPairing":
        this.cancelPairing();
        break;
      case "removeDevice":
        this.removeDevice(request.id);
        break;
      case "status":
        break;
    }
    return this.status();
  }

  changed(): void {
    this.server?.feed?.changed();
    if (this.server?.update?.status === "ready") this.updateChanged();
  }

  updateChanged(): void {
    const server = this.server;
    if (!server || !this.options.updates) return;
    const update = this.options.updates.state();
    if (isDeepStrictEqual(server.update, update)) return;
    server.update = update;
    this.send(server, { type: "appUpdate", update });
  }

  notify(threadID: string, kind: NotificationKind, remoteDeviceID?: string): void {
    if (this.phase.kind !== "ready" || !this.settings.vapid) return;
    const scope = remoteThread(this.options.snapshot().workspace, threadID, { includeWorktreeLaunch: true });
    if (!scope || scope.thread.providerSubagent || scope.thread.importedPiSessionID) return;
    // Scheduled runs can still be waiting for a decision or child agents when a turn ends.
    const stage = scope.thread.automationRun?.stage;
    if ((kind === "done" || kind === "failed") && stage && ("investigating" in stage || "fixing" in stage)) return;
    // Thread titles can include a prompt. Only use the project's display name on the lock screen.
    const name = scope.project.kind === "scratch" ? "" : scope.project.title.replace(/\s+/g, " ").trim();
    const projectName = Array.from(name).slice(0, 120).join("") || undefined;
    for (const device of this.settings.devices) {
      if (!!device.webrtc !== (this.settings.mode === "webrtc")) continue;
      const subscription = device.push;
      if (!subscription || (device.pushKinds && !device.pushKinds.includes(kind))) continue;
      if (device.pushThisDeviceOnly && device.id !== remoteDeviceID) continue;
      void this.push(subscription, { kind, threadID, projectName, ...(device.webrtc && { device: device.id }) }).catch(error => {
        // A late response must never turn off a replacement subscription.
        if (error instanceof WebPushError && (error.statusCode === 404 || error.statusCode === 410)
            && device.push === subscription && this.settings.devices.includes(device)) {
          delete device.push;
          this.save();
        }
      });
    }
  }

  private async push(subscription: BrowserSubscription, alert: { kind: NotificationKind; threadID: string; projectName?: string; device?: string }
    | { kind: "enabled"; device?: string }) {
    const keys = this.settings.vapid;
    if (!keys) throw new Error("missing push key");
    // Phones with the previous service worker still read the heading from appName.
    const heading = alert.kind === "enabled" ? t("Notifications", "通知設定") : alert.projectName ?? t("No project", "プロジェクトなし");
    const payload = JSON.stringify({ ...alert, appName: heading });
    await sendNotification(subscription, payload, {
      vapidDetails: { ...keys, subject: `https://github.com/${repository}` },
      TTL: 300, urgency: "high", timeout: 8_000,
    });
  }

  private async pushSettings(server: Server, id: string, update: PushUpdate): Promise<Pick<Result, "push" | "error">> {
    const entry = this.settings.devices.find(item => item.id === id);
    if (!entry) return { error: "unpaired" };
    const keys = this.settings.vapid ??= generateVAPIDKeys();
    const { subscription } = update;
    const kinds = update.kinds ?? entry.pushKinds ?? [...notificationKinds];
    const thisDeviceOnly = update.thisDeviceOnly ?? entry.pushThisDeviceOnly ?? false;
    const push = subscription === undefined ? entry.push : subscription ?? undefined;
    const result = { push: { publicKey: keys.publicKey, enabled: Boolean(push), kinds, thisDeviceOnly,
      ...(entry.webrtc && this.settings.rtcRole === "member" && { perMac: true }) } };
    if (subscription === undefined && update.kinds === undefined && update.thisDeviceOnly === undefined) return result;
    if (subscription) {
      try {
        await this.push(subscription, { kind: "enabled", ...(entry.webrtc && { device: id }) });
      } catch {
        return { error: "push" };
      }
      // The device may have disconnected or turned notifications off while the test was in flight.
      if (!this.available(server, id) || !this.settings.devices.includes(entry)) return { error: "unavailable" };
    }
    const previous = this.settings.devices;
    this.settings.devices = previous.map(device => {
      if (device === entry) return { ...device, push, pushKinds: kinds, pushThisDeviceOnly: thisDeviceOnly };
      // Re-pairing the same browser can reuse its old endpoint.
      if (subscription && device.push?.endpoint === subscription.endpoint) return { ...device, push: undefined };
      return device;
    });
    this.save();
    if (this.saveError) {
      this.settings.devices = previous;
      return { error: "save" };
    }
    return result;
  }

  async terminate(): Promise<void> {
    if (this.terminated) return;
    this.terminated = true;
    const cloudflare = this.cloudflare;
    if (cloudflare) this.cancelCloudflare(cloudflare);
    const enrollment = this.macEnrollment;
    if (enrollment && enrollment.state.step !== "saving") this.clearMacEnrollment(enrollment);
    this.macApprovalController.abort();
    const closed = this.closeServer();
    this.setPhase({ kind: "off" });
    await Promise.all([closed, this.removeServe(), cloudflare?.finished, enrollment?.finished]);
  }

  private beginMacEnrollment(origin: string, name: string): void {
    if (this.settings.enabled || this.settings.rtcOrigin) return;
    if (!this.options.vault || !this.options.peerFactory) {
      throw new Error(t("WebRTC is unavailable here.", "この環境では WebRTC を利用できません。"));
    }
    const hostToken = randomBytes(32).toString("hex");
    const registration = { id: macIDForToken(hostToken), name };
    const expire = () => {
      if (this.macEnrollment !== attempt || attempt.state.step === "saving") return;
      this.clearMacEnrollment(attempt, expiredMacEnrollment());
    };
    const attempt: MacEnrollmentAttempt = {
      config: { role: "member", origin, hostToken },
      state: { origin, registration, expiresAt: this.clock() + macEnrollmentLifetime, step: "waiting" },
      controller: new AbortController(), expiry: setTimeout(expire, macEnrollmentLifetime).unref(),
    };
    this.macEnrollment = attempt;
    this.macEnrollmentError = undefined;
    this.publish();
  }

  private clearMacEnrollment(attempt: MacEnrollmentAttempt, error?: string): void {
    clearTimeout(attempt.expiry);
    attempt.controller.abort();
    this.macEnrollment = undefined;
    this.macEnrollmentError = error;
    this.publish();
  }

  private finishMacEnrollment(attempt: MacEnrollmentAttempt): void {
    if (attempt.state.step !== "waiting") return;
    attempt.state = { ...attempt.state, step: "checking" };
    this.macEnrollmentError = undefined;
    attempt.finished = this.runMacEnrollment(attempt);
    this.publish();
  }

  private async runMacEnrollment(attempt: MacEnrollmentAttempt): Promise<void> {
    const { config, controller: { signal } } = attempt;
    const { registration, expiresAt } = attempt.state;
    const expired = () => {
      if (this.clock() < expiresAt) return false;
      this.clearMacEnrollment(attempt, expiredMacEnrollment());
      return true;
    };
    const vault = this.options.vault!;
    try {
      if (expired()) return;
      await checkMac(config, registration.id, signal);
      if (signal.aborted || expired()) return;
      const saved = await vault.get(this.rtcAccount).catch(() => { throw keychainError(); });
      if (signal.aborted || expired()) return;
      attempt.state = { ...attempt.state, step: "saving" };
      this.publish();
      await this.persistRtc(vault, config, {
        ...this.settings, mode: "webrtc", rtcOrigin: config.origin, rtcRole: "member", rtcManaged: undefined,
      }, saved);
      this.cloudflareError = undefined;
      this.clearMacEnrollment(attempt);
    } catch (error) {
      if (signal.aborted || expired()) return;
      attempt.state = { ...attempt.state, step: "waiting" };
      this.macEnrollmentError = error instanceof CloudflareSetupError ? error.message
        : error instanceof MacEnrollmentError && error.kind === "denied"
          ? t("Approve this request on a registered Mac, then try again.", "登録済みの Mac でこのリクエストを承認してから再試行してください。")
          : error instanceof MacEnrollmentError && error.kind === "upgrade"
            ? t("Update the Worker from the Mac that set it up, then try again.", "Worker を設定した Mac で更新してから再試行してください。")
            : t("Could not verify Mac registration with this Worker. Try again.", "この Worker で Mac の登録を確認できませんでした。再試行してください。");
      this.publish();
    }
  }

  private async approveMac(registration: MacRegistration): Promise<string | undefined> {
    const { vault } = this.options;
    const origin = managedWorkerOrigin.safeParse(this.settings.rtcOrigin);
    const enrolled = this.settings.rtcRole === "member";
    if (!vault || (!this.settings.rtcManaged && !enrolled) || !origin.success) {
      throw new Error(t("Approve registration requests on a Mac already set up with this Worker.",
        "この Worker の設定が済んでいる Mac で登録リクエストを承認してください。"));
    }
    this.editingRtc = true;
    const { signal } = this.macApprovalController;
    try {
      let config: RtcConfig;
      try {
        config = (enrolled ? memberRtcConfig : rtcConfig).parse(JSON.parse(await vault.get(this.rtcAccount) ?? "null"));
        if (config.origin !== origin.data) throw keychainError();
      } catch {
        throw keychainError();
      }
      signal.throwIfAborted();
      await approveMac(config, registration, signal);
      signal.throwIfAborted();
      return registration.id;
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof CloudflareSetupError) throw error;
      if (error instanceof MacEnrollmentError) {
        if (error.kind === "upgrade" || (enrolled && error.kind === "denied")) {
          throw new Error(t("This Mac could not approve the request. If the Worker is out of date, turn off remote access on the Mac that set it up and choose Update Worker.",
            "この Mac ではリクエストを承認できませんでした。Worker が古い場合は、設定した Mac でリモートアクセスをオフにし、「Worker を更新」を選んでください。"));
        }
        if (error.kind === "blocked") {
          throw new Error(t("The Worker cannot accept this registration request. Create a new request on the other Mac.",
            "Worker がこの登録リクエストを受け付けられません。相手の Mac で新しいリクエストを作成してください。"));
        }
      }
      throw new Error(t("Could not approve this registration request. Try again.", "この登録リクエストを承認できませんでした。再試行してください。"));
    } finally {
      this.editingRtc = false;
    }
  }

  private beginCloudflare(update: boolean): void {
    const { setupCloudflare, vault, peerFactory } = this.options;
    if (this.settings.enabled || this.settings.rtcRole === "member") return;
    if (!setupCloudflare || !vault || !peerFactory) {
      throw new Error(t("Cloudflare setup is unavailable here.", "この環境では Cloudflare を設定できません。"));
    }
    if (update ? !this.settings.rtcManaged || !this.settings.rtcOrigin : this.settings.rtcOrigin) return;
    const attempt: CloudflareAttempt = {
      state: { id: randomUUID(), step: { kind: "starting" } },
      controller: new AbortController(),
    };
    this.cloudflare = attempt;
    this.cloudflareError = undefined;
    attempt.finished = Promise.resolve().then(() => this.runCloudflare(attempt, setupCloudflare, vault, update));
    this.publish();
  }

  private cloudflareStep(attempt: CloudflareAttempt, step: CloudflareSetup["step"]): void {
    attempt.state = { id: attempt.state.id, step };
    this.publish();
  }

  private cancelCloudflare(attempt: CloudflareAttempt): void {
    const { kind } = attempt.state.step;
    if (kind === "saving" || kind === "cancelling") return;
    this.cloudflareStep(attempt, { kind: "cancelling" });
    attempt.controller.abort();
    attempt.choose?.reject(attempt.controller.signal.reason);
    attempt.choose = undefined;
  }

  private async runCloudflare(attempt: CloudflareAttempt, setup: NonNullable<RemoteAccessOptions["setupCloudflare"]>,
    vault: CredentialVault, update: boolean): Promise<void> {
    const { signal } = attempt.controller;
    let revokeFailed = false;
    try {
      signal.throwIfAborted();
      let saved: string | undefined;
      let previous: OwnerRtcConfig | undefined;
      if (update) {
        try {
          saved = await vault.get(this.rtcAccount);
          previous = rtcConfig.parse(JSON.parse(saved ?? ""));
          if (previous.origin !== this.settings.rtcOrigin) throw keychainError();
        } catch {
          throw keychainError();
        }
      }
      signal.throwIfAborted();
      const result = await setup({
        signal, vault, account: this.rtcAccount, ...(previous && { previous }),
        onRevokeFailure: () => { revokeFailed = true; },
        progress: step => {
          if (this.cloudflare !== attempt || signal.aborted || attempt.choose || attempt.state.step.kind === "saving") return;
          this.cloudflareStep(attempt, step.kind === "login" ? { kind: "login", url: step.url, code: step.code } : { kind: step.kind });
        },
        choose: accounts => new Promise((resolve, reject) => {
          signal.throwIfAborted();
          if (this.cloudflare !== attempt || attempt.choose || attempt.state.step.kind === "saving" || !accounts.length) {
            throw new Error("Cannot select a Cloudflare account");
          }
          attempt.choose = { resolve, reject };
          this.cloudflareStep(attempt, { kind: "account", accounts: accounts.map(({ id, name }) => ({ id, name })) });
        }),
      });
      signal.throwIfAborted();
      const config = rtcConfig.parse(result);
      if (previous && (config.origin !== previous.origin || config.hostToken !== previous.hostToken)) {
        throw new CloudflareSetupError(t(
          "The updated Worker could not keep its existing address and pairings.",
          "Worker の更新で既存のアドレスとペアリングを維持できませんでした。",
        ));
      }
      const next: Settings = { ...this.settings, mode: "webrtc", rtcOrigin: config.origin, rtcManaged: true };
      this.cloudflareStep(attempt, { kind: "saving" });
      await this.persistRtc(vault, config, next, saved);
      this.macEnrollmentError = undefined;
    } catch (error) {
      if (!signal.aborted) this.cloudflareError = error instanceof CloudflareSetupError ? error.message : t(
        "Cloudflare setup could not finish. Try again.", "Cloudflare の設定を完了できませんでした。もう一度お試しください。",
      );
    } finally {
      if (revokeFailed) {
        const warning = t(
          "Could not confirm that the setup tokens were revoked. If you approved the Cloudflare CLI, revoke its access in Cloudflare Profile → Access Management → Connected Applications.",
          "セットアップ用トークンの失効を確認できませんでした。Cloudflare CLI を承認した場合は、Cloudflare の Profile → Access Management → Connected Applications でその許可を取り消してください。",
        );
        this.cloudflareError = this.cloudflareError ? this.cloudflareError + " " + warning : warning;
      }
      attempt.choose?.reject(new Error("Cloudflare setup ended"));
      attempt.choose = undefined;
      this.cloudflare = undefined;
      this.publish();
    }
  }

  private async persistRtc(vault: CredentialVault, config: RtcConfig, next: Settings, previous: string | undefined) {
    try {
      await vault.set(this.rtcAccount, JSON.stringify(config));
    } catch {
      throw keychainError();
    }
    try {
      saveSettings(this.options.root, next);
    } catch {
      try {
        if (previous === undefined) await vault.remove(this.rtcAccount);
        else await vault.set(this.rtcAccount, previous);
      } catch {
        throw keychainError();
      }
      throw new CloudflareSetupError(t(
        "Could not save remote access settings. Check that the settings folder is writable and try again.",
        "リモートアクセス設定を保存できませんでした。設定フォルダに書き込めることを確認して再試行してください。",
      ));
    }
    this.settings = next;
    this.saveError = undefined;
  }

  private publish(): void {
    this.options.onChange?.();
  }

  private setPhase(phase: RemotePhase): void {
    this.phase = phase;
    this.publish();
  }

  private save(): void {
    try {
      saveSettings(this.options.root, this.settings);
      this.saveError = undefined;
    } catch (error) {
      this.saveError = detail(error);
    }
    this.publish();
  }

  private resetRetries(): void {
    this.portRetries = 0;
    this.restarts = 0;
  }

  private cancelPairing(): void {
    if (!this.pairing) return;
    this.clearPairing();
    if (this.server) this.send(this.server, { type: "pairing", code: null, expiresAt: null });
    this.publish();
  }

  private clearPairing(): void {
    clearTimeout(this.pairingTimer);
    this.pairingTimer = undefined;
    this.pairing = undefined;
  }

  private removeDevice(id: string): void {
    const device = this.settings.devices.find((entry) => entry.id === id);
    if (!device) return;
    this.settings.devices = this.settings.devices.filter((entry) => entry.id !== id);
    if (this.server) this.send(this.server, { type: "revoke", id });
    this.save();
  }

  private configure(server: Server, port: number, address?: string, hosts?: string[], rtc?: RtcConfig): void {
    this.send(server, {
      type: "configure", port, rtc, origins: address ? [address] : [], hosts: hosts ?? [],
      devices: address && !rtc ? undefined : this.settings.devices
        .filter(device => !!device.webrtc === !!rtc)
        .map(({ id, name, tokenHash, login, webrtc }) => ({ id, name, tokenHash, login, webrtc })),
      appName: this.options.appName ?? "HiveVibe Code", dev: this.options.dev ?? false, uploads: server.uploads,
    });
  }

  private send(server: Server, command: AppCommand): void {
    if (this.server === server && !server.child.stdin.destroyed) server.child.stdin.write(JSON.stringify(command) + "\n");
  }

  private startServer(): void {
    this.setPhase({ kind: "starting" });
    if (this.settings.mode === "tailscale" && this.settings.port === undefined) {
      this.settings.port = randomInt(20_000, 45_000);
      this.save();
    }
    let uploads: string | undefined;
    try {
      uploads = mkdtempSync(join(realpathSync(tmpdir()), "hvc-remote-uploads-"));
      const folder = uploads;
      const child = spawn(this.options.nodePath, [this.options.entry], {
        cwd: folder, env: { PATH: "/usr/bin:/bin", NODE_ENV: "production" }, stdio: "pipe",
      });
      const input = createInterface({ input: child.stdout, crlfDelay: Infinity });
      const closed = new Promise<void>((resolve) => {
        child.once("close", () => {
          void rm(folder, { recursive: true, force: true }).catch(() => {}).finally(resolve);
        });
      });
      const server: Server = { child, input, uploads, closed };
      this.server = server;
      const failure = (message: string) => {
        if (this.server !== server) return;
        this.closeServer();
        this.setPhase({ kind: "problem", problem: { kind: "serverFailed", detail: message } });
        void this.removeServe();
      };
      child.stderr.resume();
      child.stdin.on("error", () => {});
      child.on("error", (error) => failure(error.message));
      child.once("close", () => {
        if (this.server !== server) return;
        if (server.listeningSince !== undefined && this.clock() - server.listeningSince >= steadyRun && this.restarts < maxRestarts) {
          this.restarts++;
          this.closeServer();
          this.startServer();
        } else {
          failure("It stopped unexpectedly.");
        }
      });
      input.on("line", (line: string) => {
        if (this.server !== server || line.length > 512 * 1024) return;
        const event = serverEvent(line);
        if (event) this.receive(server, event);
      });
      input.on("error", () => failure("The server connection was interrupted."));
      if (this.settings.mode === "webrtc") void this.startRtc(server);
      else this.configure(server, this.settings.port!);
    } catch (error) {
      if (uploads) void rm(uploads, { recursive: true, force: true }).catch(() => {});
      this.closeServer();
      this.setPhase({ kind: "problem", problem: { kind: "serverFailed", detail: detail(error) } });
      void this.removeServe();
    }
  }

  private async startRtc(server: Server) {
    const failed = () => {
      if (this.server !== server) return;
      this.closeServer();
      this.setPhase({ kind: "problem", problem: { kind: "rtcSetup" } });
    };
    try {
      const { vault, peerFactory } = this.options;
      if (!vault || !peerFactory || !this.settings.rtcOrigin) return failed();
      const value = await vault.get(this.rtcAccount);
      if (this.server !== server) return;
      const config = (this.settings.rtcRole === "member" ? memberRtcConfig : rtcConfig).parse(JSON.parse(value ?? "null"));
      if (config.origin !== this.settings.rtcOrigin) return failed();
      server.phoneKey = createHash("sha256").update(config.hostToken).digest("hex");
      server.peer = peerFactory((id, packet) => this.send(server, { type: "rtcPeer", id, packet }), failed);
      server.listeningSince = this.clock();
      server.feed = new RemoteThreadFeed(this.options, command => this.send(server, command));
      this.configure(server, 0, config.origin, [new URL(config.origin).host], config);
      this.updateChanged();
    } catch {
      failed();
    }
  }

  private receive(server: Server, event: AppEvent): void {
    switch (event.type) {
      case "rtcPeer":
        server.peer?.send(event.id, event.packet);
        break;
      case "rtcState":
        if (!server.peer || !this.settings.rtcOrigin) break;
        if (event.state === "ready") this.setPhase({ kind: "ready", address: this.settings.rtcOrigin });
        else if (event.state === "revoked") {
          this.closeServer();
          this.setPhase({ kind: "problem", problem: { kind: "rtcRevoked" } });
        }
        else if (!this.openPages) this.setPhase({ kind: "problem", problem: event.state === "offline"
          ? { kind: "rtcOffline", httpStatus: event.httpStatus } : { kind: "rtcTurn" } });
        break;
      case "listening":
        if (this.settings.mode !== "tailscale") return;
        if (server.listeningSince !== undefined) return;
        server.listeningSince = this.clock();
        if (this.settings.port !== event.port) {
          this.settings.port = event.port;
          this.save();
        }
        server.feed = new RemoteThreadFeed(this.options, (command) => this.send(server, command));
        this.updateChanged();
        this.connect(server);
        break;
      case "failed":
        this.closeServer();
        if (event.code === "portInUse" && this.portRetries < 3) {
          this.portRetries++;
          this.settings.port = randomInt(20_000, 45_000);
          this.save();
          this.startServer();
        } else {
          this.setPhase({ kind: "problem", problem: { kind: "serverFailed", detail: event.message } });
          void this.removeServe();
        }
        break;
      case "paired": {
        if (this.phase.kind !== "ready" || !!event.device.webrtc !== !!server.peer) {
          this.send(server, { type: "revoke", id: event.device.id });
          break;
        }
        const now = timestamp(this.clock());
        this.settings.devices = this.settings.devices.filter((entry) => entry.id !== event.device.id);
        this.settings.devices.push({ ...event.device, pairedAt: now, lastSeenAt: now });
        this.save();
        break;
      }
      case "pairingEnded":
        if (event.reason === "attempts" && this.pairing) this.pairingNotice = "attempts";
        this.clearPairing();
        this.publish();
        break;
      case "unpaired":
        this.removeDevice(event.id);
        break;
      case "seen": {
        const known = this.settings.devices.find((entry) => entry.id === event.id);
        if (known) {
          known.lastSeenAt = timestamp(this.clock());
          this.save();
        }
        break;
      }
      case "clients":
        this.openPages = event.count;
        server.feed?.setListening(event.count > 0);
        this.publish();
        break;
      case "watch":
        server.feed?.watch(event.threadID);
        break;
      case "unwatch":
        server.feed?.unwatch(event.threadID);
        break;
      default:
        void this.answer(server, event);
    }
  }

  private available(server: Server, id: string): boolean {
    return this.server === server && this.phase.kind === "ready" && this.settings.devices.some((entry) => entry.id === id);
  }

  private async answer(server: Server, event: RequestEvent): Promise<void> {
    const { id, device, ...request } = event;
    const reply = (outcome: Omit<Result, "type" | "id">) => this.send(server, { type: "result", id, ...outcome });
    const available = () => this.available(server, device);
    if (!available()) {
      reply({ error: "unpaired" });
      return;
    }
    try {
      if (request.type === "push") {
        reply(await this.pushSettings(server, device, request));
        return;
      }
      if (request.type === "appUpdate") {
        const outcome = await this.options.updates?.run(request.request, available);
        reply(outcome?.ok ? {} : { error: outcome?.error ?? "updateUnavailable" });
        return;
      }
      if (request.type === "image" || request.type === "preview") {
        const source = () => server.feed?.messageSource(request.threadID, request.messageID);
        const saved = await stageMedia({
          root: this.options.root, folder: server.uploads, id, request, source, available, resize: this.options.resizeImage,
          readSentImage: this.options.readSentImage,
        });
        reply({ error: saved ? undefined : request.type });
        return;
      }
      let action: RemoteAction;
      if (request.type === "send" || request.type === "create") {
        const { attachments, ...message } = request;
        const files = await loadAttachments(this.options.root, server.uploads, attachments ?? [], this.options.resizeImage);
        if (!available()) {
          reply({ error: "unpaired" });
          return;
        }
        if (!message.text.trim() && !files.length && !message.quotes?.length) throw new Error("Type a message first.");
        action = { ...message, text: message.text.trim(), attachments: files, remoteDeviceID: device };
      } else if (request.type === "question") {
        action = { ...request, remoteDeviceID: device };
      } else action = request;
      const scoped = this.resolveScope(action);
      const outcome = scoped.type === "github" || scoped.type === "fork" || scoped.type === "send" ||
        (scoped.type === "create" && scoped.quotes?.some(ref => ref.messageID === null))
        ? await this.options.perform(scoped, available) : await this.options.perform(scoped);
      if (outcome.ok) {
        const { ok: _, ...result } = outcome;
        reply(result);
      } else reply({ error: outcome.error });
      this.changed();
    } catch (error) {
      reply({ error: detail(error) });
    }
  }

  private resolveScope(action: RemoteAction): RemoteAction {
    const { workspace } = this.options.snapshot();
    if ("threadID" in action) {
      const scoped = remoteThread(workspace, action.threadID);
      if (!scoped) throw new Error("This thread is no longer available.");
      if (scoped.thread.providerSubagent) throw new Error("Runs on its own");
      return { ...action, threadID: scoped.thread.id };
    }
    if ("projectID" in action && action.projectID !== null) {
      const project = workspace.projects.find((entry) =>
        entry.id.toUpperCase() === action.projectID?.toUpperCase() && !entry.detached && entry.kind !== "scratch");
      if (!project) throw new Error("This project is no longer available.");
      return { ...action, projectID: project.id };
    }
    return action;
  }

  private cli(): RemoteTailscale | undefined {
    return this.options.findTailscale ? this.options.findTailscale() : RemoteTailscale.find(this.options.env ?? process.env);
  }

  private connect(server: Server): void {
    const port = this.settings.port;
    if (!port || this.connecting === server) return;
    this.connecting = server;
    this.setPhase({ kind: "starting" });
    this.queueTailnet(async () => {
      try {
        if (this.server !== server) return;
        const tailscale = this.cli();
        if (!tailscale) {
          this.setPhase({ kind: "problem", problem: { kind: "tailscaleMissing" } });
          return;
        }
        this.tailscale = tailscale;
        const outcome = await tailscale.serve(port, this.settings.served);
        if ("problem" in outcome) {
          if (this.server === server) this.setPhase({ kind: "problem", problem: outcome.problem });
          return;
        }
        this.settings.served = outcome.served;
        this.save();
        if (this.server === server) {
          this.configure(server, port, outcome.address, outcome.hosts);
          this.setPhase({ kind: "ready", address: outcome.address });
        }
      } finally {
        if (this.connecting === server) this.connecting = undefined;
      }
    });
  }

  private removeServe(closed?: Promise<void>): Promise<void> {
    return this.queueTailnet(async () => {
      await closed;
      const served = this.settings.served;
      if (!served) return;
      const tailscale = this.tailscale ?? this.cli();
      if (!tailscale) return;
      await tailscale.remove(served);
      this.settings.served = undefined;
      this.save();
    });
  }

  private queueTailnet(work: () => Promise<void>): Promise<void> {
    // An in-flight setup can still create a mount after disable. Keep setup, cleanup, and the next setup ordered.
    this.tailnet = this.tailnet.then(work).catch((error) => {
      if (this.settings.enabled && this.server && !this.terminated) {
        this.setPhase({ kind: "problem", problem: { kind: "tailscaleFailed", detail: detail(error) } });
      }
    });
    return this.tailnet;
  }

  private closeServer(): Promise<void> | undefined {
    const server = this.server;
    this.server = undefined;
    this.clearPairing();
    this.pairingNotice = undefined;
    this.openPages = 0;
    if (!server) return undefined;
    server.peer?.close();
    server.feed?.stop();
    server.input.close();
    const { child } = server;
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      const kill = setTimeout(() => child.kill("SIGKILL"), 1000);
      kill.unref();
      child.once("close", () => clearTimeout(kill));
    }
    child.stdin.end();
    return server.closed;
  }
}
