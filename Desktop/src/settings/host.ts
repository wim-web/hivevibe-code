import { projectIconPNG } from "../files/media";
import { searchTemplateIssue } from "../browser/address";
import type { BrowserSearchSettings } from "../browser/contract";
import type { ModelSettings, Workspace } from "../domain";
import { normalizeLocalEndpoint, offeredPermissions } from "../providers/model";
import { WorkspaceDirectory } from "../workspace/io";
import {
  defaultCommitWriting, defaultDeviceSettings, defaultPullRequestGuide, defaultSnoozeOptions, defaultThreadTitles,
  defaultWatchReactions, settingsRequest, type DeviceSettings, type SettingsRequest, type SettingsResponse,
} from "./contract";
import { changedWorkspaceDefaults, restoredDeviceDefaults, resetWorkspaceDefaults } from "./defaults";
import { decodeDeviceSettings } from "./deviceSettings";
import { applyProjectOverrides, storedEnvironment } from "./projectOverrides";

const settingsFile = "device-settings.json";

interface SettingsHostOptions {
  root: string;
  workspace: () => Workspace;
  edit: (change: (workspace: Workspace) => void) => void;
  isThreadBusy?: (id: string) => boolean;
  onChange?: (device: DeviceSettings) => void;
  resetRemote?: () => Promise<void> | void;
}

function disk<T>(root: string, action: (directory: WorkspaceDirectory) => T) {
  const directory = WorkspaceDirectory.open(root, true);
  try { return action(directory); }
  finally { directory.close(); }
}

function initialDeviceSettings(root: string) {
  return disk(root, directory => {
    const file = directory.read(settingsFile);
    if (file) {
      try { return decodeDeviceSettings(JSON.parse(file.toString("utf8"))); }
      catch { return structuredClone(defaultDeviceSettings); }
    }
    return structuredClone(defaultDeviceSettings);
  });
}

const nullable = <T>(value: T | null) => value === null ? undefined : value;

type StoredModel = NonNullable<Extract<SettingsRequest, { action: "workspace" }>["patch"]["model"]>;
function saveModel(model: StoredModel): ModelSettings {
  const normalized = { ...model, model: model.model.trim() };
  if (normalized.provider === "local") {
    normalized.endpoint = normalizeLocalEndpoint(normalized.endpoint);
    delete normalized.thinkingLevel;
  }
  return normalized;
}

type WorkspacePatch = Extract<SettingsRequest, { action: "workspace" }>["patch"];
function patchWorkspace(workspace: Workspace, patch: WorkspacePatch) {
  if (patch.model) {
    const model = saveModel(patch.model);
    if (JSON.stringify(model) !== JSON.stringify(workspace.model)) delete workspace.lastPickedModel;
    workspace.model = model;
  }
  if (patch.newThreadModelPriority !== undefined) workspace.newThreadModelPriority =
    patch.newThreadModelPriority === "project" ? "project" : undefined;
  if (patch.defaultThreadEnvMode !== undefined) {
    const { mode, cow } = storedEnvironment(patch.defaultThreadEnvMode);
    workspace.defaultThreadEnvMode = mode;
    workspace.defaultThreadEnvCow = cow;
  }
  if (patch.responseStreamingMode !== undefined) workspace.responseStreamingMode = nullable(patch.responseStreamingMode);
  if (patch.addProjectBaseDirectory !== undefined) workspace.addProjectBaseDirectory = patch.addProjectBaseDirectory.trim() || undefined;
  if (patch.worktreesDirectory !== undefined) workspace.worktreesDirectory = patch.worktreesDirectory.trim() || undefined;
  if (patch.confirmThreadArchive !== undefined) workspace.confirmThreadArchive = patch.confirmThreadArchive || undefined;
  if (patch.newWorktreesStartFromRemote !== undefined) workspace.newWorktreesStartFromRemote =
    patch.newWorktreesStartFromRemote ? undefined : false;
  if (patch.snoozeOptions !== undefined) workspace.snoozeOptions =
    JSON.stringify(patch.snoozeOptions) === JSON.stringify(defaultSnoozeOptions) ? undefined : nullable(patch.snoozeOptions);
  if (patch.threadTitles) {
    const { model, ...values } = patch.threadTitles;
    workspace.threadTitles = { ...defaultThreadTitles, ...workspace.threadTitles, ...values };
    if (model !== undefined) workspace.threadTitles.model = model ? saveModel(model) : undefined;
  }
  if (patch.commitWriting) {
    const { writerModel, ...values } = patch.commitWriting;
    workspace.commitWriting = { ...defaultCommitWriting, ...workspace.commitWriting, ...values };
    if (writerModel !== undefined) workspace.commitWriting.writerModel = writerModel ? saveModel(writerModel) : undefined;
  }
  if (patch.pullRequestGuide) {
    const { model, ...values } = patch.pullRequestGuide;
    workspace.pullRequestGuide = { ...defaultPullRequestGuide, ...workspace.pullRequestGuide, ...values };
    if (model !== undefined) workspace.pullRequestGuide.model = model ? saveModel(model) : undefined;
  }
  if (patch.threadPullRequestPreferences) {
    const { inactivityDays, watchReactions, ...values } = patch.threadPullRequestPreferences;
    const prefs = workspace.threadPullRequestPreferences = { ...workspace.threadPullRequestPreferences, ...values };
    if (inactivityDays !== undefined) prefs.inactivityDays = nullable(inactivityDays);
    if (watchReactions === null) delete prefs.watchReactions;
    if (watchReactions) {
      const normalized = { ...prefs.watchReactions as object, ...watchReactions };
      const saved = Object.fromEntries(Object.entries(normalized).filter(([event, reaction]) =>
        defaultWatchReactions[event as keyof typeof defaultWatchReactions] !== reaction));
      prefs.watchReactions = Object.keys(saved).length ? saved : undefined;
    }
  }
}

export function createSettingsHost(options: SettingsHostOptions) {
  let device = initialDeviceSettings(options.root);
  let lastBatch: ReturnType<typeof applyProjectOverrides> | undefined;
  const persist = (updated: DeviceSettings) => {
    if (JSON.stringify(updated) === JSON.stringify(device)) return;
    disk(options.root, directory => directory.write(settingsFile, JSON.stringify(updated)));
    device = updated;
    options.onChange?.(device);
  };

  function validateBrowserSearch(settings: BrowserSearchSettings) {
    const customURL = settings.customURL.trim();
    const issue = searchTemplateIssue(customURL);
    if (settings.engine === "Custom" && issue === "credentials") {
      throw new Error("Remove the username and password from the search URL.");
    }
    return {
      engine: settings.engine,
      customURL: settings.engine === "Custom" || !customURL || !issue ? customURL : device.browserSearch.customURL,
    };
  }

  async function invoke(raw: SettingsRequest): Promise<SettingsResponse> {
    const request = settingsRequest.parse(raw);
    switch (request.action) {
      case "device": {
        const { typography, browserSearch, ...patch } = request.patch;
        persist({
          ...device, ...patch, typography: { ...device.typography, ...typography },
          browserSearch: browserSearch ? validateBrowserSearch(browserSearch) : device.browserSearch,
        });
        break;
      }
      case "workspace":
        options.edit(workspace => patchWorkspace(workspace, request.patch));
        break;
      case "setProjectOverrides":
      case "clearProjectOverrides": {
        const override = request.action === "setProjectOverrides" ? request.override : { setting: request.setting, value: null };
        if (override.setting === "modelOverride" && override.value) override.value = saveModel(override.value);
        let change!: ReturnType<typeof applyProjectOverrides>;
        options.edit(workspace => {
          change = applyProjectOverrides(workspace, override, request.projectIDs, options.isThreadBusy);
        });
        lastBatch = change;
        return { type: "saved", device, undoID: change.id };
      }
      case "undoProjectOverrides": {
        const change = lastBatch;
        if (change?.id !== request.undoID) throw new Error("This change can no longer be undone.");
        options.edit(change.undo);
        lastBatch = undefined;
        break;
      }
      case "projectIcon": {
        const png = await projectIconPNG(request.extension, request.bytes);
        return invoke({ action: "project", projectID: request.projectID, patch: { icon: { image: { png } } } });
      }
      case "project":
      case "projectPermission":
        options.edit(workspace => {
          const project = workspace.projects.find(p => p.id === request.projectID && !p.detached && p.kind !== "scratch");
          if (!project) throw new Error("This project is no longer available.");
          if (request.action === "projectPermission") {
            const { provider, permission } = request;
            if (permission && !offeredPermissions(provider).includes(permission)) throw new Error("This permission is unavailable for the provider.");
            const permissions = project.toolPermissions ?? {};
            if (permission) permissions[provider] = permission;
            else delete permissions[provider];
            project.toolPermissions = Object.keys(permissions).length ? permissions : undefined;
            return;
          }
          const { title, modelOverride, icon, threadEnvMode, newWorktreesStartFromRemote, responseStreamingMode } = request.patch;
          if (title !== undefined) project.title = title;
          if (modelOverride !== undefined) project.modelOverride = modelOverride ? saveModel(modelOverride) : undefined;
          if (icon !== undefined) project.icon = nullable(icon);
          if (newWorktreesStartFromRemote !== undefined) project.newWorktreesStartFromRemote = nullable(newWorktreesStartFromRemote);
          if (threadEnvMode !== undefined) {
            const { mode, cow } = storedEnvironment(threadEnvMode);
            project.threadEnvMode = mode;
            project.threadEnvCow = cow;
          }
          if (responseStreamingMode !== undefined) project.responseStreamingMode = nullable(responseStreamingMode);
        });
        break;
      case "toolApproval":
        options.edit(workspace => {
          const exempt = new Set(workspace.toolsWithoutApproval);
          if (request.asks) exempt.delete(request.name);
          else exempt.add(request.name);
          workspace.toolsWithoutApproval = exempt.size ? [...exempt].sort() : undefined;
        });
        break;
      case "resetDefaults":
        if (changedWorkspaceDefaults(options.workspace()).length) options.edit(resetWorkspaceDefaults);
        persist(restoredDeviceDefaults(device));
        await options.resetRemote?.();
        break;
    }
    return { type: "saved", device };
  }

  return {
    invoke,
    device: () => device,
    saveBrowserSearch: async (browserSearch: BrowserSearchSettings) => {
      await invoke({ action: "device", patch: { browserSearch } });
    },
  };
}
