import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPiRpc, type PiEvent } from "./pi-rpc.ts";
import { piProviderConfig, readPiConfig, type SafeProviderConfig } from "./pi-provider-config.ts";
import type { AuthInteraction, Credential, OAuthCredential, PiProvider } from "./pi-protocol.ts";

// Each helper talks to the same executable as a conversation, over a private pipe.
// Keep project resources and the user's auth.json out of catalog and login operations.
async function withProviders<T>(
  run: (request: (message: object) => Promise<PiEvent>, dir: string) => Promise<T>,
  { signal = AbortSignal.timeout(20_000), interaction, project = process.cwd() }: {
    signal?: AbortSignal; interaction?: AuthInteraction; project?: string;
  } = {},
) {
  signal.throwIfAborted();
  const dir = mkdtempSync(join(tmpdir(), "hvc-pi-providers-"));
  let pending = Promise.withResolvers<PiEvent>();
  let prompt: { id: number; controller: AbortController } | undefined;
  const abort = () => pending.reject(signal.reason);
  try {
    const rpc = startPiRpc({
      cwd: dir, project, env: { ...process.env, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", PI_TELEMETRY: "0",
        PI_OAUTH_CALLBACK_HOST: "127.0.0.1" },
      args: ["--no-session", "--no-tools", "--no-approve", "--no-extensions", "--no-skills", "--no-mcp",
        "--no-context-files", "--no-themes", "--no-prompt-templates", "--extension", join(import.meta.dirname, "pi-provider-extension.ts")],
      onEvent() {},
      onExit: error => pending.reject(error),
      onBridge(event) {
        switch (event.type) {
          case "notify": return interaction?.notify(event.event);
          case "dismiss":
            if (prompt && prompt.id === event.id) prompt.controller.abort();
            return;
          case "prompt": {
            if (!interaction) throw new Error("Unexpected Pi prompt");
            const controller = new AbortController();
            prompt = { id: event.id, controller };
            void interaction.prompt({ ...event.prompt, signal: controller.signal }).then(value => {
              if (!controller.signal.aborted) rpc.bridge({ type: "answer", id: event.id, value });
            }).catch(error => { if (!controller.signal.aborted) pending.reject(error); });
            return;
          }
          case "error": return pending.reject(new Error(event.error));
          default: pending.resolve(event);
        }
      },
    });
    signal.addEventListener("abort", abort, { once: true });
    const startup = setTimeout(() => pending.reject(new Error("Pi provider extension did not start.")), 15_000);
    try {
      if ((await pending.promise).type !== "ready") throw new Error("Invalid Pi provider response");
      clearTimeout(startup);
      return await run(message => {
        signal.throwIfAborted();
        pending = Promise.withResolvers<PiEvent>();
        rpc.bridge(message);
        return pending.promise;
      }, dir);
    } finally {
      clearTimeout(startup);
      signal.removeEventListener("abort", abort);
      prompt?.controller.abort();
      await rpc.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function readPiProviders({ probe = false, directory, project }: {
  probe?: boolean; directory?: string; project?: string;
} = {}) {
  const input = await readPiConfig(directory);
  return withProviders(async (request, dir) => {
    const ids = [...input.definitions.keys()];
    const read = async (reload: boolean) => {
      const event = await request({ type: "catalog", ids, probe: probe && !reload, reload });
      if (event.type !== "catalog" || !event.providers?.length) throw new Error("Pi catalog unavailable");
      return { providers: new Map<string, PiProvider>(event.providers.map((p: PiProvider) => [p.id, p])), invalid: event.invalid };
    };
    const { providers } = await read(false);
    const { accepted, invalid } = piProviderConfig(input, providers);
    const customProviderIds = new Map<string, string>();
    const modelsConfig: Record<string, SafeProviderConfig> = Object.create(null);
    const result = { providers, modelsConfig, customProviderIds, invalid: invalid || undefined };
    if (!accepted.size) return result;

    // Let the installed CLI apply its own defaults, overrides and compatibility rules.
    const snapshot = Object.fromEntries([...accepted].map(([id, { config }]) =>
      [id, { ...config, ...(!providers.has(id) && { apiKey: "hvc-awaiting-credential" }) }]));
    writeFileSync(join(dir, "models.json"), JSON.stringify({ providers: snapshot }), { flag: "wx", mode: 0o600 });
    const updated = await read(true);
    if (updated.invalid) return { ...result, invalid: true };
    for (const [id, { providerID, config }] of accepted) {
      const provider = updated.providers.get(id);
      const original = providers.get(id);
      // Check the resolved endpoint too, including defaults inferred by Pi.
      if (!provider || provider.models.some(model => original
        ? !original.models.some(base => base.api === model.api && base.baseUrl === model.baseUrl)
        : URL.parse(model.baseUrl)?.href !== config.baseUrl)) {
        result.invalid = true;
        continue;
      }
      modelsConfig[id] = config;
      if (original) original.models = provider.models;
      else {
        customProviderIds.set(providerID, id);
        providers.set(providerID, { ...provider, id: providerID, name: config.name!, apiKey: { name: "API key", keyOnly: true } });
      }
    }
    return result;
  }, { project });
}

export function refreshPiLogin(provider: string, current: OAuthCredential, signal: AbortSignal, project?: string) {
  return withProviders(async request => {
    const event = await request({ type: "refresh", provider, current });
    if (event.credential?.type !== "oauth") throw new Error("Pi login refresh failed");
    return event.credential as OAuthCredential;
  }, { signal, project });
}

export function requestPiLogin(provider: string, auth: "oauth" | "apiKey", interaction: AuthInteraction) {
  return withProviders(async request => {
    const event = await request({ type: "login", provider, auth });
    if (event.type !== "credential") throw new Error("Pi login failed");
    return event.credential as Credential;
  }, { signal: interaction.signal, interaction });
}
