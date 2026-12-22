import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { ModelSettings } from "../domain";
import { type CatalogProvider, thinkingLevel } from "./contract";
import { defaultModelID, modelSettings } from "./model";
import { keychainService } from "../keychain/protocol";

export { keychainService };
export const serverPasswordAccount = (provider: string) => provider + ".server-password";

export interface CredentialVault {
  service?: string;
  exists(account: string): Promise<boolean>;
  get(account: string): Promise<string | undefined>;
  set(account: string, value: string): Promise<void>;
  remove(account: string): Promise<void>;
}

export function keyringVault(service = keychainService, packaged = false): CredentialVault {
  async function exists(account: string) {
    const { keychainItemExists } = await import("./keychainPresence");
    return keychainItemExists(service, account);
  }
  if (packaged) {
    const client = () => import("../keychain/client");
    return {
      service, exists,
      async get(account) { return (await client()).requestKeychain({op: "get", service, account}); },
      async set(account, value) { await (await client()).requestKeychain({op: "set", service, account, value}); },
      async remove(account) { await (await client()).requestKeychain({op: "remove", service, account}); },
    };
  }
  // Import on first access so discovery on accounts with CLI sign-ins never loads the Keychain backend.
  const entry = async (account: string) => new (await import("@napi-rs/keyring")).AsyncEntry(service, account);
  return {
    service, exists,
    async get(account) { return (await entry(account)).getPassword(); },
    async set(account, value) { await (await entry(account)).setPassword(value); },
    async remove(account) { await (await entry(account)).deleteCredential(); },
  };
}

export async function canonicalPath(path: string): Promise<string> {
  const absolute = resolve(path);
  try { return await realpath(absolute); } catch (error) {
    const parent = dirname(absolute);
    if (parent !== absolute && (error as NodeJS.ErrnoException).code === "ENOENT") {
      return join(await canonicalPath(parent), basename(absolute));
    }
    return absolute;
  }
}

export function expandHome(path: string, home: string): string {
  return path === "~" ? home : path.startsWith("~/") ? join(home, path.slice(2)) : path;
}

export function piLoginDirectory(env: NodeJS.ProcessEnv): string {
  const home = env.HOME || homedir();
  return resolve(expandHome(env.PI_CODING_AGENT_DIR || join(home, ".pi/agent"), home));
}

export async function readJSON(path: string, maximumSize = 12 * 1024 * 1024): Promise<unknown> {
  try {
    const info = await stat(path);
    if (info.isFile() && info.size <= maximumSize) return JSON.parse((await readFile(path, "utf8")).replace(/^\uFEFF/, ""));
  } catch {}
}

const loginRecord = z.object({type: z.literal("oauth"), accountId: z.string().optional()});
const loginDefaults = z.object({defaultProvider: z.string().optional(), defaultModel: z.string().optional(),
  defaultThinkingLevel: thinkingLevel.optional().catch(undefined)});
const knownOrder = ["anthropic", "openai", "openai-codex", "github-copilot"];

export async function savedPiAuth(directory: string, catalog: Map<string, CatalogProvider>) {
  const path = await canonicalPath(directory);
  const [rawAuth, rawDefaults] = await Promise.all([readJSON(join(path, "auth.json")), readJSON(join(path, "settings.json"))]);
  const auth = z.record(z.string(), z.unknown()).safeParse(rawAuth).data ?? {};
  const defaults = loginDefaults.safeParse(rawDefaults).data;
  const ids = [...knownOrder, ...Object.keys(auth).filter((id) => !knownOrder.includes(id)).sort()];
  const profiles: ModelSettings[] = [];
  for (const id of ids) {
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) continue;
    const login = loginRecord.safeParse(auth[id]).data;
    if (!login) continue;
    const provider = "pi:" + id;
    const preferred = id === defaults?.defaultProvider;
    const slug = (preferred && defaults.defaultModel?.trim()) || defaultModelID(provider, catalog.get(id));
    const profile = {
      ...modelSettings(provider, slug), thinkingLevel: defaults?.defaultThinkingLevel,
      piLoginProfile: createHash("sha256").update(path + "\0" + (login.accountId ?? "")).digest("hex"),
    };
    if (preferred) profiles.unshift(profile);
    else profiles.push(profile);
  }
  return {auth, profiles};
}
