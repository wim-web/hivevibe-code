export function sidebarLimitProviders(stored = ""): string[] | undefined {
  if (!stored) return undefined;
  if (stored === "-") return [];
  return stored.split(",").flatMap(entry => {
    const provider = entry.split("/")[0];
    return provider ? [provider] : [];
  });
}

export function setSidebarLimitProvider(stored: string, knownProviders: string[], provider: string, visible: boolean): string {
  const selected = new Set(sidebarLimitProviders(stored) ?? knownProviders);
  if (visible) selected.add(provider);
  else selected.delete(provider);
  return selected.size ? [...selected].sort().join(",") : "-";
}
