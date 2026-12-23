// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Workspace } from "../domain";
import { UsageSettings } from "./UsageSettings";
import type { ProviderInvoke } from "./contract";

const workspace: Workspace = {
  model: { provider: "codex", model: "fixture", endpoint: "", contextWindow: 8192 },
  projects: [],
};
let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

it("renders Usage with T3 controls and keeps metric refresh requests local", async () => {
  const invoke = vi.fn<ProviderInvoke>(async request => request.type === "providerLimits"
    ? { type: "providerLimits", limits: [] }
    : { type: "providerUsage", usage: [] });
  await act(async () => root.render(<UsageSettings workspace={workspace} invoke={invoke}/>));

  expect(host.querySelector(".hvc-provider-settings.provider-usage")).not.toBeNull();
  const groups = host.querySelectorAll('[data-slot="toggle-group"]');
  expect(groups).toHaveLength(2);
  expect(groups[0]?.querySelectorAll('[data-slot="toggle"]')).toHaveLength(4);
  expect(groups[1]?.querySelectorAll('[data-slot="toggle"]')).toHaveLength(3);
  expect(host.querySelectorAll('[data-slot="select-trigger"]')).toHaveLength(2);
  expect(host.querySelector('[aria-label="Refresh usage"]')).not.toBeNull();
  expect(host.querySelector('[aria-label="Project"]')).not.toBeNull();
  const limits = [...host.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent?.trim() === "Limits");
  expect(limits).toBeDefined();
  await act(async () => limits?.click());
  expect(invoke).toHaveBeenLastCalledWith({ type: "providerLimits", refresh: false });
  expect(host.querySelector('[aria-label="Period"]')).toBeNull();
  expect(host.querySelector('[aria-label="Project"]')).toBeNull();
  const refresh = host.querySelector<HTMLButtonElement>('[aria-label="Refresh limits"]')!;
  await act(async () => refresh.click());
  expect(invoke).toHaveBeenLastCalledWith({ type: "providerLimits", refresh: true });
});
