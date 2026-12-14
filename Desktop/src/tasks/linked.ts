import { createHash } from "node:crypto";
import { z } from "zod";
import { keyringVault, type CredentialVault } from "../providers/credentials";
import { linkedVaultService } from "../keychain/protocol";
import { WorkspaceDirectory } from "../workspace/io";
import {
  capabilitySchema, interactionMode, modelOption, remoteAddressSchema, remoteStartSchema, runtimeMode, terminal,
  type Capabilities, type DelegatedStatus, type RemoteAddress, type RemoteSnapshot, type RemoteStart,
} from "./contract";
import { delegationPrompt, selections, type LinkedDelegation } from "./delegation";
import { LinkedError, LinkedHTTP, readCredential, unreadable, type LinkedConnection } from "./linked-http";

const nonempty = z.string().min(1);
const requestID = z.uuid();
const projectSchema = z.object({
  projectId: nonempty, workspaceRoot: nonempty, repository: nonempty.optional(),
  allowSharedCheckout: z.boolean(), worktree: z.object({ baseRef: nonempty, startFromOrigin: z.boolean() }).optional(),
});
const environmentSchema = z.object({
  environmentId: nonempty, label: nonempty, origin: nonempty, maximumRuntimeMode: runtimeMode,
  projects: z.array(projectSchema),
});
type Environment = z.infer<typeof environmentSchema>;
const receiptSchema = z.object({
  address: remoteAddressSchema, origin: nonempty, grant: nonempty, project: projectSchema, requestDigest: nonempty,
  threadId: nonempty,
  selection: z.object({ instanceId: nonempty, model: nonempty, options: z.array(z.object({ id: nonempty, value: modelOption })).optional() }),
  mode: runtimeMode, interaction: interactionMode, dispatched: z.boolean(), runId: nonempty.optional(),
  cancellation: z.object({ reason: z.string().optional() }).optional(),
});
type Receipt = z.infer<typeof receiptSchema>;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const rank = (mode: z.infer<typeof runtimeMode>) => runtimeMode.options.indexOf(mode);
function canonicalJSON(value: unknown): string {
  if (!value || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return "[" + value.map(canonicalJSON).join(",") + "]";
  const record = value as Record<string, unknown>;
  const entries = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return "{" + entries.map((key) => JSON.stringify(key) + ":" + canonicalJSON(record[key])).join(",") + "}";
}

const threadPresence = z.object({ thread: z.object({ threadId: nonempty }) });
const runStatus = z.enum(["preparing", "queued", "starting", "running", "waiting", "completed", "failed", "cancelled", "interrupted", "rolled_back"]);
const run = z.object({
  runId: nonempty, ordinal: z.number().int(), status: runStatus, providerInstanceId: nonempty, model: nonempty,
  executedModel: nonempty.nullish(),
});
type Run = z.infer<typeof run>;
const timelineItem = z.object({
  itemId: nonempty, runId: nonempty.nullish(), type: nonempty, text: z.string().nullish(), textTruncated: z.boolean(), nextTextOffset: z.number().int().nullish(),
});
const threadRead = z.object({
  thread: threadPresence.shape.thread.extend({ projectId: nonempty, pendingRequestCount: z.number().int() }),
  recentRuns: z.array(run), items: z.array(timelineItem), nextPosition: z.number().int().nullish(), hasMore: z.boolean(),
});
const waitReply = z.object({
  threadId: nonempty, runId: nonempty.nullish(), timedOut: z.boolean(), status: runStatus, resultRun: run.pick({ runId: true, status: true }).nullish(),
});
const peerCapabilities = z.object({
  runtimeMode, interactionMode, providers: z.array(z.object({
    providerInstanceId: nonempty, driverKind: nonempty, displayName: z.string().nullish(), canRunChildTask: z.boolean(),
    omittedModels: z.number().int().nonnegative().nullish(), runtimeModes: z.array(runtimeMode).nullish(),
    models: z.array(z.object({
      id: nonempty, label: z.string().nullish(),
      options: z.array(z.object({ id: nonempty, values: z.array(modelOption), default: modelOption.nullish() })).nullish(),
    })),
  })),
});

type ReadQuery = {
  view?: "messages" | "activity";
  afterPosition?: number;
  limit?: number;
  itemId?: string;
  textOffset?: number;
  maxCharsPerItem?: number;
};

function taskStatus(status: Run["status"]): DelegatedStatus {
  if (status === "rolled_back") return "failed";
  if (status === "preparing") return "starting";
  return status;
}

const failures = {
  config: () => new LinkedError("configuration", "Check the format of linked-environments.json in the HiveVibe Code data folder.", true),
  missingEnvironment: () => new LinkedError("environment_missing", "This linked environment is missing from linked-environments.json.", true),
  project: () => new LinkedError("project_not_granted", "Choose one project granted in linked-environments.json.", true),
  checkout: () => new LinkedError("checkout_not_granted", "This checkout is outside the grant for the linked project.", true),
  mode: () => new LinkedError("mode_not_granted", "The requested runtime mode exceeds the linked environment grant.", true),
  missing: () => new LinkedError("missing_receipt", "This remote task has no local launch record.", true),
  changedTask: () => new LinkedError("changed_task", "This remote task ID already belongs to a different launch request.", true),
  changedGrant: () => new LinkedError("changed_grant", "The original environment or pairing grant for this remote task has changed.", true),
};

function decodeFile<T>(data: Buffer, schema: z.ZodType<T>, failure: () => LinkedError): T {
  try { return schema.parse(JSON.parse(data.toString("utf8"))); } catch { throw failure(); }
}

function loadEnvironments(directory: WorkspaceDirectory): Environment[] {
  const file = directory.readPrefix("linked-environments.json", 2 * 1024 * 1024);
  if (!file) return [];
  if (file.bytes.length !== file.size || !file.unchanged) throw failures.config();
  const environments = decodeFile(file.bytes, z.array(environmentSchema), failures.config);
  if (new Set(environments.map(({ environmentId }) => environmentId)).size !== environments.length) throw failures.config();
  return environments.map((environment) => {
    const origin = URL.parse(environment.origin);
    if (origin?.protocol !== "https:" || !/^https:\/\/[^/?#\\]+\/?$/i.test(environment.origin) ||
        origin.username || origin.password || origin.pathname !== "/" || origin.hash || origin.search ||
        origin.host.length === 0 || environment.projects.some((project) => !project.allowSharedCheckout && !project.worktree) ||
        new Set(environment.projects.map(({ projectId }) => projectId)).size !== environment.projects.length) throw failures.config();
    return { ...environment, origin: environment.origin.replace(/\/$/, "") };
  });
}

function targetProject(environment: Environment, request: RemoteStart): Receipt["project"] {
  const projects = environment.projects.filter((project) => request.projectId
    ? request.projectId === project.projectId : request.repository != null && request.repository === project.repository);
  const project = projects[0];
  if (projects.length !== 1 || !project) throw failures.project();
  if (request.isolation === "shared" ? !project.allowSharedCheckout : !project.worktree) throw failures.checkout();
  if (!request.inheritsRuntimeMode && rank(request.runtimeMode) > rank(environment.maximumRuntimeMode)) throw failures.mode();
  return project;
}

function threadURL(environment: Environment, threadID: string): string {
  const component = (value: string) => {
    if (value === "." || value === "..") throw unreadable();
    return encodeURIComponent(value);
  };
  return new URL(`/threads/${component(environment.environmentId)}/${component(threadID)}`, environment.origin).href;
}

function snapshotBeforeLaunch(receipt: Receipt): RemoteSnapshot {
  return {
    taskId: receipt.address.taskId, status: receipt.cancellation && !receipt.dispatched ? "cancelled" : "starting",
    providerInstanceId: receipt.selection.instanceId, model: receipt.selection.model,
  };
}

type LinkedOptions = {
  http?: LinkedHTTP;
  vault?: CredentialVault;
};

export class LinkedDelegationClient implements LinkedDelegation {
  private readonly http: LinkedHTTP;
  private readonly vault: CredentialVault;
  private readonly starts = new Map<string, { digest: string; pending: Promise<RemoteSnapshot> }>();

  constructor(private readonly root: string, options: LinkedOptions = {}) {
    this.http = options.http ?? new LinkedHTTP();
    this.vault = options.vault ?? keyringVault(linkedVaultService);
  }

  private inDirectory<T>(action: (directory: WorkspaceDirectory) => T): T {
    const directory = WorkspaceDirectory.open(this.root);
    try { return action(directory); } finally { directory.close(); }
  }

  environments(): { environmentId: string; label: string }[] {
    return this.inDirectory(loadEnvironments).map(({ environmentId, label }) => ({ environmentId, label }));
  }

  private environment(id: string) {
    const environment = this.inDirectory(loadEnvironments).find(({ environmentId }) => environmentId === id);
    if (!environment) throw failures.missingEnvironment();
    return environment;
  }

  private account(environment: Environment) {
    return this.inDirectory((directory) => hash(`${directory.path}\n${environment.environmentId}\n${environment.origin}`));
  }

  async pair(id: string, code: string): Promise<void> {
    const environment = this.environment(id);
    const token = await this.http.pair(environment, code);
    await this.vault.set(this.account(environment), token);
  }

  private async target(id: string) {
    const environment = this.environment(id);
    const credential = readCredential(await this.vault.get(this.account(environment)));
    return { environment, credential };
  }

  private async withConnection<T>(
    target: Awaited<ReturnType<LinkedDelegationClient["target"]>>,
    mode: Receipt["mode"], interaction: Receipt["interaction"], signal: AbortSignal | undefined,
    run: (connection: LinkedConnection) => Promise<T>,
  ) {
    const connection = await this.http.connect(target.environment, target.credential, mode, interaction, signal);
    try { return await run(connection); } finally { await connection.close(); }
  }

  private updateReceipt(address: RemoteAddress, change: (old?: Receipt) => Receipt) {
    const id = requestID.parse(address.taskId).toLowerCase();
    return this.inDirectory((workspace) => workspace.within(["remote-delegation"], (directory) => {
      const name = `${id}.json`;
      const file = directory.readPrefix(name, 1024 * 1024);
      if (file && (!file.unchanged || file.size !== file.bytes.length)) throw failures.changedTask();
      const existing = file && decodeFile(file.bytes, receiptSchema, failures.changedTask);
      if (existing && (existing.address.environmentId !== address.environmentId || existing.address.taskId.toLowerCase() !== id)) throw failures.changedTask();
      const result = change(existing);
      const serialized = canonicalJSON(result);
      if (serialized !== file?.bytes.toString("utf8")) directory.write(name, serialized);
      return result;
    }, true)!);
  }

  private binding(receipt: Receipt, target: Awaited<ReturnType<LinkedDelegationClient["target"]>>) {
    const { environment, credential } = target;
    if (receipt.origin !== environment.origin || receipt.grant !== credential.sessionId) throw failures.changedGrant();
    if (!environment.projects.some((project) => project.projectId === receipt.project.projectId && project.workspaceRoot === receipt.project.workspaceRoot)) {
      throw failures.project();
    }
    if (rank(receipt.mode) > rank(environment.maximumRuntimeMode)) throw failures.mode();
  }

  async capabilities(environmentID: string, search?: string, signal?: AbortSignal): Promise<Capabilities> {
    const target = await this.target(environmentID);
    const { environment } = target;
    return this.withConnection(target, environment.maximumRuntimeMode, "default", signal, async (connection) => {
      const reply = await connection.call("orchestrator_capabilities", { search }, peerCapabilities);
      const maximum = Math.min(rank(environment.maximumRuntimeMode), rank(reply.runtimeMode));
      const providers = reply.providers.filter(({ canRunChildTask }) => canRunChildTask).map((provider) => ({
        providerInstanceId: provider.providerInstanceId, driverKind: provider.driverKind,
        label: provider.displayName ?? provider.providerInstanceId, omittedModels: provider.omittedModels ?? undefined,
        models: provider.models.map((model) => ({
          id: model.id, label: model.label ?? model.id,
          options: model.options?.map((option) => {
            const choices = option.values.filter((value): value is string => typeof value === "string");
            return {
              id: option.id, label: option.id, type: choices.length ? "select" : "boolean",
              currentValue: option.default ?? undefined,
              options: choices.length ? choices.map((id) => ({ id, label: id })) : undefined,
            };
          }) ?? [],
        })),
        runtimeModes: (provider.runtimeModes ?? runtimeMode.options).filter((mode) => rank(mode) <= maximum &&
          !(mode === "auto" && [provider.driverKind, provider.providerInstanceId].includes("opencode"))),
        interactionModes: reply.interactionMode === "plan" ? ["plan"] : ["default", "plan"],
      }));
      const isolationModes: Capabilities["isolationModes"] = [];
      if (environment.projects.some(({ allowSharedCheckout }) => allowSharedCheckout)) isolationModes.push("shared");
      if (environment.projects.some(({ worktree }) => worktree)) isolationModes.push("worktree");
      return capabilitySchema.parse({ providers, isolationModes });
    });
  }

  async threadLink(environmentID: string, threadID: string, signal?: AbortSignal): Promise<string | undefined> {
    const target = await this.target(environmentID);
    const { environment } = target;
    return this.withConnection(target, environment.maximumRuntimeMode, "default", signal, async (connection) => {
      try {
        const read = await connection.call("t3_thread_read", query(threadID), threadPresence);
        if (read.thread.threadId !== threadID) throw unreadable();
        return threadURL(environment, threadID);
      } catch (error) {
        if (error instanceof LinkedError && error.code === "thread_not_found") return;
        throw error;
      }
    });
  }

  async start(raw: RemoteStart, signal?: AbortSignal): Promise<RemoteSnapshot> {
    const request = remoteStartSchema.strip().parse(raw);
    request.address.taskId = requestID.parse(request.address.taskId).toUpperCase();
    if (!request.task.trim() || request.task.includes("\0") || Buffer.byteLength(request.task) > 100_000 || !request.title.trim()) {
      throw new LinkedError("invalid_task", "Provide a nonempty task, title, provider instance, and model.", true);
    }
    const id = requestID.parse(request.address.taskId).toLowerCase();
    const digest = hash(canonicalJSON(request));
    const active = this.starts.get(id);
    if (active) {
      if (active.digest !== digest) throw failures.changedTask();
      return active.pending;
    }
    const pending = this.launch(request, digest, signal);
    this.starts.set(id, { digest, pending });
    try { return await pending; } finally { this.starts.delete(id); }
  }

  private async launch(request: RemoteStart, digest: string, signal?: AbortSignal): Promise<RemoteSnapshot> {
    const address = request.address;
    const target = await this.target(address.environmentId);
    const { environment, credential } = target;
    const project = targetProject(environment, request);
    const launchKey = `hvc:delegate:${address.taskId.toLowerCase()}`;
    const commandHash = hash(JSON.stringify([`client:${credential.sessionId}`, launchKey]));
    const mode = rank(request.runtimeMode) <= rank(environment.maximumRuntimeMode) ? request.runtimeMode : environment.maximumRuntimeMode;
    signal?.throwIfAborted();
    const receipt = this.updateReceipt(address, (existing) => {
      if (existing) {
        this.binding(existing, target);
        if (existing.requestDigest !== digest || canonicalJSON(existing.project) !== canonicalJSON(project)) throw failures.changedTask();
        return existing;
      }
      return {
        address, origin: environment.origin, grant: credential.sessionId, project, requestDigest: digest,
        threadId: `mcp:launch:${commandHash}`,
        selection: { instanceId: request.providerInstanceId, model: request.model, options: selections(request.options) },
        mode, interaction: request.interactionMode, dispatched: false,
      };
    });
    if (receipt.runId || receipt.cancellation) return this.status(address, signal);
    return this.withConnection(target, receipt.mode, receipt.interaction, signal, async (connection) => {
      const expected = await connection.call("t3_project_read", { projectId: project.projectId },
        z.object({ id: nonempty, workspaceRoot: nonempty }));
      if (expected.id !== project.projectId || expected.workspaceRoot !== project.workspaceRoot) throw failures.checkout();
      signal?.throwIfAborted();
      const current = this.updateReceipt(address, (existing) => {
        if (!existing) throw failures.missing();
        return existing.cancellation ? existing : { ...existing, dispatched: true };
      });
      if (current.cancellation || current.runId) return this.inspect(current, environment, connection);
      const workspaceStrategy = request.isolation === "worktree" ? { type: "worktree", ...project.worktree } : { type: "root" };
      const launch = await connection.call("t3_thread_launch", {
        projectId: project.projectId, title: request.title, modelSelection: receipt.selection,
        runtimeMode: request.inheritsRuntimeMode ? undefined : receipt.mode,
        interactionMode: receipt.interaction, workspaceStrategy, message: delegationPrompt(request.task, request.role),
        clientRequestId: launchKey,
      }, z.object({ threadId: nonempty, projectId: nonempty, runId: nonempty }));
      if (launch.threadId !== receipt.threadId || launch.projectId !== project.projectId) throw unreadable();
      return this.inspect(this.recordRun(address, launch.runId), environment, connection);
    });
  }

  async status(address: RemoteAddress, signal?: AbortSignal): Promise<RemoteSnapshot> {
    return this.follow(address, undefined, signal);
  }

  async cancel(address: RemoteAddress, reason?: string, signal?: AbortSignal): Promise<RemoteSnapshot> {
    const bounded = reason?.slice(0, 2000);
    try {
      return await this.follow(address, { reason: bounded }, signal);
    } catch (error) {
      if (error instanceof LinkedError && error.code === "missing_receipt") return { taskId: address.taskId, status: "cancelled", summary: bounded };
      throw error;
    }
  }

  private async follow(address: RemoteAddress, cancellation?: Receipt["cancellation"], signal?: AbortSignal) {
    const target = await this.target(address.environmentId);
    signal?.throwIfAborted();
    const receipt = this.updateReceipt(address, (existing) => {
      if (!existing) throw failures.missing();
      this.binding(existing, target);
      return { ...existing, cancellation: existing.cancellation ?? cancellation };
    });
    if (!receipt.dispatched) return snapshotBeforeLaunch(receipt);
    return this.withConnection(target, receipt.mode, receipt.interaction, signal,
      (connection) => this.inspect(receipt, target.environment, connection));
  }

  private recordRun(address: RemoteAddress, runId: string) {
    return this.updateReceipt(address, (receipt) => {
      if (!receipt) throw failures.missing();
      if (receipt.runId && receipt.runId !== runId) throw unreadable();
      return { ...receipt, runId };
    });
  }

  private async inspect(receipt: Receipt, environment: Environment, connection: LinkedConnection): Promise<RemoteSnapshot> {
    if (!receipt.dispatched) return snapshotBeforeLaunch(receipt);
    const initial = await this.read(receipt, connection).catch((error: unknown) => {
      if (error instanceof LinkedError && error.code === "thread_not_found" && !receipt.runId) return;
      throw error;
    });
    if (!initial) return snapshotBeforeLaunch(receipt);
    const launchRunId = receipt.runId ?? initial.recentRuns.find(({ ordinal }) => ordinal === 1)?.runId;
    if (!launchRunId && !initial.recentRuns.length) return snapshotBeforeLaunch(receipt);
    if (!launchRunId) throw unreadable();
    const current = this.recordRun(receipt.address, launchRunId);
    let run = await this.followedRun(current, launchRunId, initial.recentRuns, connection);
    if (current.cancellation && !terminal(taskStatus(run.status))) {
      const interrupted = await connection.call("t3_thread_interrupt", {
        threadId: current.threadId, stop: true, reason: current.cancellation.reason,
        clientRequestId: `hvc:cancel:${current.address.taskId.toLowerCase()}`,
      }, z.object({ threadId: nonempty }));
      if (interrupted.threadId !== current.threadId) throw unreadable();
      const refreshed = await this.read(current, connection);
      run = await this.followedRun(current, launchRunId, refreshed.recentRuns, connection);
    }
    const status = taskStatus(run.status);
    const snapshot: RemoteSnapshot = {
      taskId: current.address.taskId, status, runId: run.runId, providerInstanceId: run.providerInstanceId,
      model: run.model, executedModel: run.executedModel ?? undefined,
      child: {
        environmentId: environment.environmentId, threadId: current.threadId, label: environment.label,
        link: threadURL(environment, current.threadId),
      },
    };
    if (terminal(status)) {
      snapshot.summary = await this.result(current, run, connection);
    } else if (!current.cancellation && initial.thread.pendingRequestCount > 0) {
      const reply = await connection.call("t3_pending_request", { action: "list", threadId: current.threadId },
        z.object({ requestIds: z.array(nonempty) }));
      snapshot.hasPendingQuestion = reply.requestIds.length > 0;
    }
    return snapshot;
  }

  private async followedRun(receipt: Receipt, launchId: string, recent: Run[], connection: LinkedConnection): Promise<Run> {
    const launch = recent.find(({ runId }) => runId === launchId);
    if (launch && !terminal(taskStatus(launch.status))) return launch;
    const waited = await connection.call("t3_thread_wait", {
      threadId: receipt.threadId, runId: launchId, timeoutMs: 1, untilDelegatedWorkSettled: true,
    }, waitReply);
    if (waited.threadId !== receipt.threadId || !waited.runId) throw unreadable();
    const result = waited.timedOut ? undefined : waited.resultRun;
    const runId = result?.runId ?? waited.runId;
    const seen = recent.find((item) => item.runId === runId);
    return {
      runId, ordinal: seen?.ordinal ?? 1,
      status: waited.timedOut && terminal(taskStatus(waited.status)) ? "waiting" : result?.status ?? waited.status,
      providerInstanceId: seen?.providerInstanceId ?? receipt.selection.instanceId,
      model: seen?.model ?? receipt.selection.model, executedModel: seen?.executedModel,
    };
  }

  private async read(receipt: Receipt, connection: LinkedConnection, patch?: ReadQuery) {
    const read = await connection.call("t3_thread_read", query(receipt.threadId, patch), threadRead);
    if (read.thread.threadId !== receipt.threadId || read.thread.projectId !== receipt.project.projectId) throw unreadable();
    return read;
  }

  private async result(receipt: Receipt, run: Run, connection: LinkedConnection): Promise<string | undefined> {
    const failed = taskStatus(run.status) === "failed";
    let afterPosition = -1;
    let reply: string | undefined;
    let failure: string | undefined;
    for (;;) {
      const page = await this.read(receipt, connection, { view: failed ? "activity" : "messages", limit: 100, afterPosition });
      for (const item of page.items) {
        if (item.runId !== run.runId) continue;
        if (item.type === "assistant_message") reply = item.itemId;
        if (failed && item.type === "error") failure = item.itemId;
      }
      if (!page.hasMore) break;
      if (page.nextPosition == null || page.nextPosition <= afterPosition) throw unreadable();
      afterPosition = page.nextPosition;
    }
    const itemId = failure ?? reply;
    if (!itemId) return;
    let text = "";
    let textOffset = 0;
    while (text.length < 100_000) {
      const page = await this.read(receipt, connection, { itemId, textOffset, maxCharsPerItem: 20_000 });
      const part = page.items[0];
      if (!part || part.itemId !== itemId || part.runId !== run.runId) throw unreadable();
      text += part.text ?? "";
      if (!part.textTruncated) break;
      if (part.nextTextOffset == null || part.nextTextOffset <= textOffset) throw unreadable();
      textOffset = part.nextTextOffset;
    }
    return text.slice(0, 100_000);
  }
}

function query(threadId: string, patch?: ReadQuery) {
  return { threadId, view: "messages", afterPosition: -1, limit: 1, runLimit: 50, maxCharsPerItem: 1, ...patch };
}

export async function pairEnvironmentFromStdin(root: string, environmentID: string, stdin = process.stdin, vault?: CredentialVault): Promise<void> {
  const invalid = () => new LinkedError("invalid_pairing_code", "Pass an environment ID and pipe the pairing code on standard input.", true);
  if (stdin.isTTY || !environmentID) throw invalid();
  let line = "";
  stdin.setEncoding("utf8");
  for await (const chunk of stdin) {
    line += chunk;
    if (line.length > 4096) throw invalid();
    const end = line.indexOf("\n");
    if (end >= 0) { line = line.slice(0, end); break; }
  }
  if (!line.trim()) throw invalid();
  await new LinkedDelegationClient(root, { vault }).pair(environmentID, line.trim());
}
