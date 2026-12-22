export function piKeychainCommand(service: unknown, account: unknown): string | undefined {
  if (typeof service !== "string" || !/^dev\.hivevibe\.code\.model-key(?:\.[a-f0-9]{64})?$/.test(service) ||
      typeof account !== "string" || !/^(?:openai|anthropic|pi-key:[a-z0-9][a-z0-9-]{0,63})$/.test(account)) return;
  return `!/usr/bin/security find-generic-password -s ${service} -a ${account} -w`;
}

export function isPiKeychainReference(value: unknown, command: string): boolean {
  if (!value || typeof value !== "object") return false;
  const { type, key } = value as Record<string, unknown>;
  return type === "api_key" && key === command && Object.keys(value).length === 2;
}

export function findPiKeychainReference(auth: Record<string, unknown>, command: string): string | undefined {
  const matches = Object.keys(auth).filter(provider => isPiKeychainReference(auth[provider], command));
  if (matches.length === 1) return matches[0];
}
