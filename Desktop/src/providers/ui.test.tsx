// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Workspace } from "../domain";
import { PortalContainerContext } from "../ui/portal-container";
import { KeybindingProvider } from "../keys/useKeybindings";
import { Appearance } from "../settings/Appearance";
import { defaultDeviceSettings } from "../settings/contract";
import { ComposerModelPicker, ComposerPermissions } from "./ComposerControls";
import { ComposerProviderLimits, SidebarProviderLimits } from "./LimitIndicators";
import { type ProvidersSettingsProps, ProvidersSettings } from "./ProvidersSettings";
import { UsageSettings } from "./UsageSettings";
import type { ProviderEntry, ProviderInvoke, ProviderList } from "./contract";
import { setLanguage } from "../i18n";
import { modelSettings } from "./model";

const projectID = "5FBB3313-1627-421C-AC23-149C370EB54F";
const threadID = "CCB9AB75-6EE6-4C7B-A64D-6DF2971C4980";
const fixtureModel = modelSettings("codex", "fixture-default");
const fixtureWorkspace: Workspace = {
  model: fixtureModel, selectedProject: projectID,
  projects: [{id: projectID, title: "Test Project", path: "/fixture", selectedConversation: threadID,
    conversations: [{id: threadID, title: "Test Thread", archived: false}]}],
};
const entry: ProviderEntry = {
  id: "codex", family: "codex", name: "Codex", kind: "agentCLI", enabled: true, preferences: {},
  status: "ready", signedIn: true, defaultModel: "fixture-default", profiles: [fixtureModel],
  models: [
    {id: "fixture-default", name: "Fixture Default", efforts: ["low", "high"], defaultEffort: "low",
      options: [{id: "serviceTier", label: "Speed", type: "select", currentValue: "normal",
        options: [{id: "normal", label: "Standard"}, {id: "fast", label: "Fast"}]}]},
    {id: "fixture-second", name: "Fixture Second"},
  ],
};
const providers: ProviderList = {entries: [entry], checkedAt: 123456789,
  addable: [{id: "local", name: "Local OpenAI-compatible", kind: "customEndpoint"}]};
let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  (globalThis as typeof globalThis & {IS_REACT_ACT_ENVIRONMENT: boolean}).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  container.remove();
});

async function render(children: ReactNode) {
  await act(async () => { root.render(<PortalContainerContext value={container}>{children}</PortalContainerContext>); });
}

async function click(element: HTMLButtonElement) {
  await act(async () => { element.click(); });
}

function button(label: string) {
  const found = [...document.querySelectorAll("button")].find((button) => button.textContent?.trim() === label
    || button.getAttribute("aria-label") === label);
  if (!found) throw new Error(`Missing button '${label}'`);
  return found;
}

async function input(element: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set;
  await act(async () => {
    setter?.call(element, value);
    element.dispatchEvent(new Event("input", {bubbles: true}));
  });
}

it("requires confirmation before sharing a Keychain key with Pi", async () => {
  setLanguage("en");
  const provider = "openai";
  const piEntry: ProviderEntry = {
    ...entry, id: provider, family: undefined, kind: "apiKey", name: "OpenAI API key",
    keyOnly: true, keySaved: true, piKeyShare: "available",
  };
  const invoke = vi.fn<ProviderInvoke>(async request => request.type === "providers"
    ? {type: "providers", list: {...providers, entries: [piEntry]}} : {type: "ok"});
  await render(<ProvidersSettings workspace={fixtureWorkspace} invoke={invoke} providerID={provider}/>);
  await click(button("Share…"));
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain("any program running as you");
  expect(invoke.mock.calls.some(([request]) => request.type === "shareKey")).toBe(false);
  await click(button("Share API key"));
  expect(invoke).toHaveBeenCalledWith({type: "shareKey", provider, shared: true});
});

it("searches, chooses and stars models and changes the current model's effort", async () => {
  const invoke = vi.fn<ProviderInvoke>(async (request) => request.type === "providers"
    ? {type: "providers", list: providers} : {type: "ok"});
  const onProviders = vi.fn();
  await render(<ComposerModelPicker workspace={fixtureWorkspace} threadID={threadID} invoke={invoke} onProviders={onProviders}/>);
  expect(onProviders).toHaveBeenCalledWith(providers.entries);
  const trigger = container.querySelector("button")!;
  expect(trigger.textContent).toContain("Fixture Default");
  await click(trigger);
  expect(container.textContent).toContain("Fixture Second");
  const efforts = container.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Reasoning"]')!;
  expect(efforts).not.toBeNull();
  expect(container.querySelectorAll('.provider-picker-speed [role="radio"]')).toHaveLength(2);
  const low = efforts.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')!;
  await act(async () => {
    low.focus();
    low.dispatchEvent(new KeyboardEvent("keydown", {key: "ArrowDown", bubbles: true, cancelable: true}));
  });
  expect(document.activeElement?.textContent).toContain("High");
  await click(button("High"));
  expect(invoke).toHaveBeenCalledWith({type: "chooseModel", provider: "codex", target: {scope: "thread", threadID},
    model: "fixture-default", account: "codex", thinkingLevel: "high"});
  const search = container.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
  await input(search, "no-matching-model-314");
  expect(container.querySelector('[data-slot="combobox-empty"]')?.textContent).toBe("No models found");
  expect(search.hasAttribute("aria-activedescendant")).toBe(false);
  await input(search, "second");
  expect(container.querySelector('[data-slot="combobox-empty"]')).toBeNull();
  expect(container.querySelectorAll(".provider-model-option")).toHaveLength(1);
  await click(button("Add to favorites"));
  expect(invoke).toHaveBeenCalledWith({type: "favoriteModel", provider: "codex", model: "fixture-second", account: "codex"});
  await act(async () => {
    search.dispatchEvent(new KeyboardEvent("keydown", {key: "Enter", bubbles: true, cancelable: true}));
  });
  expect(invoke).toHaveBeenCalledWith({type: "chooseModel", provider: "codex", target: {scope: "thread", threadID},
    model: "fixture-second", account: "codex"});
  await act(async () => {
    search.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", bubbles: true, cancelable: true}));
  });
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

it("keeps one rail button per agent and names the account when an agent has several", async () => {
  const work = "claude:0f8fad5b-d9cb-469f-a165-70867728950e";
  const models = [{id: "fixture-claude", name: "Claude Fixture"}];
  const claude: ProviderEntry = {...entry, id: "claude", family: "claude", name: "Claude", defaultModel: "fixture-claude",
    profiles: [modelSettings("claude", "fixture-claude")], models};
  const second: ProviderEntry = {...claude, id: work, name: "Work", preferences: {displayName: "Work"},
    profiles: [modelSettings(work, "fixture-claude")]};
  const workspace: Workspace = {...fixtureWorkspace, model: modelSettings(work, "fixture-claude"),
    favoriteModels: [{account: "claude", model: "fixture-claude"}]};
  const invoke = vi.fn<ProviderInvoke>(async request => request.type === "providers"
    ? {type: "providers", list: {...providers, entries: [entry, claude, second]}} : {type: "ok"});
  await render(<KeybindingProvider state={{rules: [{key: "mod+e", command: "modelPicker.nextProvider"}]}}>
    <ComposerModelPicker workspace={workspace} threadID={threadID} invoke={invoke}/></KeybindingProvider>);
  const chip = container.querySelector<HTMLButtonElement>(".provider-model-chip")!;
  expect(chip.querySelector(".provider-chip-account")?.textContent).toBe("Work");
  expect(chip.textContent).toBe("WorkFixture");
  await click(chip);
  const rail = () => [...container.querySelectorAll<HTMLButtonElement>(".provider-rail button")];
  const names = () => [...container.querySelectorAll(".provider-model-option-copy")].map(row => row.textContent);
  const account = () => container.querySelector<HTMLElement>('.provider-account-select [data-slot="select-trigger"]');
  expect(rail().map(item => item.getAttribute("aria-label"))).toEqual(["Favorites", "Codex", "Claude"]);
  // Favorites span accounts, so the row says which account it is on.
  expect(names()).toEqual(["Claude FixtureClaude"]);
  expect(account()).toBeNull();

  await click(button("Claude"));
  expect(button("Claude").className).toBe("provider-selected");
  expect(account()?.textContent).toBe("Work");
  expect(names()).toEqual(["Claude Fixture"]);
  await click(container.querySelector<HTMLButtonElement>(".provider-model-option")!);
  expect(invoke).toHaveBeenLastCalledWith({type: "chooseModel", provider: work, target: {scope: "thread", threadID},
    model: "fixture-claude", account: work});

  const search = container.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
  const next = () => act(async () => {
    search.dispatchEvent(new KeyboardEvent("keydown", {key: "e", metaKey: true, bubbles: true, cancelable: true}));
  });
  await next();
  expect(button("Favorites").className).toBe("provider-selected");
  await next();
  await next();
  expect(button("Claude").className).toBe("provider-selected");
  expect(account()?.textContent).toBe("Work");

  await act(async () => { account()!.click(); });
  const other = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent === "Claude")!;
  await act(async () => { other.click(); });
  expect(account()?.textContent).toBe("Claude");
  expect(document.activeElement).toBe(search);
  expect(button("Claude").className).toBe("provider-selected");
  await click(container.querySelector<HTMLButtonElement>(".provider-model-option")!);
  expect(invoke).toHaveBeenLastCalledWith({type: "chooseModel", provider: "claude", target: {scope: "thread", threadID},
    model: "fixture-claude", account: "claude"});

  await input(search, "work");
  expect(container.querySelector(".provider-rail")).toBeNull();
  expect(account()).toBeNull();
  expect(names()).toEqual(["Claude FixtureWork"]);
});

it("shows Google's initial in the provider rail and opens its models", async () => {
  const google: ProviderEntry = {
    id: "pi-key:google", name: "Google (API key)", kind: "apiKey", enabled: true, preferences: {},
    status: "ready", signedIn: true, defaultModel: "gemini", profiles: [modelSettings("pi-key:google", "gemini")],
    models: [{id: "gemini", name: "Gemini"}],
  };
  const invoke = vi.fn<ProviderInvoke>(async request => request.type === "providers"
    ? {type: "providers", list: {...providers, entries: [entry, google]}} : {type: "ok"});
  await render(<>
    <style>{readFileSync(join(import.meta.dirname, "providers.css"), "utf8")}</style>
    <ComposerModelPicker workspace={fixtureWorkspace} threadID={threadID} invoke={invoke}/>
  </>);
  await click(container.querySelector<HTMLButtonElement>(".provider-model-chip")!);
  const tab = button(google.name);
  const initial = tab.querySelector(".provider-mark-initial")!;
  expect(initial.textContent).toBe("G");
  expect(getComputedStyle(initial).display).toBe("inline-grid");
  await click(tab);
  expect(container.querySelector(".provider-model-option")?.textContent).toContain("Gemini");
});

it("honors remapped model and provider shortcuts inside the picker", async () => {
  const local: ProviderEntry = {
    id: "local", name: "Local", kind: "customEndpoint", enabled: true,
    preferences: {}, status: "ready", signedIn: true, defaultModel: "fixture-local", profiles: [modelSettings("local", "fixture-local")],
    models: [{ id: "fixture-local", name: "Fixture Local" }],
  };
  const invoke = vi.fn<ProviderInvoke>(async request => request.type === "providers"
    ? { type: "providers", list: { ...providers, entries: [entry, local] } } : { type: "ok" });
  const parentKey = vi.fn();
  await render(<div role="dialog" aria-modal="true" onKeyDown={event => parentKey(event.key)}>
    <KeybindingProvider state={{ rules: [
    { key: "mod+8", command: "modelPicker.jump.2" },
    { key: "mod+e", command: "modelPicker.nextProvider" },
    ] }}><ComposerModelPicker workspace={fixtureWorkspace} threadID={threadID} invoke={invoke}/></KeybindingProvider>
  </div>);
  await click(container.querySelector("button")!);
  const search = container.querySelector<HTMLInputElement>('input[aria-label="Search models"]')!;
  const press = (key: string, extra?: KeyboardEventInit) => act(async () => {
    search.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true, ...extra }));
  });
  await press("2");
  await press("8", { isComposing: true });
  expect(invoke.mock.calls.some(([request]) => request.type === "chooseModel")).toBe(false);
  expect(container.querySelector('.provider-model-option[title="fixture-second"] kbd')?.textContent).toBe("⌘8");
  await press("8");
  expect(invoke).toHaveBeenLastCalledWith({ type: "chooseModel", provider: "codex", target: {scope: "thread", threadID},
    model: "fixture-second", account: "codex" });
  // A rule separates the agents from Pi's accounts.
  expect([...container.querySelectorAll(".provider-rail button")].map(item => item.className))
    .toEqual(["", "provider-selected", "provider-rail-group"]);
  await press("e");
  expect(container.querySelector('.provider-model-option[title="fixture-local"]')).not.toBeNull();
  await press("Escape", { metaKey: false });
  expect(parentKey).not.toHaveBeenCalledWith("Escape");
  expect(container.querySelector(".provider-model-popup")).toBeNull();
});

it("opens project permission settings and keeps delegated options below granted access", async () => {
  const workspace = structuredClone(fixtureWorkspace);
  workspace.projects[0]!.toolPermissions = {codex: "fullAccess"};
  const invoke = vi.fn<ProviderInvoke>(async () => ({type: "ok"}));
  const open = vi.fn();
  const props = {workspace, threadID, invoke, onOpenSettings: open};
  await render(<ComposerPermissions {...props}/>);
  await click(container.querySelector("button")!);
  await click(button("Open settings"));
  expect(open).toHaveBeenCalledWith("project", "codex");

  workspace.projects[0]!.conversations[0]!.delegatedPermission = "autoAcceptEdits";
  await render(<ComposerPermissions {...props}/>);
  await click(container.querySelector("button")!);
  expect(container.querySelector('[role="menuitemradio"][aria-checked="true"]')).not.toBeNull();
  expect(container.querySelector('button[aria-label="Full access"]')).toBeNull();
  expect(container.querySelector('button[aria-label="Automatic review"]')).toBeNull();
  await click(button("Supervised"));
  expect(invoke).toHaveBeenCalledWith({type: "delegatedPermission", threadID, permission: "supervised"});
});

it("keeps xhigh and max distinct on the model chip and in the effort menu", async () => {
  const workspace = {...fixtureWorkspace, model: {...fixtureModel, thinkingLevel: "xhigh" as const}};
  const models = [{id: fixtureModel.model, name: "Fixture", efforts: ["high", "xhigh", "max"]}];
  const invoke = vi.fn<ProviderInvoke>(async request => request.type === "providers"
    ? {type: "providers", list: {...providers, entries: [{...entry, models}]}} : {type: "ok"});
  await render(<ComposerModelPicker workspace={workspace} threadID={threadID} invoke={invoke}/>);
  const chip = container.querySelector<HTMLButtonElement>(".provider-model-chip")!;
  expect(chip.textContent).toBe("Fixture xhigh");
  await click(chip);
  expect(button("xhigh").getAttribute("aria-checked")).toBe("true");
  await click(button("max"));
  expect(invoke).toHaveBeenCalledWith(expect.objectContaining({type: "chooseModel", thinkingLevel: "max"}));
});

it("keeps the provider row selection surface transparent and separate from the enable switch", async () => {
  const claude: ProviderEntry = {...entry, id: "claude", family: "claude", name: "Claude", version: "2.1.0",
    authLabel: "Team", profiles: [modelSettings("claude", "sonnet")]};
  const invoke = vi.fn<ProviderInvoke>(async request => request.type === "providers"
    ? {type: "providers", list: {...providers, entries: [entry, claude]}} : {type: "ok"});
  await render(<ProvidersSettings workspace={fixtureWorkspace} invoke={invoke} />);
  const select = button("Select Claude");
  expect(select.dataset.slot).toBe("provider-row-trigger");
  expect(select.classList.contains("bg-transparent")).toBe(true);
  expect(select.parentElement?.textContent).toContain("Team");
  await click(select);
  expect(select.getAttribute("aria-pressed")).toBe("true");
  expect(invoke).not.toHaveBeenCalledWith(expect.objectContaining({type: "providerPreferences"}));
  await act(async () => container.querySelector<HTMLElement>('[role="switch"][aria-label="Enable Codex"]')!.click());
  expect(invoke).toHaveBeenCalledWith({type: "providerPreferences", provider: "codex", patch: {enabled: false}});
  expect(select.getAttribute("aria-pressed")).toBe("true");
});

it("shows provider setup for a selected row and adds a provider through the catalog", async () => {
  const workspace = structuredClone(fixtureWorkspace);
  let current = providers;
  const invoke = vi.fn<ProviderInvoke>(async (request) => {
    if (request.type === "providers") return {type: "providers", list: current};
    if (request.type === "addProvider") {
      current = {
        ...providers,
        entries: [...providers.entries, {
          id: "local", name: "Local OpenAI-compatible", kind: "customEndpoint", enabled: true,
          preferences: {}, status: "ready", signedIn: true, defaultModel: "smollm2:135m",
          profiles: [modelSettings("local", "smollm2:135m")], models: [],
        }],
        addable: [],
      };
      return {type: "ok", provider: request.provider};
    }
    return {type: "ok"};
  });
  const props: ProvidersSettingsProps = {workspace, invoke};
  await render(<ProvidersSettings {...props}/>);
  expect(container.querySelector('[role=combobox][aria-label="Base permission"]')).not.toBeNull();
  await click(button("Add provider"));
  await click(button("Local OpenAI-compatible"));
  expect(invoke).toHaveBeenCalledWith({type: "addProvider", provider: "local"});
  expect(container.querySelector('input[aria-label="Base URL"]')).not.toBeNull();
  expect(container.querySelector('[role="switch"][aria-label="Model supports coding tools"]')).not.toBeNull();
});

it("filters the provider table, cancels drafts, and keeps model actions in their groups", async () => {
  const models = [...entry.models, ...Array.from({length: 7}, (_, n) => ({id: "extra-" + n, name: "Extra " + n}))];
  const catalog = {...entry, models, preferences: {customModels: ["custom"], hiddenModels: ["extra-0"]}};
  const workspace = {...fixtureWorkspace, favoriteModels: [{account: "codex", model: "fixture-second"}]};
  const invoke = vi.fn<ProviderInvoke>(async request => request.type === "providers"
    ? {type: "providers", list: {...providers, entries: [catalog]}} : {type: "ok"});
  await render(<ProvidersSettings workspace={workspace} invoke={invoke} />);
  const slugs = () => Array.from(container.querySelectorAll("[data-model-slug]"), el => el.getAttribute("data-model-slug"));
  expect(slugs().slice(0, 2)).toEqual(["fixture-second", "fixture-default"]);
  expect(slugs().slice(-2)).toEqual(["custom", "extra-0"]);
  expect(button("Move Fixture Second down").disabled).toBe(true);
  expect(button("Move Fixture Default up").disabled).toBe(true);
  expect(container.querySelector('[role="switch"][aria-label="Show custom in the model picker"]')?.hasAttribute("data-disabled")).toBe(true);
  expect(container.querySelector('[data-model-slug="fixture-default"]')?.textContent).toContain("Fast mode");
  const filter = container.querySelector<HTMLInputElement>('input[aria-label="Filter models"]')!;
  await input(filter, "fixture-de");
  expect(slugs()).toEqual(["fixture-default"]);
  expect(container.querySelector('[aria-label="Move Fixture Default down"]')).toBeNull();
  const escape = async (el: HTMLInputElement) => act(async () => {
    el.dispatchEvent(new KeyboardEvent("keydown", {key: "Escape", bubbles: true}));
  });
  await escape(filter);
  expect(slugs()).toHaveLength(10);
  await click(button("Add custom model"));
  const draft = container.querySelector<HTMLInputElement>('input[aria-label="Model ID"]')!;
  await input(draft, "unused");
  await escape(draft);
  expect(draft.isConnected).toBe(false);
  expect(invoke).not.toHaveBeenCalledWith(expect.objectContaining({type: "customModel"}));
  await click(button("Disable all"));
  expect(invoke).toHaveBeenCalledWith({type: "hideAllModels", provider: "codex", hidden: true});
});

it("switches Usage from local totals to subscription limits", async () => {
  const invoke = vi.fn<ProviderInvoke>(async (request) => request.type === "providerLimits"
    ? {type: "providerLimits", limits: [{provider: "codex", name: "Codex", plan: "pro", checkedAt: 0,
      windows: [{id: "weekly", kind: "weekly", usedPercent: 25}]}]}
    : {type: "providerUsage", usage: [{provider: "codex", model: "fixture-default", projectID, timestamp: Date.now(),
      tokens: 125, cost: 0.002}]});
  await render(<UsageSettings workspace={fixtureWorkspace} invoke={invoke}/>);
  expect(container.textContent).toContain("125");
  await click(button("Cost"));
  expect(container.textContent).toContain("$0.002");
  await click(button("Limits"));
  expect(invoke).toHaveBeenLastCalledWith({type: "providerLimits", refresh: false});
  expect(container.textContent).toContain("Codex · Pro");
  expect(container.textContent).toContain("75% left");
});

it("uses remapped shortcut metrics and period in Usage without stealing input", async () => {
  const invoke = vi.fn<ProviderInvoke>(async request => request.type === "providerLimits"
    ? { type: "providerLimits", limits: [] } : { type: "providerUsage", usage: [] });
  const onDismiss = vi.fn();
  await render(<KeybindingProvider state={{ rules: [
    { key: "x", command: "usage.limits", when: "usagePageOpen" },
    { key: "mod+alt+7", command: "usage.period.week", when: "usagePageOpen" },
  ] }}><UsageSettings workspace={fixtureWorkspace} invoke={invoke} onDismiss={onDismiss} /></KeybindingProvider>);
  const trigger = button("Tokens");
  const press = (target: HTMLElement, key: string, extra?: KeyboardEventInit) => act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra }));
  });
  await press(trigger, "l");
  const period = container.querySelector<HTMLButtonElement>('[role=combobox][aria-label="Period"]')!;
  await press(period, "x");
  expect(button("Tokens").getAttribute("aria-pressed")).toBe("true");
  await press(trigger, "7", { metaKey: true, altKey: true, code: "Digit7" });
  expect(period.textContent).toContain("7 days");
  await press(trigger, "x");
  expect(invoke).toHaveBeenLastCalledWith({ type: "providerLimits", refresh: false });
  await press(trigger, "u", { metaKey: true });
  expect(onDismiss).toHaveBeenCalledOnce();
});

it("shows current limits in the sidebar and composer and keeps their disclosure preference", async () => {
  localStorage.clear();
  const invoke = vi.fn<ProviderInvoke>(async () => ({
    type: "providerLimits", limits: [{provider: "codex", name: "Codex", checkedAt: Date.now(),
      windows: [{id: "weekly", kind: "weekly", usedPercent: 92}]}],
  }));
  await render(<SidebarProviderLimits invoke={invoke} sidebarLimits=""/>);
  await click(button("Provider limits"));
  expect(container.textContent).toContain("Week8%");
  expect(container.textContent).not.toContain("8% left");
  invoke.mockClear();
  await render(<ComposerProviderLimits provider="codex" invoke={invoke}/>);
  // The closed tab reads the limits too and shows what is left of each window.
  expect(invoke).toHaveBeenCalledWith({type: "providerLimits", refresh: false});
  expect(button("Limits").textContent).toBe("Week 8%");
  expect(container.textContent).not.toContain("8% left");
  await click(button("Limits"));
  expect(container.textContent).toContain("8% left");
  await render(null);
  await render(<ComposerProviderLimits provider="codex" invoke={invoke}/>);
  expect(container.textContent).toContain("8% left");
  localStorage.clear();
});

it("counts down the cached retry deadline without sending more requests", async () => {
  vi.useFakeTimers();
  try {
    localStorage.clear();
    const limit = {provider: "codex", name: "Codex", error: "rate_limited" as const, windows: [],
      checkedAt: Date.now() - 1500, retryAfter: 4};
    const invoke = vi.fn<ProviderInvoke>(async () => ({type: "providerLimits", limits: [limit]}));
    setLanguage("ja");
    await render(<ComposerProviderLimits provider="codex" invoke={invoke}/>);
    await click(button("利用制限"));
    expect(container.textContent).toContain("あと3秒で再試行できます。");
    await act(async () => { vi.advanceTimersByTime(500); });
    expect(container.textContent).toContain("あと2秒で再試行できます。");
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(container.textContent).toContain("利用制限を再取得できます。");
    expect(invoke).toHaveBeenCalledOnce();

    setLanguage("en");
    invoke.mockResolvedValue({type: "providerLimits", limits: [{...limit, retryAt: Date.now() + 2000}]});
    await render(<SidebarProviderLimits invoke={invoke} sidebarLimits=""/>);
    await click(button("Provider limits"));
    expect(container.textContent).toContain("Try again in 2 seconds.");
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(container.textContent).toContain("Try again in 1 second.");
  } finally {
    vi.useRealTimers();
    localStorage.clear();
    setLanguage("en");
  }
});

it("separates the provider mark and the two remaining-limit arcs, including missing and exhausted windows", async () => {
  const invoke = vi.fn<ProviderInvoke>(async () => ({type: "providerLimits", limits: [
    {provider: "claude", name: "Claude", checkedAt: 0, windows: [
      {id: "special", kind: "session", model: "sonnet", usedPercent: 2},
      {id: "5h", kind: "session", usedPercent: 36},
      {id: "month", kind: "monthly", usedPercent: 21},
      {id: "week", kind: "weekly", usedPercent: 92},
    ]},
    {provider: "codex", name: "Codex", checkedAt: 0, windows: [{id: "other", kind: "other", usedPercent: 100}]},
  ]}));
  await render(<SidebarProviderLimits invoke={invoke} sidebarLimits="" preferences={{claude: {accentColor: "#9966dd"}}}/>);
  const [claude, codex] = container.querySelectorAll(".provider-limit-ring");
  expect([...claude!.querySelectorAll("svg")].map(svg => svg.getAttribute("width"))).toEqual(["22", "6"]);
  const arcs = [...claude!.querySelectorAll("circle[pathLength]")];
  expect(arcs.map(arc => [arc.getAttribute("r"), arc.getAttribute("stroke-dasharray"), arc.getAttribute("stroke")]))
    .toEqual([["10", "64 100", "#9966dd"], ["5.5", "8 100", "var(--destructive)"]]);
  expect(codex!.querySelectorAll("circle")).toHaveLength(2);
  expect(codex!.querySelector('circle[r="10"]')?.hasAttribute("stroke-dasharray")).toBe(true);
  expect(codex!.querySelector('circle[r="5.5"]')?.hasAttribute("stroke-dasharray")).toBe(false);
});

it("lists each window with its share left and time to reset, and keeps the other actions in the context menu", async () => {
  const resetsAt = new Date(Date.now() + (2 * 60 + 5) * 60_000 + 30_000).toISOString();
  const invoke = vi.fn<ProviderInvoke>(async () => ({type: "providerLimits", limits: [
    {provider: "claude", name: "Claude", plan: "max", checkedAt: Date.now(), windows: [
      {id: "5h", kind: "session", usedPercent: 28, windowMinutes: 300, resetsAt},
      {id: "week", kind: "weekly", usedPercent: 59},
      {id: "opus", kind: "weekly", model: "Opus", usedPercent: 95, resetsAt: new Date(Date.now() - 60_000).toISOString()},
    ]},
    {provider: "codex", name: "Codex", checkedAt: Date.now(), error: "sign_in_again", windows: []},
  ]}));
  const onChooseLimits = vi.fn();
  const onOpenUsage = vi.fn();
  await render(<SidebarProviderLimits invoke={invoke} sidebarLimits="" onChooseLimits={onChooseLimits} onOpenUsage={onOpenUsage}/>);
  const row = container.querySelector<HTMLButtonElement>(".provider-sidebar-limits")!;
  await click(row);
  const popup = container.querySelector<HTMLElement>('[data-slot="popover-popup"]')!;
  expect([...popup.querySelectorAll("h3")].map(title => title.textContent)).toEqual(["Claude · Max", "Codex"]);
  expect([...popup.querySelectorAll("section:first-child > div")].map(line => [...line.querySelectorAll("span")].map(part => part.textContent)))
    .toEqual([["5h", "72%", "2h 5m to reset"], ["Week", "41%"], ["Week · Opus", "5%", "Resets momentarily"]]);
  expect(popup.querySelector('circle[stroke="var(--destructive)"]')?.getAttribute("stroke-dasharray")).toBe("5 100");
  expect(popup.textContent).toContain("Sign in again to see limits.");
  // The bars, pace marks and buttons stay on the Usage page.
  expect(popup.querySelector("button, [role=img]")).toBeNull();

  await act(async () => { row.dispatchEvent(new MouseEvent("contextmenu", {bubbles: true, cancelable: true, clientX: 8, clientY: 8})); });
  expect(container.querySelector('[data-slot="popover-popup"]')).toBeNull();
  const entries = () => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  expect(entries().map(entry => entry.textContent)).toEqual(["Choose limits…", "Open Usage"]);
  await click(entries()[0]!);
  expect(onChooseLimits).toHaveBeenCalledOnce();
  expect(entries()).toEqual([]);
  expect(onOpenUsage).not.toHaveBeenCalled();
});

it("shows the persisted sidebar selection and changes it in Appearance", async () => {
  const invoke = vi.fn<ProviderInvoke>(async () => ({type: "providerLimits", limits: [
    {provider: "codex", name: "Codex", checkedAt: Date.now(), windows: []},
    {provider: "claude", name: "Claude", checkedAt: Date.now(), windows: []},
  ]}));
  await render(<SidebarProviderLimits invoke={invoke} sidebarLimits="claude/weekly,pi:anthropic"/>);
  expect([...container.querySelectorAll(".provider-limit-ring")].map(ring => ring.getAttribute("title"))).toEqual(["Claude"]);

  const save = vi.fn(async () => true);
  await render(<Appearance device={{...defaultDeviceSettings, sidebarLimits: "claude/weekly,pi:anthropic"}} save={save} providerInvoke={invoke}/>);
  await click(container.querySelector<HTMLButtonElement>('#sidebar-limits button[aria-haspopup="menu"]')!);
  const selection = document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]');
  expect([...selection].map(item => item.getAttribute("aria-checked"))).toEqual(["false", "true"]);
  await act(async () => { selection[0]?.click(); });
  expect(save).toHaveBeenCalledWith({sidebarLimits: "claude,codex,pi:anthropic"});

  invoke.mockClear();
  await render(<SidebarProviderLimits invoke={invoke} sidebarLimits="-"/>);
  expect(container.querySelector(".provider-sidebar-limits")).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
});

it("groups the provider list under Agents and Pi headings, as in Swift", async () => {
  setLanguage("en");
  const claude: ProviderEntry = {...entry, id: "claude", family: "claude", name: "Claude",
    profiles: [modelSettings("claude", "fixture-claude")]};
  const pi: ProviderEntry = {...entry, id: "pi:anthropic", family: undefined, name: "Anthropic Pi", kind: "piSignIn",
    profiles: [modelSettings("pi:anthropic", "fixture-pi")]};
  const local: ProviderEntry = {...entry, id: "local", family: undefined, name: "Local", kind: "customEndpoint",
    profiles: [modelSettings("local", "fixture-local")]};
  // Interleaved on purpose: the list itself puts each group under its heading.
  const invoke = vi.fn<ProviderInvoke>(async request => request.type === "providers"
    ? {type: "providers", list: {...providers, entries: [pi, entry, local, claude]}} : {type: "ok"});
  await render(<ProvidersSettings workspace={fixtureWorkspace} invoke={invoke}/>);
  const groups = () => [...container.querySelectorAll("[data-provider-group]")];
  const headings = () => groups().map(group => group.querySelector("h3")?.textContent);
  const selects = (group: Element) => [...group.querySelectorAll('[data-slot="provider-row-trigger"]')]
    .map(row => row.getAttribute("aria-label"));
  expect(groups().map(group => group.getAttribute("data-provider-group"))).toEqual(["agents", "pi"]);
  expect(headings()).toEqual(["Agents", "Pi"]);
  expect(selects(groups()[0]!)).toEqual(["Select Codex", "Select Claude"]);
  expect(selects(groups()[1]!)).toEqual(["Select Anthropic Pi", "Select Local"]);
  const addProvider = [...container.querySelectorAll("button")].find(item => item.textContent?.trim() === "Add provider")!;
  expect(groups()[1]!.compareDocumentPosition(addProvider) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  setLanguage("ja");
  await render(<ProvidersSettings workspace={fixtureWorkspace} invoke={invoke}/>);
  expect(headings()).toEqual(["エージェント", "Pi"]);
  setLanguage("en");
});
