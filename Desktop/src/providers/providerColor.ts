// Adapted from T3 Code v0.1.16 (MIT).
// packages/client-runtime/src/state/providerInstanceDisplay.ts
export function normalizeProviderAccentColor(value: string | undefined) {
  const trimmed = value?.trim();
  return trimmed && /^#[0-9a-fA-F]{6}$/u.test(trimmed) ? trimmed : undefined;
}
