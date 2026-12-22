import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Workspace } from "../domain";
import { createThread } from "../threads";
import { defaultDeviceSettings, defaultSnoozeOptions, settingsRequest, type DeviceSettings, type ProjectOverride } from "./contract";
import { changedSettings } from "./defaults";
import { createSettingsHost } from "./host";

let root: string;
const id = "367A36D6-8AFA-4D81-AD92-C0C8DE5E8F69";
let workspace: Workspace;
let failEdit: boolean;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "hvc-settings-"));
  workspace = {
    projects: [{ id, path: "/example", title: "Example", conversations: [], extraProjectKey: 42 }],
    model: { provider: "codex", model: "fixture", contextWindow: 8192, endpoint: "http://localhost:11434/v1" },
  };
  failEdit = false;
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function host(overrides: Partial<Parameters<typeof createSettingsHost>[0]> = {}) {
  return createSettingsHost({
    root: join(root, "workspace"), workspace: () => workspace,
    edit: change => {
      if (failEdit) throw new Error("Workspace is read-only.");
      const next = structuredClone(workspace);
      change(next);
      workspace = next;
    },
    ...overrides,
  });
}

test("device preferences merge role updates, persist privately and reload independently of the index", async () => {
  const events: DeviceSettings[] = [];
  const settings = host({ onChange: device => events.push(device) });
  await settings.invoke({ action: "device", patch: { typography: { sans: "Menlo" }, language: "ja" } });
  await settings.invoke({ action: "device", patch: { typography: { codeSize: 15 }, sidebarFolderRowsMultiline: true } });
  await settings.saveBrowserSearch({ engine: "Custom", customURL: "  https://example.com/?q=%s  " });
  expect(events).toHaveLength(3);
  expect(host().device()).toEqual(settings.device());
  expect(settings.device()).toMatchObject({
    typography: { sans: "Menlo", codeSize: 15, promptSize: 14 },
    browserSearch: { engine: "Custom", customURL: "https://example.com/?q=%s" },
  });
  expect(statSync(join(root, "workspace", "device-settings.json")).mode & 0o777).toBe(0o600);
  expect(workspace).not.toHaveProperty("language");
});

test("the sidebar device icon defaults to a laptop, persists locally and resets", async () => {
  const settings = host();
  expect(settings.device().sidebarDeviceIcon).toBe("laptop");
  await settings.invoke({ action: "device", patch: { sidebarDeviceIcon: "house" } });
  expect(host().device().sidebarDeviceIcon).toBe("house");
  expect(settingsRequest.safeParse({ action: "device", patch: { sidebarDeviceIcon: "other" } }).success).toBe(false);
  await settings.invoke({ action: "resetDefaults" });
  expect(host().device().sidebarDeviceIcon).toBe("laptop");
});

test("keeps a validated sidebar layout on this device, including hover order and empty slots", async () => {
  const settings = host();
  const layout = structuredClone(defaultDeviceSettings.sidebarRowLayout);
  layout.actions.reverse();
  layout.actions[0]!.display = "always";
  layout.icons[0]!.reserve = false;
  layout.actionSide = "left";
  layout.titleLines = 1;
  layout.iconSize = 17;
  const request = (patch: object) => ({ action: "device", patch: { sidebarRowLayout: { ...layout, ...patch } } });
  await settings.invoke(settingsRequest.parse(request({})));
  expect(host().device().sidebarRowLayout).toEqual(layout);
  expect(workspace).not.toHaveProperty("sidebarRowLayout");
  expect(changedSettings(workspace, settings.device())).toHaveLength(1);
  for (const patch of [
    { actions: [layout.actions[0], ...layout.actions.slice(0, 2)] }, { actions: layout.actions.slice(1) },
    { icons: layout.icons.map(item => ({ ...item, id: "unknown" })) }, { extra: true },
    { actionGap: -1 }, { titleSize: 1000 }, { iconSize: 11.5 }, { titleLines: 3 },
  ]) expect(settingsRequest.safeParse(request(patch)).success).toBe(false);
  await settings.invoke({ action: "resetDefaults" });
  expect(host().device().sidebarRowLayout).toEqual(defaultDeviceSettings.sidebarRowLayout);
  writeFileSync(join(root, "workspace", "device-settings.json"), JSON.stringify({ language: "ja", sidebarRowLayout: { icons: [] } }));
  expect(host().device()).toMatchObject({ language: "ja", sidebarRowLayout: defaultDeviceSettings.sidebarRowLayout });
});

test("invalid requests stay outside persisted state and an explicit settings reset can be retried", async () => {
  const resetRemote = vi.fn();
  const settings = host({ resetRemote });
  await expect(settings.saveBrowserSearch({ engine: "Custom", customURL: "https://u:p@example.com/?q=%s" })).rejects.toThrow("username");
  expect(settingsRequest.safeParse({ action: "device", patch: { unknown: 1 } }).success).toBe(false);
  expect(settingsRequest.safeParse({ action: "workspace", patch: {
    threadPullRequestPreferences: { watchReactions: { passedChecks: "act" } },
  } }).success).toBe(false);
  expect(settingsRequest.safeParse({ action: "device", patch: { typography: { terminalSize: 7 } } }).success).toBe(false);
  await settings.invoke({ action: "device", patch: { darkTheme: "iris", language: "ja", typography: { separate: true, codeSize: 18 } } });
  await settings.invoke({ action: "workspace", patch: { confirmThreadArchive: true, worktreesDirectory: " /tmp/custom " } });
  failEdit = true;
  await expect(settings.invoke({ action: "resetDefaults" })).rejects.toThrow("read-only");
  expect(settings.device().darkTheme).toBe("iris");
  expect(resetRemote).not.toHaveBeenCalled();
  failEdit = false;
  await settings.invoke({ action: "resetDefaults" });
  expect(settings.device()).toEqual({ ...defaultDeviceSettings, language: "ja", typography: { ...defaultDeviceSettings.typography, separate: true } });
  expect(workspace).not.toHaveProperty("confirmThreadArchive");
  expect(workspace.worktreesDirectory).toBe("/tmp/custom");
  expect(changedSettings(workspace, settings.device())).toEqual([]);
  expect(resetRemote).toHaveBeenCalledTimes(1);
});

test("new worktrees inherit the workspace base unless the project overrides it", async () => {
  const settings = host();
  const draft = () => createThread(workspace, workspace.projects[0]!);
  const override = (newWorktreesStartFromRemote: boolean | null) => settings.invoke({
    action: "project", projectID: id, patch: { newWorktreesStartFromRemote },
  });
  await settings.invoke({ action: "workspace", patch: { defaultThreadEnvMode: "worktree" } });
  expect(draft().worktreeStartsFromRemote).toBe(true);
  await override(false);
  expect(draft().worktreeStartsFromRemote).toBe(false);
  await settings.invoke({ action: "workspace", patch: { newWorktreesStartFromRemote: false } });
  await override(true);
  expect(draft().worktreeStartsFromRemote).toBe(true);
  await override(null);
  expect(draft().worktreeStartsFromRemote).toBe(false);
  expect(workspace.projects[0]?.conversations[1]?.worktreeStartsFromRemote).toBe(true);
});

test("CoW worktrees are saved so that earlier builds still read the workspace", async () => {
  const settings = host();
  const draft = () => {
    const copy = structuredClone(workspace);
    return createThread(copy, copy.projects[0]!).location;
  };
  const cow = { newWorktree: expect.objectContaining({ cow: true }) };
  await settings.invoke({ action: "workspace", patch: { defaultThreadEnvMode: "cow" } });
  expect(workspace).toMatchObject({ defaultThreadEnvMode: "worktree", defaultThreadEnvCow: true });
  expect(draft()).toEqual(cow);
  await settings.invoke({ action: "project", projectID: id, patch: { threadEnvMode: "worktree" } });
  expect(draft()).not.toEqual(cow);
  await settings.invoke({ action: "project", projectID: id, patch: { threadEnvMode: "cow" } });
  await settings.invoke({ action: "workspace", patch: { defaultThreadEnvMode: "local" } });
  expect(workspace.defaultThreadEnvCow).toBeUndefined();
  expect(draft()).toEqual(cow);
  await settings.invoke({ action: "project", projectID: id, patch: { threadEnvMode: null } });
  expect(draft()).toBeUndefined();
  await settings.invoke({ action: "workspace", patch: { defaultThreadEnvMode: "cow" } });
  await settings.invoke({ action: "resetDefaults" });
  expect(workspace).not.toHaveProperty("defaultThreadEnvMode");
  expect(workspace).not.toHaveProperty("defaultThreadEnvCow");
});

test("scope updates preserve unrelated settings and normalize inherited settings", async () => {
  workspace.lastPickedModel = workspace.model;
  workspace.threadPullRequestPreferences = { extra: "future", watchReactions: { feedback: "report" } };
  const settings = host();
  await settings.invoke({ action: "project", projectID: id.toLowerCase(),
    patch: { title: "Renamed", threadEnvMode: "worktree", responseStreamingMode: "turn",
      icon: { monogram: { _0: "AB", _1: "blue" } } } });
  expect(workspace.projects[0]).toMatchObject({
    title: "Renamed", threadEnvMode: "worktree", responseStreamingMode: "turn", extraProjectKey: 42,
    icon: { monogram: { _0: "AB", _1: "blue" } },
  });
  expect(settingsRequest.safeParse({ action: "project", projectID: id,
    patch: { icon: { monogram: { _0: "AB", _1: "#abcdef" } } } }).success).toBe(false);
  await settings.invoke({ action: "workspace", patch: {
    model: { ...workspace.model, model: " alternate " },
    snoozeOptions: defaultSnoozeOptions,
    threadPullRequestPreferences: { watchReactions: { conflicts: "report", feedback: "ignore" }, inactivityDays: 12 },
  } });
  expect(workspace.model.model).toBe("alternate");
  expect(workspace.lastPickedModel).toBeUndefined();
  expect(workspace.snoozeOptions).toBeUndefined();
  expect(workspace.threadPullRequestPreferences).toEqual({ extra: "future", watchReactions: { conflicts: "report" }, inactivityDays: 12 });
  await settings.invoke({ action: "project", projectID: id, patch: { threadEnvMode: null } });
  expect(workspace.projects[0]?.threadEnvMode).toBeUndefined();
  const before = structuredClone(workspace);
  await expect(settings.invoke({ action: "project", projectID: "367A36D6-8AFA-4D81-AD92-C0C8DE5E8F60", patch: { title: "Missing" } }))
    .rejects.toThrow("no longer available");
  expect(workspace).toEqual(before);
});

test("starts with fresh defaults even if old preferences exist beside the workspace", () => {
  const file = join(root, "dev.tncode.app.plist");
  writeFileSync(file, JSON.stringify({ tncodeLanguage: "ja", "appearance.colorScheme": "dark" }));
  expect(host().device()).toEqual(defaultDeviceSettings);
  expect(JSON.parse(readFileSync(file, "utf8")).tncodeLanguage).toBe("ja");
});

test("imports a macOS icon as a PNG and preserves it when another file fails", async () => {
  const { Resvg } = await import("@resvg/resvg-js");
  const png = new Resvg('<svg xmlns="http://www.w3.org/2000/svg" width="128" height="128"><rect width="128" height="128"/></svg>',
    { font: { loadSystemFonts: false } })
    .render().asPng();
  const data = Buffer.alloc(16 + png.length);
  data.write("icns", 0);
  data.writeUInt32BE(data.length, 4);
  data.write("ic07", 8);
  data.writeUInt32BE(data.length - 8, 12);
  png.copy(data, 16);
  const preferences = host();
  const request = { action: "projectIcon", projectID: id, extension: "icns", bytes: new Uint8Array(data) } as const;
  await preferences.invoke(request);
  const icon = workspace.projects[0]!.icon;
  if (!icon || !("image" in icon)) throw new Error("Expected a PNG.");
  const saved = Buffer.from(icon.image.png, "base64");
  expect(saved.readUInt32BE(16)).toBe(128);
  expect(saved.readUInt32BE(20)).toBe(128);
  await expect(preferences.invoke({ ...request, bytes: new Uint8Array(4) })).rejects.toThrow();
  expect(workspace.projects[0]!.icon).toEqual(icon);
  expect(settingsRequest.safeParse({ ...request, bytes: new Uint8Array(8 * 1024 * 1024 + 1) }).success).toBe(false);
});

test("selected folders inherit subsequent defaults and undo restores only their original modes, including CoW", async () => {
  const settings = host();
  const first = workspace.projects[0]!;
  const second = { ...first, id: id.slice(0, -1) + "0", threadEnvMode: "local" as const };
  workspace.projects.push(second);
  first.threadEnvMode = "worktree";
  first.threadEnvCow = true;
  first.newWorktreesStartFromRemote = false;
  const { undoID } = await settings.invoke({ action: "clearProjectOverrides", setting: "threadEnvMode", projectIDs: [id] });
  expect(workspace.projects[0]).not.toHaveProperty("threadEnvMode");
  expect(workspace.projects[0]).not.toHaveProperty("threadEnvCow");
  expect(workspace.projects[1]).toEqual(second);
  await settings.invoke({ action: "workspace", patch: { defaultThreadEnvMode: "worktree" } });
  await settings.invoke({ action: "project", projectID: id, patch: { title: "Changed" } });
  expect(createThread(workspace, workspace.projects[0]!).location).toHaveProperty("newWorktree");
  await settings.invoke({ action: "undoProjectOverrides", undoID: undoID! });
  expect(workspace.projects[0]).toMatchObject({ title: "Changed", threadEnvMode: "worktree", threadEnvCow: true, newWorktreesStartFromRemote: false });
  expect(workspace.defaultThreadEnvMode).toBe("worktree");
  await expect(settings.invoke({ action: "undoProjectOverrides", undoID: undoID! })).rejects.toThrow("no longer");
});

test("a fixed worktree stays fixed when the default changes, and using the default restores inheritance", async () => {
  const settings = host();
  workspace.projects.push({ ...workspace.projects[0]!, id: id.slice(0, -1) + "0", conversations: [] });
  const location = (index: number) => createThread(workspace, workspace.projects[index]!).location;
  await settings.invoke({ action: "workspace", patch: { defaultThreadEnvMode: "worktree" } });
  await settings.invoke({ action: "setProjectOverrides", projectIDs: [id], override: { setting: "threadEnvMode", value: "worktree" } });
  expect(workspace.projects.map(p => p.threadEnvMode)).toEqual(["worktree", undefined]);
  await settings.invoke({ action: "workspace", patch: { defaultThreadEnvMode: "local" } });
  expect(location(0)).toHaveProperty("newWorktree");
  expect(location(1)).toBeUndefined();
  await settings.invoke({ action: "clearProjectOverrides", setting: "threadEnvMode", projectIDs: [id] });
  expect(location(0)).toBeUndefined();
  await settings.invoke({ action: "workspace", patch: { defaultThreadEnvMode: "cow" } });
  expect(location(0)).toHaveProperty("newWorktree.cow", true);
});

test("setting a batch and undoing it preserves mixed overrides, CoW and inheritance", async () => {
  const settings = host();
  workspace.projects.push({ ...workspace.projects[0]!, id: id.slice(0, -1) + "0", threadEnvMode: "worktree", threadEnvCow: true });
  const projectIDs = workspace.projects.map(p => p.id);
  const { undoID } = await settings.invoke({ action: "setProjectOverrides", projectIDs, override: { setting: "threadEnvMode", value: "worktree" } });
  expect(workspace.defaultThreadEnvMode).toBeUndefined();
  expect(workspace.projects.every(p => p.threadEnvMode === "worktree" && !p.threadEnvCow)).toBe(true);
  await settings.invoke({ action: "undoProjectOverrides", undoID: undoID! });
  expect(workspace.projects[0]).not.toHaveProperty("threadEnvMode");
  expect(workspace.projects[1]).toMatchObject({ threadEnvMode: "worktree", threadEnvCow: true });

  const batch = await settings.invoke({ action: "setProjectOverrides", projectIDs, override: { setting: "threadEnvMode", value: "cow" } });
  expect(workspace.projects[0]).toMatchObject({ threadEnvMode: "worktree", threadEnvCow: true });
  await settings.invoke({ action: "project", projectID: projectIDs[1]!, patch: { threadEnvMode: "worktree" } });
  await expect(settings.invoke({ action: "undoProjectOverrides", undoID: batch.undoID! })).rejects.toThrow("changed");
  expect(workspace.projects[0]!.threadEnvCow).toBe(true);
});

test("batch values are typed and preserve explicit false and provider-specific settings", async () => {
  const settings = host();
  const request = { action: "setProjectOverrides" as const, projectIDs: [id] };
  const set = (override: ProjectOverride) => settings.invoke({ ...request, override });
  for (const override of [{ setting: "threadEnvMode", value: "turn" }, { setting: "newWorktreesStartFromRemote", value: "false" },
    { setting: "responseStreamingMode", value: "local" }, { setting: "title", value: "worktree" }]) {
    expect(settingsRequest.safeParse({ ...request, override }).success).toBe(false);
  }
  workspace.projects[0]!.toolPermissions = { claude: "supervised" };
  await set({ setting: "newWorktreesStartFromRemote", value: false });
  await set({ setting: "responseStreamingMode", value: "turn" });
  await expect(set({ setting: { provider: "opencode", basePermission: "fullAccess" }, value: "auto" })).rejects.toThrow("unavailable");
  await expect(set({ setting: { provider: "codex", basePermission: "fullAccess" }, value: "supervised" })).rejects.toThrow("base permission");
  const { undoID } = await set({ setting: { provider: "codex", basePermission: "auto" }, value: "auto" });
  expect(workspace.projects[0]!.toolPermissions).toEqual({ claude: "supervised", codex: "auto" });
  await settings.invoke({ action: "undoProjectOverrides", undoID: undoID! });
  expect(workspace.projects[0]!.toolPermissions).toEqual({ claude: "supervised" });
  expect(workspace.projects[0]).toMatchObject({ newWorktreesStartFromRemote: false, responseStreamingMode: "turn" });
  expect(workspace.providers).toBeUndefined();
  expect(workspace.responseStreamingMode).toBeUndefined();
  expect(workspace.newWorktreesStartFromRemote).toBeUndefined();
});

test("a batch never touches unavailable projects, unrelated fields or newer overrides", async () => {
  const edit = vi.fn((change: (ws: Workspace) => void) => change(workspace));
  const settings = host({ edit });
  const first = workspace.projects[0]!;
  first.newWorktreesStartFromRemote = false;
  first.responseStreamingMode = "turn";
  const second = { ...first, id: id.slice(0, -1) + "0", detached: true };
  workspace.projects.push(second);
  const request = { action: "clearProjectOverrides", setting: "newWorktreesStartFromRemote", projectIDs: [id, second.id] } as const;
  const clear = () => settings.invoke({ ...request, projectIDs: [...request.projectIDs] });
  await expect(clear()).rejects.toThrow("no longer available");
  second.detached = false;
  Object.assign(second, { kind: "scratch" });
  await expect(clear()).rejects.toThrow("no longer available");
  expect(first.newWorktreesStartFromRemote).toBe(false);
  Reflect.deleteProperty(second, "kind");
  edit.mockClear();
  const { undoID } = await clear();
  expect(edit).toHaveBeenCalledTimes(1);
  expect(workspace.projects.every(p => p.newWorktreesStartFromRemote == null && p.responseStreamingMode === "turn")).toBe(true);
  second.newWorktreesStartFromRemote = true;
  await expect(settings.invoke({ action: "undoProjectOverrides", undoID: undoID! })).rejects.toThrow("changed");
  expect(first.newWorktreesStartFromRemote).toBeUndefined();
  expect(second.newWorktreesStartFromRemote).toBe(true);
  await settings.invoke({ action: "clearProjectOverrides", setting: "responseStreamingMode", projectIDs: [id] });
  expect(first.responseStreamingMode).toBeUndefined();
  expect(second.responseStreamingMode).toBe("turn");
  expect(settingsRequest.safeParse({ ...request, setting: "title" }).success).toBe(false);
  expect(settingsRequest.safeParse({ ...request, projectIDs: [] }).success).toBe(false);
});

test("permission batches check the displayed base and clear just one provider, even when an override equals the base", async () => {
  const settings = host();
  const first = workspace.projects[0]!;
  first.toolPermissions = { codex: "auto", claude: "supervised" };
  const second = { ...first, id: id.slice(0,-1) + "0", toolPermissions: { codex: "supervised" as const } };
  workspace.projects.push(second);
  const projectIDs = [id, second.id];
  await expect(settings.invoke({ action: "clearProjectOverrides", projectIDs,
    setting: { provider: "codex", basePermission: "supervised" } })).rejects.toThrow("base permission");
  const { undoID } = await settings.invoke({ action: "clearProjectOverrides", projectIDs,
    setting: { provider: "codex", basePermission: "auto" } });
  expect(workspace.projects.map(p => p.toolPermissions)).toEqual([{ claude: "supervised" }, undefined]);
  expect(workspace.providers).toBeUndefined();
  await settings.invoke({ action: "undoProjectOverrides", undoID: undoID! });
  expect(workspace.projects).toEqual([first, second]);
});

test("applying the workspace model preserves busy threads and started conversations across account changes", async () => {
  const project = workspace.projects[0]!;
  const other = { ...workspace.model, provider: "claude", model: "other" };
  project.modelOverride = other;
  const running = createThread(workspace, project);
  const started = createThread(workspace, project);
  started.isDraft = false;
  const settings = host({ isThreadBusy: threadID => threadID === running.id });
  const { undoID } = await settings.invoke({ action: "clearProjectOverrides", setting: "modelOverride", projectIDs: [id] });
  const updated = workspace.projects[0]!;
  expect(updated.modelOverride).toBeUndefined();
  expect(updated.conversations.find(c => c.id === running.id)).toMatchObject({ historyModel: other, retainsHistoryModel: true });
  expect(updated.conversations.find(c => c.id === started.id)).toMatchObject({ historyModel: other });
  await settings.invoke({ action: "undoProjectOverrides", undoID: undoID! });
  expect(workspace.projects[0]!.modelOverride).toEqual(other);
});

test("pinning a model keeps existing conversations on their account and can be undone", async () => {
  const original = workspace.model;
  const started = createThread(workspace, workspace.projects[0]!);
  started.isDraft = false;
  const settings = host();
  const model = { ...original, provider: "claude", model: "other", thinkingLevel: "high" as const };
  const { undoID } = await settings.invoke({ action: "setProjectOverrides", projectIDs: [id],
    override: { setting: "modelOverride", value: model } });
  expect(workspace.model).toEqual(original);
  expect(workspace.projects[0]!.modelOverride).toEqual(model);
  expect(workspace.projects[0]!.conversations[0]!.historyModel).toEqual(original);
  await settings.invoke({ action: "undoProjectOverrides", undoID: undoID! });
  expect(workspace.projects[0]).not.toHaveProperty("modelOverride");
});
