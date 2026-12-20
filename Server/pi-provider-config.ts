import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import type { Provider } from "@earendil-works/pi-ai";
import type { ModelConfig, ModelsJsonProvider } from "./node_modules/@earendil-works/pi-coding-agent/dist/core/model-config.js";

// Pi 1.6.1 keeps its JSONC parser and provider composer inside the SDK. Give the
// composer only model settings. The live runtime must never resolve file credentials or commands.
type Compose = (id: string, base: Provider | undefined, config: Pick<ModelConfig, "getProvider">) => Provider;

function customEndpoint(value?: string) {
  const url = value && URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash) return;
  if (url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) return url;
}

function configuredProvider(id: string, definition: ModelsJsonProvider, base: Provider | undefined, compose: Compose) {
  const { api, compat, authHeader, models, modelOverrides } = definition;
  if (definition.oauth) return;
  let providerID = id;
  let name = base?.name;
  let baseUrl: string | undefined;
  if (base) {
    if (definition.baseUrl && !base.getModels().some(model => model.baseUrl === definition.baseUrl)) return;
    if (!models?.length && !modelOverrides && !compat) return base;
  } else {
    const endpoint = customEndpoint(definition.baseUrl);
    if (!endpoint || !models?.length) return;
    baseUrl = endpoint.href;
    name = `${definition.name ?? id} (${endpoint.host})`;
    // A changed endpoint gets a different Keychain account, even for a stale picker or open thread.
    providerID = "custom-" + createHash("sha256").update(id + "\0" + baseUrl).digest("hex").slice(0, 32);
  }

  const config: ModelsJsonProvider = {
    name, baseUrl, api, compat, authHeader: !base && authHeader,
    models: models?.map(({ headers, ...model }) => model),
    modelOverrides: modelOverrides && Object.fromEntries(Object.entries(modelOverrides)
      .map(([key, { headers, ...model }]) => [key, model])),
  };
  const provider = compose(providerID, base, { getProvider: () => config });
  const destination = (model: { api: string; baseUrl: string }) => model.api + "\0" + model.baseUrl;
  const defaults = base && new Set(base.getModels().map(destination));
  for (const model of provider.getModels()) {
    if (defaults) {
      // Preserve the protocol and destination pairs trusted by the bundled provider.
      if (!defaults.has(destination(model))) return;
    } else if (customEndpoint(model.baseUrl)?.href !== baseUrl ||
        !["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"].includes(model.api)) return;
  }
  return provider;
}

export async function piProviderConfig(builtin: (id: string) => Provider | undefined) {
  const providers = new Map<string, Provider>();
  const directory = process.env.HVC_LOGIN_DIR ?? process.env.HVC_PI_HOME ?? process.env.PI_CODING_AGENT_DIR;
  if (!directory || !isAbsolute(directory)) return { providers };
  const path = join(directory, "models.json");
  const file = await stat(path).catch((error: NodeJS.ErrnoException) => error.code === "ENOENT" ? undefined : null);
  if (file === undefined) return { providers };
  if (!file?.isFile() || file.size > 4 * 1024 * 1024) return { providers, invalid: true };

  const sdk = import.meta.resolve("@earendil-works/pi-coding-agent");
  const { ModelConfig: parser }: { ModelConfig: typeof ModelConfig } =
    await import(new URL("./core/model-config.js", sdk).href);
  const { composeModelProvider }: { composeModelProvider: Compose } =
    await import(new URL("./core/provider-composer.js", sdk).href);
  const config = await parser.load(path);
  let invalid = Boolean(config.getError());
  for (const id of config.getProviderIds()) {
    try {
      const provider = configuredProvider(id, config.getProvider(id)!, builtin(id), composeModelProvider);
      if (provider) providers.set(provider.id, provider);
      else invalid = true;
    } catch {
      // SDK errors can contain file contents. Keep working providers and report only a flag.
      invalid = true;
    }
  }
  return { providers, invalid: invalid || undefined };
}
