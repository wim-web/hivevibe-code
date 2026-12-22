import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { FileAuthStorageBackend } from "./pi-auth.ts";
import { piProviderConfig } from "./pi-provider-config.ts";
import { findPiKeychainReference, isPiKeychainReference, piKeychainCommand } from "./pi-key-reference.ts";

type ShareStatus = "ok" | "occupied" | "unavailable";
const maximumSize = 12 * 1024 * 1024;

async function editReference(request: Record<string, unknown>, directory: string): Promise<ShareStatus> {
  const { type, action, provider, service, account } = request;
  const command = piKeychainCommand(service, account);
  if (type !== "piKeyShare" || !command || typeof account !== "string" ||
      (action !== "share" && action !== "unshare")) return "unavailable";

  const id = account.replace(/^pi-key:/, "");
  const custom = /^custom-[a-f0-9]{32}$/.test(id);
  if ((!custom && provider !== id) || (action === "share" && typeof provider !== "string")) return "unavailable";
  if (provider !== undefined && (typeof provider !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(provider) ||
      Object.hasOwn(Object.prototype, provider))) return "unavailable";

  if (custom && action === "share") {
    const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
    const all = new Map(builtinProviders().map(provider => [provider.id, provider]));
    const mapping = await piProviderConfig(id => all.get(id));
    if (mapping.customProviderIds.get(id) !== provider) return "unavailable";
  }

  const path = join(directory, "auth.json");
  const file = await stat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (file && (!file.isFile() || file.size > maximumSize)) return "unavailable";
  if (!file && action === "unshare") return "ok";

  return new FileAuthStorageBackend(path).withLockAsync<ShareStatus>((current) => {
    if (current && Buffer.byteLength(current) > maximumSize) return { result: "unavailable" };
    const data: unknown = JSON.parse(current?.replace(/^\uFEFF/, "") || "{}");
    if (!data || typeof data !== "object" || Array.isArray(data)) return { result: "unavailable" };
    const credentials = data as Record<string, unknown>;
    // A changed custom endpoint may leave only the old Keychain account to identify its reference.
    const target = provider ?? findPiKeychainReference(credentials, command);
    if (!target) return { result: "ok" };
    const record = Object.hasOwn(credentials, target) ? credentials[target] : undefined;
    const owned = isPiKeychainReference(record, command);
    if (action === "share") {
      if (owned) return { result: "ok" };
      if (record !== undefined) return { result: "occupied" };
      return { result: "ok", next: JSON.stringify({ ...credentials, [target]: { type: "api_key", key: command } }, null, 2) };
    }
    if (!owned) return { result: "ok" };
    delete credentials[target];
    return { result: "ok", next: JSON.stringify(credentials, null, 2) };
  });
}

async function main() {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const directory = process.env.HVC_LOGIN_DIR;
  let status: ShareStatus = "unavailable";
  for await (const line of input) {
    input.close();
    try {
      if (directory && isAbsolute(directory) && line.length <= 8192) {
        status = await editReference(JSON.parse(line), directory);
      }
    } catch {}
    break;
  }
  process.stdout.write(JSON.stringify({ type: "piKeyShare", status }) + "\n");
}

await main();
