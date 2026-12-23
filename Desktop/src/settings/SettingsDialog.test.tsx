// @vitest-environment jsdom
import { PortalContainerContext } from "../ui/portal-container";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { WorkspaceInvoke } from "../commands";
import type { Snapshot } from "../domain";
import type { ProviderEntry, ProviderInvoke } from "../providers/contract";
import { setLanguage } from "../i18n";
import { defaultDeviceSettings, type SettingsInvoke, type SettingsPage } from "./contract";
import { SettingsDialog } from "./SettingsDialog";
import { stageAppearance } from "./stage";
import { applyDeviceSettings, deviceLanguage } from "./theme";

const projectID = "367A36D6-8AFA-4D81-AD92-C0C8DE5E8F69";
const threadID = "766F951A-7F6C-4383-B2C1-0673069C74DA";
const baseline: Snapshot = {
  revision: 1, threads: {},
  workspace: {
    model: { model: "fixture", provider: "codex", endpoint: "https://example.com", contextWindow: 8192 },
    projects: [{
      id: projectID, path: "/tmp/fixture", title: "Example project",
      conversations: [{ id: threadID, title: "Saved archive", archived: true }],
    }],
  },
};
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  setLanguage("en");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function button(text: string) {
  const element = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    candidate => candidate.textContent === text || candidate.getAttribute("aria-label") === text,
  );
  if (!element) throw new Error(`Button unavailable. ${text}`);
  return element;
}

function input(label: string) {
  const element = container.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!element) throw new Error(`Input unavailable. ${label}`);
  return element;
}

function install(snapshot = baseline, start: SettingsPage = "general", scope?: string, anchor?: string, providerInvoke?: ProviderInvoke) {
  const onClose = vi.fn();
  const invoke: SettingsInvoke = vi.fn(async () => ({ type: "saved" as const, device: defaultDeviceSettings }));
  const workspace: WorkspaceInvoke = vi.fn(async () => ({ type: "done" as const }));
  function Harness() {
    const [selected, setSelected] = useState<{ page: SettingsPage; anchor?: string }>({ page: start, anchor });
    return <SettingsDialog projectID={scope} snapshot={snapshot} invoke={invoke} workspace={workspace} page={selected.page} providerInvoke={providerInvoke}
      machineName="MacBookPro"
      anchor={selected.anchor} onPage={(page, anchor) => setSelected({ page, anchor })} onClose={onClose}
      about={{ name: "HiveVibe Code", version: "1.2.3" }} onWelcome={vi.fn()}/>;
  }
  act(() => root.render(<PortalContainerContext value={container}><Harness/></PortalContainerContext>));
  return { onClose, invoke, workspace };
}

test("a user searches for the terminal preference and changes it through settings", async () => {
  const { invoke } = install();
  const search = input("Search settings");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "terminal close");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(button("Terminal close confirmationGeneral")).toBeTruthy();
  act(() => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  const toggle = container.querySelector<HTMLElement>('[role="switch"][aria-label="Confirm terminal closing"]')!;
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  await act(async () => toggle.click());
  expect(invoke).toHaveBeenCalledWith({ action: "device", patch: { confirmTerminalClose: false } });
});

test("chooses or hides the local device icon in two-line project folders", async () => {
  const deviceSettings = { ...defaultDeviceSettings, groupThreadsByProject: true, sidebarFolderRowsMultiline: true };
  const { invoke } = install({ ...baseline, deviceSettings }, "appearance");
  expect(button("Laptop").getAttribute("aria-pressed")).toBe("true");
  await act(async () => button("Star").click());
  expect(invoke).toHaveBeenCalledWith({ action: "device", patch: { sidebarDeviceIcon: "star" } });
  await act(async () => button("None").click());
  expect(invoke).toHaveBeenLastCalledWith({ action: "device", patch: { sidebarDeviceIcon: "none" } });
});

test("edits the sidebar in a local preview and applies ordered hover buttons and pixel sizes together", async () => {
  const deviceSettings = { ...defaultDeviceSettings, groupThreadsByProject: true, sidebarFolderRowsMultiline: true };
  const { invoke, workspace } = install({ ...baseline, deviceSettings }, "appearance");
  const editor = container.querySelector<HTMLElement>(".sl-editor")!;
  const preview = editor.querySelector<HTMLElement>(".sl-preview .hvc-sidebar")!;
  const actions = () => [...preview.querySelectorAll(".hvc-sidebar-thread:nth-last-child(2) .hvc-sidebar-row-actions [data-row-item]")]
    .map(item => item.getAttribute("data-row-item"));
  const choose = (label: string, value: string) => act(() => {
    const select = editor.querySelector<HTMLSelectElement>(`select[aria-label="${label}"]`)!;
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  act(() => button("Read").click());
  const first = preview.querySelector(".hvc-sidebar-folder-icons")!;
  expect(first.querySelector("[data-row-item=status]")?.childElementCount).toBe(0);
  choose("When Status is absent", "pack");
  expect(first.querySelector("[data-row-item=status]")).toBeNull();
  act(() => button("One line").click());
  act(() => button("Hover actions").click());
  expect(actions()).toEqual(["quote", "settle", "menu"]);
  act(() => button("Left").click());
  act(() => { button("Move Menu").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
  choose("Show Settle", "hidden");
  choose("Show Menu", "always");
  expect(actions()).toEqual(["quote", "menu"]);
  expect(preview.querySelector(".hvc-sidebar-folder-strip")?.getAttribute("data-side")).toBe("left");
  act(() => button("Sizes & spacing").click());
  expect(preview.querySelector("[data-actions-visible]")).not.toBeNull();
  const size = input("Action icons");
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(size, "16");
    size.dispatchEvent(new Event("input", { bubbles: true }));
  });
  expect(preview.style.getPropertyValue("--folder-action-size")).toBe("16px");
  expect(invoke).not.toHaveBeenCalled();
  expect(workspace).not.toHaveBeenCalled();
  await act(async () => button("Apply layout").click());
  expect(invoke).toHaveBeenCalledExactlyOnceWith({ action: "device", patch: { sidebarRowLayout: expect.objectContaining({
    actionSide: "left", titleLines: 1, actionSize: 16,
    actions: [{ id: "quote", display: "hover", reserve: true }, { id: "menu", display: "always", reserve: false },
      { id: "settle", display: "hidden", reserve: false }],
  }) } });
});

test("drags preview actions without invoking them and can discard the arrangement", async () => {
  const deviceSettings = { ...defaultDeviceSettings, groupThreadsByProject: true, sidebarFolderRowsMultiline: true };
  const { invoke, workspace } = install({ ...baseline, deviceSettings }, "appearance");
  act(() => button("Hover actions").click());
  const editor = container.querySelector<HTMLElement>(".sl-editor")!;
  editor.setPointerCapture = vi.fn();
  const actions = editor.querySelectorAll(".hvc-sidebar-row-actions")[1]!;
  const order = () => [...actions.children].map(item => item.getAttribute("data-row-item"));
  [...actions.children].forEach((item, i) =>
    vi.spyOn(item, "getBoundingClientRect").mockReturnValue(new DOMRect(i * 26, 0, 24, 20)));
  const drag = (target: Element, type: string, clientX: number, pointerId = 1) => act(() => {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true, clientX, pointerId, button: 0 }));
  });
  const last = editor.querySelectorAll(".hvc-sidebar-row-actions")[2]!;
  [...last.children].forEach((item, i) =>
    vi.spyOn(item, "getBoundingClientRect").mockReturnValue(new DOMRect(i * 26, 0, 24, 20)));
  drag(last.lastElementChild!, "pointerdown", 53);
  expect(last.closest("[data-actions-visible]")).not.toBeNull();
  drag(editor, "pointermove", 49);
  expect(order()).toEqual(["quote", "settle", "menu"]);
  drag(editor, "pointermove", 1, 2);
  drag(editor, "pointerup", 1, 2);
  expect(order()).toEqual(["quote", "settle", "menu"]);
  drag(editor, "pointermove", 1);
  expect(order()).toEqual(["menu", "quote", "settle"]);
  drag(editor, "pointercancel", 1);
  expect(order()).toEqual(["quote", "settle", "menu"]);
  expect(last.closest("[data-actions-visible]")).toBeNull();
  drag(actions.lastElementChild!, "pointerdown", 64);
  drag(editor, "pointermove", 12);
  drag(editor, "pointerup", 12);
  expect(order()).toEqual(["menu", "quote", "settle"]);
  await act(async () => button("Cancel").click());
  expect(order()).toEqual(["quote", "settle", "menu"]);
  expect(invoke).not.toHaveBeenCalled();
  expect(workspace).not.toHaveBeenCalled();
});

async function waitForDialogFocus() {
  await act(async () => { await new Promise(requestAnimationFrame); });
}

test("Escape clears a settings query before closing and arrows move between categories without switching", async () => {
  const {onClose} = install();
  await waitForDialogFocus();
  const search = input("Search settings");
  const key = async (element: HTMLElement, key: string) => act(async () => {
    element.dispatchEvent(new KeyboardEvent("keydown", {key, bubbles: true, cancelable: true}));
  });
  await act(async () => {
    search.focus();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "theme");
    search.dispatchEvent(new Event("input", {bubbles: true}));
  });
  expect(search.getAttribute("aria-activedescendant")).toBe(container.querySelector('[role="option"][aria-selected=true]')?.id);
  await key(search, "Escape");
  expect(search.value).toBe("");
  expect(onClose).not.toHaveBeenCalled();
  await key(button("General"), "ArrowDown");
  expect(document.activeElement).toBe(button("Appearance"));
  expect(button("General").getAttribute("aria-current")).toBe("page");
});

test.each([
  [undefined, "すべてのプロジェクト"],
  [projectID, "Example project"],
] as const)("threads and projects share the same scope controls for %s", async (scope, label) => {
  setLanguage("ja");
  const { invoke, onClose } = install(baseline, "project", scope);
  await waitForDialogFocus();
  const project = button("プロジェクトの範囲: " + label);
  const trigger = button("環境の範囲: MacBookPro");
  const row = project.parentElement!;
  const scopeText = row.textContent;
  expect(scopeText).toContain(label + "の設定をMacBookProに適用中");
  await act(async () => button("スレッド").click());
  expect(container.querySelector('.settings-detail[data-page="threads"]')?.firstElementChild).toBe(row);
  expect(row.textContent).toBe(scopeText);
  expect(button("環境の範囲: MacBookPro")).toBe(trigger);
  expect(trigger.dataset.slot).toBe("menu-trigger");
  await act(async () => trigger.click());
  const devices = container.querySelectorAll<HTMLElement>('[role="menuitemradio"]');
  expect(devices).toHaveLength(1);
  expect(devices[0]!.textContent).toBe("MacBookPro");
  expect(devices[0]!.getAttribute("aria-checked")).toBe("true");
  await act(async () => devices[0]!.click());
  expect(button("プロジェクトの範囲: " + label)).toBe(project);
  expect(invoke).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

test("project scope and icon drafts use nested menus and cancel without changing the project", async () => {
  const {invoke, onClose} = install(baseline, "project");
  expect(button("Project scope: All projects").dataset.slot).toBe("menu-trigger");
  expect(button("Environment scope: MacBookPro").dataset.slot).toBe("menu-trigger");
  await act(async () => container.querySelector<HTMLButtonElement>('[data-slot="project-choice"]')!.click());
  await act(async () => button("Choose a project icon").click());
  expect(container.querySelectorAll('[data-slot="project-color"]')).toHaveLength(11);
  expect(container.querySelectorAll('[data-slot="project-icon"]')).toHaveLength(21);
  await act(async () => button("Emoji").click());
  expect(container.querySelectorAll('[data-slot="project-icon"]')).toHaveLength(24);
  await act(async () => button("Monogram").click());
  const field = container.querySelector<HTMLInputElement>("#project-monogram")!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(field, "XYZ");
    field.dispatchEvent(new Event("input", {bubbles: true}));
  });
  expect(button("Save icon").disabled).toBe(true);
  await act(async () => button("Cancel").click());
  expect(invoke).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
});

test("uses a search field for more than six projects and keeps the device menu local", () => {
  const projects = Array.from({length: 7}, (_, index) => ({
    ...baseline.workspace.projects[0]!, id: projectID.slice(0, -1) + index, title: "Project " + index,
  }));
  install({...baseline, workspace: {...baseline.workspace, projects}}, "project");
  expect(button("Project scope: All projects").dataset.slot).toBe("combobox-trigger");
  expect(button("Environment scope: MacBookPro").dataset.slot).toBe("menu-trigger");
});

test.each([
  [undefined, undefined, false],
  ["local", "worktree", true],
  ["worktree", "local", false],
  ["worktree", undefined, true],
] as const)("worktree base visibility with workspace %s and project %s", (workspaceMode, projectMode, visible) => {
  const project = { ...baseline.workspace.projects[0]!, threadEnvMode: projectMode };
  install({ ...baseline, workspace: {
    ...baseline.workspace, defaultThreadEnvMode: workspaceMode, projects: [project],
  } }, "threads", workspaceMode ? projectID : undefined);
  expect(Boolean(container.querySelector("#worktree-base"))).toBe(visible);
});

test("the new thread settings use the workspace worktree base", async () => {
  const { invoke } = install({ ...baseline, workspace: {
    ...baseline.workspace, defaultThreadEnvMode: "worktree", newWorktreesStartFromRemote: false,
  } }, "threads");
  const base = button("New worktree base");
  expect(base.textContent).toBe("Local");
  await act(async () => base.click());
  const remote = [...container.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === "Remote");
  expect(remote).toBeDefined();
  await act(async () => remote!.click());
  expect(invoke).toHaveBeenCalledWith({ action: "workspace", patch: { newWorktreesStartFromRemote: true } });
});

test("shows the same snooze options as the sidebar and saves the time in the workspace format", async () => {
  const {invoke} = install(baseline, "threads");
  await act(async () => button("Organization").click());
  await act(async () => button("Snooze options").click());
  expect(container.querySelectorAll('#snooze-options [aria-label="When"]')).toHaveLength(5);
  expect(container.querySelectorAll('#snooze-options [aria-label="Unit"]')).toHaveLength(2);
  const time = input("Time");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(time, "13:46");
    time.dispatchEvent(new Event("input", {bubbles: true}));
  });
  expect(invoke).toHaveBeenCalledWith({action: "workspace", patch: {
    snoozeOptions: expect.arrayContaining([{at: {day: expect.any(String), time: "13:46"}}]),
  }});
  await act(async () => button("Add option").click());
  expect(container.querySelectorAll('#snooze-options [aria-label="When"]')).toHaveLength(6);
});

test("restoring defaults requires confirmation and cancel preserves the state", async () => {
  const { invoke } = install({ ...baseline, deviceSettings: { ...defaultDeviceSettings, lightTheme: "grove" } });
  act(() => button("Restore device defaults").click());
  expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain("Theme");
  act(() => button("Cancel").click());
  expect(invoke).not.toHaveBeenCalled();
  act(() => button("Restore device defaults").click());
  await act(async () => button("Confirm").click());
  expect(invoke).toHaveBeenCalledWith({ action: "resetDefaults" });
});

test("archive restore uses the archived thread identifier and About shows the app version", async () => {
  const { workspace } = install(baseline, "archived");
  await act(async () => button("Unarchive Saved archive").click());
  expect(workspace).toHaveBeenCalledWith({ action: "archive", threadID, archived: false });
  act(() => button("About").click());
  expect(button("Copy version 1.2.3")).toBeTruthy();
  expect(button("Open")).toBeTruthy();
  expect(container.querySelector("[data-app-modal]")).not.toBeNull();
});

test("device themes follow the system scheme and apply independent font settings and widths", () => {
  const device = {
    ...defaultDeviceSettings, chatWidth: "wide", lightTheme: "ocean", darkTheme: "iris",
    typography: { ...defaultDeviceSettings.typography, separate: true,
      sans: "Inter", code: "Menlo", terminal: "Monaco", interfaceSize: 18, terminalSize: 16 },
  } as const;
  expect(applyDeviceSettings(container, device, true)).toBe(true);
  expect(container.dataset).toMatchObject({ theme: "dark", themeId: "iris" });
  expect(container.style.getPropertyValue("--chat-content-max-width")).toBe("1152px");
  expect(container.style.getPropertyValue("--font-size")).toBe("18px");
  expect(container.style.getPropertyValue("--mono")).toContain("Menlo");
  expect(container.style.getPropertyValue("--terminal-font")).toContain("Monaco");
  expect(container.style.getPropertyValue("--terminal-size")).toBe("16px");
  expect(applyDeviceSettings(container, device, false)).toBe(false);
  expect(container.dataset).toMatchObject({ theme: "light", themeId: "ocean" });
  applyDeviceSettings(container, { ...device, lightTheme: "t3-code" }, false);
  expect(container.hasAttribute("data-theme-id")).toBe(false);
  expect(container.style.getPropertyValue("--app-theme-surface-raised")).toBe("");
  expect(deviceLanguage(device, "ja-JP")).toBe("ja-JP");
  expect(deviceLanguage({ ...device, language: "en" }, "ja-JP")).toBe("en");
});

test("stage identification chooses tinted artwork or a version pill for Dev builds", () => {
  expect(stageAppearance(defaultDeviceSettings, "1.2.3")).toEqual({});
  const dev = stageAppearance(defaultDeviceSettings, "1.2.3-dev.1", false);
  const devDark = stageAppearance(defaultDeviceSettings, "1.2.3-dev.1", true);
  expect(dev.artwork).toBeTruthy();
  expect(devDark.artwork).not.toBe(dev.artwork);
  const nightly = stageAppearance({ ...defaultDeviceSettings, environmentIdentification: "nightly-artwork" }, "1.2.3");
  const source = decodeURIComponent(nightly.artwork ?? "");
  expect(source).toContain('data-stage-art="nightly"');
  expect(source).not.toContain("var(--stage-");
  expect(stageAppearance({ ...defaultDeviceSettings, environmentIdentification: "pill" }, "1.2.3-dev.1")).toEqual({ label: "Dev" });
});

const secondID = projectID.slice(0, -1) + "0";
const threadFixture: Snapshot = {
  ...baseline,
  workspace: {
    ...baseline.workspace,
    projects: [
      { ...baseline.workspace.projects[0]!, threadEnvMode: "local", toolPermissions: { codex: "supervised" } },
      { id: secondID, title: "Other", path: "/tmp/other", conversations: [], threadEnvMode: "worktree" },
      { id: projectID.slice(0, -1) + "1", title: "Inherited", path: "/tmp/inherited", conversations: [] },
      { id: projectID.slice(0, -1) + "2", title: "Detached", path: "/tmp/closed", conversations: [], detached: true, threadEnvMode: "local" },
    ],
  },
};

async function selectOption(label: string, value: string) {
  const trigger = button(label);
  await act(async () => trigger.click());
  const list = document.getElementById(trigger.getAttribute("aria-controls")!);
  expect(list).not.toBeNull();
  const option = [...list!.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === value);
  expect(option).toBeDefined();
  await act(async () => option!.click());
}

test("choosing a mode saves the default immediately and applying it clears only the requested overrides", async () => {
  const { invoke } = install(threadFixture, "threads");
  await selectOption("New thread mode", "New worktree (CoW)");
  expect(invoke).toHaveBeenCalledExactlyOnceWith({ action: "workspace", patch: { defaultThreadEnvMode: "cow" } });
  await act(async () => button("Apply New thread mode to projects").click());
  expect(invoke).toHaveBeenCalledTimes(1);
  await act(async () => button("Use default").click());
  const panel = container.querySelector('[data-slot="dialog-panel"]')!;
  expect(panel.textContent).not.toContain("Inherited");
  expect(panel.textContent).not.toContain("Detached");
  const checks = panel.querySelectorAll<HTMLElement>('[role="checkbox"]');
  expect(checks).toHaveLength(2);
  expect(button("Use default for 2").disabled).toBe(false);
  const all = container.querySelector<HTMLElement>('[data-slot="dialog-header"] [role="checkbox"]')!;
  await act(async () => all.click());
  expect(button("Use default for 0").disabled).toBe(true);
  await act(async () => checks[1]!.click());
  expect(all.getAttribute("aria-checked")).toBe("mixed");
  await act(async () => button("Use default for 1").click());
  expect(invoke).toHaveBeenLastCalledWith({ action: "clearProjectOverrides", setting: "threadEnvMode", projectIDs: [secondID] });
  await act(async () => button("Apply New thread mode to projects").click());
  await act(async () => button("Use default").click());
  await act(async () => button("Use default for 2").click());
  expect(invoke).toHaveBeenLastCalledWith({ action: "clearProjectOverrides", setting: "threadEnvMode", projectIDs: [projectID, secondID] });
});

test("setting a fixed worktree mode can target just an inheriting project without editing the default", async () => {
  const { invoke } = install(threadFixture, "threads");
  await act(async () => button("Apply New thread mode to projects").click());
  await selectOption("Fixed value", "New worktree");
  expect(button("New thread mode").textContent).toBe("Local");
  expect(invoke).not.toHaveBeenCalled();
  const panel = container.querySelector('[data-slot="dialog-panel"]')!;
  expect(panel.querySelector('[aria-label="Other"]')?.hasAttribute("data-disabled")).toBe(true);
  expect(button("Set fixed value for 2").disabled).toBe(false);
  await act(async () => panel.querySelector<HTMLElement>('[role="checkbox"][aria-label="Example project"]')!.click());
  await act(async () => button("Set fixed value for 1").click());
  expect(invoke).toHaveBeenCalledExactlyOnceWith({ action: "setProjectOverrides",
    override: { setting: "threadEnvMode", value: "worktree" }, projectIDs: [threadFixture.workspace.projects[2]!.id] });
});

test("a proposed fixed permission is summarized and does not change the provider default", async () => {
  const provider = mockProvider();
  const { invoke } = install(threadFixture, "threads", undefined, "permissions", provider);
  await act(async () => {});
  await act(async () => button("Apply Codex to projects").click());
  await selectOption("Fixed value", "Full access");
  expect(container.querySelector('[data-slot="dialog-header"]')?.textContent).toContain("Run tools without asking for approval.");
  expect(invoke).not.toHaveBeenCalled();
  await act(async () => button("Set fixed value for 3").click());
  expect(invoke).toHaveBeenCalledExactlyOnceWith({ action: "setProjectOverrides",
    override: { setting: { provider: "codex", basePermission: "auto" }, value: "fullAccess" },
    projectIDs: threadFixture.workspace.projects.slice(0, 3).map(p => p.id) });
  expect(provider).not.toHaveBeenCalledWith(expect.objectContaining({ type: "providerPreferences" }));
});

test("a failed apply keeps the selection for retry and a successful change can be undone", async () => {
  const { invoke } = install(threadFixture, "threads");
  vi.mocked(invoke).mockRejectedValueOnce(new Error("Save failed"))
    .mockResolvedValueOnce({ type: "saved", device: defaultDeviceSettings, undoID: threadID });
  await act(async () => button("Apply New thread mode to projects").click());
  await act(async () => button("Use default").click());
  await act(async () => container.querySelector<HTMLElement>('[role="checkbox"][aria-label="Other"]')!.click());
  await act(async () => button("Use default for 1").click());
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("Save failed");
  await act(async () => button("Use default for 1").click());
  expect(invoke).toHaveBeenLastCalledWith({ action: "clearProjectOverrides", setting: "threadEnvMode", projectIDs: [projectID] });
  expect(container.querySelector('[data-slot="dialog-panel"]')).toBeNull();
  await act(async () => button("Undo").click());
  expect(invoke).toHaveBeenLastCalledWith({ action: "undoProjectOverrides", undoID: threadID });
  expect(container.querySelector('#new-threads [role="status"]')).toBeNull();
});

test("inspect, edit and remove an override while keeping global settings read-only until the scope changes", async () => {
  const { invoke } = install(threadFixture, "threads");
  await act(async () => button("Apply New thread mode to projects").click());
  await act(async () => button("Edit Example project").click());
  expect(button("Project scope: Example project")).toBeTruthy();
  expect(container.querySelector("#new-threads")?.textContent).toContain("Default is Local");
  expect(container.querySelector("#new-thread-model")?.closest("[inert]")).toBeTruthy();
  await act(async () => button("Use default").click());
  expect(invoke).toHaveBeenCalledWith({ action: "project", projectID, patch: { threadEnvMode: null } });
  await act(async () => button("Replies & titles").click());
  expect(container.querySelector("#response-streaming")?.textContent).toContain("Using default");
  expect(container.querySelector("#thread-title-interval")?.closest("[inert]")).toBeTruthy();
  await act(async () => button("Edit global settings").click());
  expect(button("Project scope: All projects")).toBeTruthy();
  expect(container.querySelector("#thread-title-interval")?.closest("[inert]")).toBeNull();
});

function mockProvider(): ProviderInvoke {
  return vi.fn<ProviderInvoke>(async request => request.type === "providers" ? {
    type: "providers", list: { addable: [], entries: [{
      id: "codex", name: "Codex", kind: "agentCLI", enabled: true, status: "ready", signedIn: true,
      preferences: {}, models: [], profiles: [], defaultModel: "fixture",
    }] },
  } : { type: "ok" });
}

function writerProviders() {
  const codex: ProviderEntry = {
    id: "codex", name: "Codex", kind: "agentCLI", enabled: true, signedIn: true, status: "ready",
    preferences: { hiddenModels: ["hidden"] }, profiles: [baseline.workspace.model], defaultModel: "fixture",
    models: [{ id: "fixture", name: "Fixture", efforts: ["low", "high"], defaultEffort: "high" },
      { id: "hidden", name: "Hidden" }],
  };
  const copilot: ProviderEntry = { ...codex, id: "copilot", name: "GitHub Copilot", profiles: [], defaultModel: "auto",
    models: [{ id: "auto", name: "Auto" }] };
  return vi.fn<ProviderInvoke>(async request => request.type === "providers"
    ? { type: "providers", list: { addable: [], checkedAt: 1, entries: [copilot, codex] } } : { type: "ok" });
}

test("the title model opens the shared picker directly and saves only the chosen writer", async () => {
  const provider = writerProviders();
  const { invoke } = install({ ...baseline, workspace: { ...baseline.workspace,
    model: { ...baseline.workspace.model, provider: "copilot", model: "auto" },
    favoriteModels: [{ account: "copilot", model: "auto" }],
  } }, "threads", undefined, "thread-title-model", provider);
  await act(async () => button("Choose model, Thread model").click());
  expect(input("Search models")).toBeTruthy();
  expect(container.querySelector('.provider-rail [aria-label="GitHub Copilot"]')).toBeNull();
  const choices = container.querySelectorAll<HTMLButtonElement>('.provider-model-option');
  expect(choices).toHaveLength(1);
  expect(choices[0]!.title).toBe("fixture");
  expect(choices[0]!.getAttribute("aria-selected")).toBe("false");
  expect(invoke).not.toHaveBeenCalled();
  await act(async () => choices[0]!.click());
  expect(invoke).toHaveBeenCalledExactlyOnceWith({ action: "workspace", patch: { threadTitles: { model: baseline.workspace.model } } });
  expect(provider).not.toHaveBeenCalledWith(expect.objectContaining({ type: "chooseModel" }));
});

test("the title picker can reset reasoning independently or go back to the thread model", async () => {
  const model = { ...baseline.workspace.model, thinkingLevel: "high" as const };
  const { invoke } = install({ ...baseline, workspace: { ...baseline.workspace, threadTitles: { enabled: true, interval: 3, model } } },
    "threads", undefined, "thread-title-model", writerProviders());
  await act(async () => {});
  await act(async () => button("Choose model, Codex Fixture High").click());
  await act(async () => button("Low").click());
  expect(invoke).toHaveBeenLastCalledWith({ action: "workspace", patch: { threadTitles: { model: { ...model, thinkingLevel: "low" } } } });
  await act(async () => button("Default effort").click());
  expect(invoke).toHaveBeenLastCalledWith({ action: "workspace", patch: { threadTitles: { model: baseline.workspace.model } } });
  await act(async () => button("Use default").click());
  expect(invoke).toHaveBeenLastCalledWith({ action: "workspace", patch: { threadTitles: { model: null } } });
});

test("commit and guide settings use the same picker and keep their overrides separate", async () => {
  const { invoke } = install({ ...baseline, workspace: { ...baseline.workspace,
    pullRequestGuide: { isEnabled: true, instructions: "", model: baseline.workspace.model },
  } }, "source-control", undefined, undefined, writerProviders());
  await act(async () => {});
  expect(container.querySelectorAll(".provider-model-chip")).toHaveLength(2);
  await act(async () => button("Reset Review guide model to default").click());
  expect(invoke).toHaveBeenLastCalledWith({ action: "workspace", patch: { pullRequestGuide: { model: null } } });
  await act(async () => button("Choose model, Thread model").click());
  await act(async () => container.querySelector<HTMLButtonElement>('[role="option"][title="fixture"]')!.click());
  expect(invoke).toHaveBeenLastCalledWith({ action: "workspace", patch: { commitWriting: { writerModel: baseline.workspace.model } } });
});

test("permissions use the provider host for automatic saving and confirm clearing overrides for just that provider", async () => {
  const provider = mockProvider();
  const { invoke } = install(threadFixture, "threads", undefined, "project-permissions", provider);
  await act(async () => {});
  expect(button("Permissions").getAttribute("aria-current")).toBe("page");
  await act(async () => button("Apply Codex to projects").click());
  expect(invoke).not.toHaveBeenCalled();
  await act(async () => button("Cancel").click());
  expect(invoke).not.toHaveBeenCalled();
  await act(async () => button("Apply Codex to projects").click());
  await act(async () => button("Use default").click());
  const header = container.querySelector('[data-slot="dialog-header"]')!;
  expect(header.textContent).toContain("Automatic review");
  expect(header.textContent).toContain("Let the provider review tool actions automatically.");
  expect(container.querySelector('[data-slot="dialog-panel"]')?.textContent).toContain("Supervised");
  await act(async () => button("Use default for 1").click());
  expect(invoke).toHaveBeenCalledExactlyOnceWith({
    action: "clearProjectOverrides", setting: { provider: "codex", basePermission: "auto" }, projectIDs: [projectID],
  });
  await selectOption("Codex", "Supervised");
  expect(provider).toHaveBeenCalledWith({ type: "providerPreferences", provider: "codex", patch: { toolPermission: "supervised" } });
});

test("a permission deep link shows the project value and the four tool groups cover every approval", async () => {
  const provider = mockProvider();
  const { invoke } = install(threadFixture, "threads", projectID, "project-permissions", provider);
  await act(async () => {});
  expect(button("Codex").textContent).toBe("Supervised");
  expect(container.querySelector("#permission-codex")?.textContent).toContain("Ask before running commands or editing files.");
  await act(async () => button("Use default").click());
  expect(provider).toHaveBeenCalledWith({ type: "projectPermission", provider: "codex", projectID, permission: null });
  await act(async () => button("Edit global settings").click());
  const names: string[] = [];
  for (let i = 0; i < 4; i++) {
    const links = container.querySelectorAll<HTMLButtonElement>("#tool-approvals button");
    await act(async () => links[i]!.click());
    const toggles = [...container.querySelectorAll<HTMLElement>('[role="switch"]')];
    names.push(...toggles.map(item => item.getAttribute("aria-label")!));
    if (i === 3) await act(async () => toggles[1]!.click());
    await act(async () => button("Back to Permissions").click());
  }
  expect(new Set(names).size).toBe(20);
  expect(invoke).toHaveBeenCalledWith({ action: "toolApproval", name: "delete_scheduled_task", asks: false });
});

test("settings search and a snooze shortcut open the appropriate thread category and drill-down", async () => {
  install(baseline, "threads", undefined, "snooze-options");
  expect(button("Organization").getAttribute("aria-current")).toBe("page");
  expect(container.querySelector("#snooze-options")).not.toBeNull();
  const search = input("Search settings");
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "watched pull request changes");
    search.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await act(async () => search.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  expect(button("PRs").getAttribute("aria-current")).toBe("page");
  expect(container.querySelectorAll('#pull-request-watch-reactions [data-slot="select-trigger"]')).toHaveLength(5);
  await act(async () => button("Back to Pull requests").click());
  expect(container.querySelector("#watch-new-pull-request-links")).not.toBeNull();
  expect(container.querySelector("#auto-settle-merged-threads")).toBeNull();
});

test("projects using the default can explicitly pin that exact value", async () => {
  setLanguage("ja");
  const projects = Array.from({ length: 16 }, (_, index) => ({
    ...baseline.workspace.projects[0]!, id: projectID.slice(0, -1) + index.toString(16),
  }));
  const { invoke } = install({ ...baseline, workspace: { ...baseline.workspace, projects, defaultThreadEnvMode: "worktree" } }, "threads");
  expect(container.textContent).toContain("新規スレッドの既定値");
  expect(container.textContent).toContain("自動保存");
  expect(container.querySelector("#new-threads")?.textContent).toContain("全16件で既定値を使用");
  const apply = button("新規スレッドのモードをプロジェクトに適用");
  expect(apply.disabled).toBe(false);
  await act(async () => apply.click());
  expect(button("固定する値").textContent).toBe("新規ワークツリー");
  expect(button("16件に適用").disabled).toBe(false);
  await act(async () => button("既定値を使用").click());
  expect(button("0件で既定値を使用").disabled).toBe(true);
  await act(async () => button("値を固定").click());
  await act(async () => button("16件に適用").click());
  expect(invoke).toHaveBeenCalledExactlyOnceWith({ action: "setProjectOverrides", override: { setting: "threadEnvMode", value: "worktree" },
    projectIDs: projects.map(p => p.id) });
  await selectOption("新規スレッドのモード", "新規ワークツリー（CoW）");
  expect(invoke).toHaveBeenLastCalledWith({ action: "workspace", patch: { defaultThreadEnvMode: "cow" } });
  await selectOption("新規ワークツリーの起点", "ローカル");
  expect(invoke).toHaveBeenLastCalledWith({ action: "workspace", patch: { newWorktreesStartFromRemote: false } });
  expect(button("新規ワークツリーの起点をプロジェクトに適用").disabled).toBe(false);
});
