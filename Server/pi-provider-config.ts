import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { envApiKeyAuth } from "@earendil-works/pi-ai";
import type { Api, Model, ModelCost, Provider } from "@earendil-works/pi-ai";
import { ProviderCompatSchema } from "@earendil-works/pi-ai/providers/compat-schema";
import {
  ModelCostSchema, ModelInputLimitsSchema, ModelInputModalitySchema, ModelPromptCacheSchema, ThinkingLevelMapSchema,
} from "@earendil-works/pi-ai/providers/model-schema";
import { arr, bool, compile, lit, map, num, obj, opt, str, unknown, unsafe } from "@earendil-works/pi-schema";
import type { Static } from "@earendil-works/pi-schema";

const maxFileBytes = 4 * 1024 * 1024;
const identifier = str({ minLength: 1 });
const parameters = map(unknown());
const modelFields = {
  name: opt(identifier),
  reasoning: opt(bool()),
  thinkingLevelMap: opt(ThinkingLevelMapSchema),
  input: opt(arr(ModelInputModalitySchema)),
  inputLimits: opt(ModelInputLimitsSchema),
  promptCache: opt(ModelPromptCacheSchema),
  contextWindow: opt(num({ exclusiveMinimum: 0 })),
  maxTokens: opt(num({ exclusiveMinimum: 0 })),
  samplingParams: opt(parameters),
  samplingParamsByThinkingLevel: opt(obj({
    off: opt(parameters), minimal: opt(parameters), low: opt(parameters), medium: opt(parameters),
    high: opt(parameters), xhigh: opt(parameters), max: opt(parameters),
  })),
  compat: opt(ProviderCompatSchema),
};
const { required: _, ...partialCost } = ModelCostSchema;
const providerSchema = obj({
  name: opt(identifier),
  baseUrl: opt(identifier),
  api: opt(identifier),
  apiKey: opt(identifier),
  oauth: opt(lit("radius")),
  headers: opt(map(str())),
  compat: opt(ProviderCompatSchema),
  authHeader: opt(bool()),
  models: opt(arr(obj({
    ...modelFields, id: identifier, api: opt(identifier), baseUrl: opt(identifier),
    cost: opt(ModelCostSchema), headers: opt(map(str())),
  }))),
  modelOverrides: opt(map(obj({
    ...modelFields, cost: opt(unsafe<Partial<ModelCost>>(partialCost)), headers: opt(map(str())),
  }))),
});
const checkProvider = compile(providerSchema).check;
type ProviderConfig = Static<typeof providerSchema>;

type SafeModel = Omit<NonNullable<ProviderConfig["models"]>[number], "headers">;
type SafeOverride = Omit<NonNullable<ProviderConfig["modelOverrides"]>[string], "headers">;
export type SafeProviderConfig = Omit<ProviderConfig, "apiKey" | "headers" | "oauth" | "models" | "modelOverrides"> & {
  models?: SafeModel[];
  modelOverrides?: Record<string, SafeOverride>;
};

const customApis = new Set(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]);

function customEndpoint(value?: string) {
  const url = value && URL.parse(value);
  if (!url || url.username || url.password || url.search || url.hash) return;
  if (url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) return url;
}

function objectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

// Pi accepts line comments and trailing commas. Both passes preserve quoted strings.
function parseModels(content: string): Record<string, unknown> {
  const withoutComments = content.replace(/^\uFEFF/, "").replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, match =>
    match.startsWith('"') ? match : ""
  );
  const parsed: unknown = JSON.parse(withoutComments.replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail) => tail ?? (match.startsWith('"') ? match : "")));
  if (!objectRecord(parsed) || !objectRecord(parsed.providers)) throw new Error("Invalid Pi models configuration");
  return parsed.providers;
}

async function loadModels(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  if (!file) return {};
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxFileBytes) throw new Error("Invalid Pi models configuration file");
    const buffer = Buffer.allocUnsafe(info.size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length);
      if (!bytesRead) break;
      length += bytesRead;
    }
    if (length !== info.size) throw new Error("Pi models configuration changed while reading");
    return parseModels(buffer.toString("utf8", 0, length));
  } finally {
    await file.close();
  }
}

function mergeCompat(base: Model<Api>["compat"], override: SafeModel["compat"]): Model<Api>["compat"] {
  if (!override) return base;
  const result: Record<string, unknown> = { ...base, ...override };
  const baseFields: Record<string, unknown> = { ...base };
  const overrideFields: Record<string, unknown> = { ...override };
  for (const key of ["openRouterRouting", "vercelGatewayRouting", "chatTemplateKwargs", "chatTemplateArgs"]) {
    const earlier = baseFields[key];
    const later = overrideFields[key];
    if (objectRecord(earlier) || objectRecord(later)) {
      result[key] = { ...objectRecord(earlier) && earlier, ...objectRecord(later) && later };
    }
  }
  return result as Model<Api>["compat"];
}

function overrideModel(model: Model<Api>, override: SafeOverride): Model<Api> {
  const { thinkingLevelMap, cost, inputLimits, promptCache, samplingParams, samplingParamsByThinkingLevel, compat, ...fields } = override;
  const byLevel = { ...model.samplingParamsByThinkingLevel };
  for (const level of ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const) {
    const params = samplingParamsByThinkingLevel?.[level];
    if (params) byLevel[level] = { ...byLevel[level], ...params };
  }
  return {
    ...model, ...fields,
    thinkingLevelMap: thinkingLevelMap ? { ...model.thinkingLevelMap, ...thinkingLevelMap } : model.thinkingLevelMap,
    cost: cost ? { ...model.cost, ...cost } : model.cost,
    inputLimits: inputLimits ? {
      ...model.inputLimits, ...inputLimits,
      images: inputLimits.images ? {
        ...model.inputLimits?.images, ...inputLimits.images,
        resize: inputLimits.images.resize ? { ...model.inputLimits?.images?.resize, ...inputLimits.images.resize } : model.inputLimits?.images?.resize,
      } : model.inputLimits?.images,
    } : model.inputLimits,
    promptCache: promptCache ? { ...model.promptCache, ...promptCache } : model.promptCache,
    samplingParams: samplingParams ? { ...model.samplingParams, ...samplingParams } : model.samplingParams,
    samplingParamsByThinkingLevel: samplingParamsByThinkingLevel ? byLevel : model.samplingParamsByThinkingLevel,
    compat: mergeCompat(model.compat, compat),
  };
}

type CatalogProvider = Pick<Provider, "id" | "name" | "auth" | "getModels">;

function configuredProvider(id: string, definition: ProviderConfig, base: Provider | undefined) {
  const { api, compat, authHeader, models, modelOverrides } = definition;
  if (definition.oauth) return;
  const baseModels = base?.getModels() ?? [];
  const endpoint = base ? undefined : customEndpoint(definition.baseUrl);
  if (base ? definition.baseUrl && !baseModels.some(model => model.baseUrl === definition.baseUrl) :
      !endpoint || !models?.length) return;
  const baseUrl = endpoint?.href;
  const providerID = base ? id : "custom-" + createHash("sha256").update(id + "\0" + baseUrl).digest("hex").slice(0, 32);
  const name = base?.name ?? `${definition.name ?? id} (${endpoint!.host})`;

  // Keep model metadata, excluding any configured headers, credential values, and OAuth hooks.
  const config: SafeProviderConfig = {
    name, baseUrl, api, compat, authHeader: !base && authHeader,
    models: models?.map(({ headers, ...model }) => model),
    modelOverrides: modelOverrides && Object.fromEntries(Object.entries(modelOverrides)
      .map(([key, { headers, ...model }]) => [key, model])),
  };

  const chatModels = new Map<string, Model<Api>>(baseModels.map(model => [model.id, { ...model, compat: mergeCompat(model.compat, compat) }]));
  const destinations = new Set(baseModels.map(model => model.api + "\0" + model.baseUrl));
  for (const model of config.models ?? []) {
    const { id: modelID, api: modelAPI, baseUrl: modelURL, compat: modelCompat, ...fields } = model;
    const current = [...chatModels.values()];
    const selectedAPI = modelAPI ?? api;
    const defaults = chatModels.get(modelID) ?? current.find(entry => entry.api === selectedAPI) ??
      current.find(entry => entry.api === "openai-completions") ?? current[0];
    const modelApi = selectedAPI ?? defaults?.api;
    const url = modelURL ?? baseUrl ?? defaults?.baseUrl;
    if (!modelApi || !url || (base ? !destinations.has(modelApi + "\0" + url) :
        !customApis.has(modelApi) || customEndpoint(url)?.href !== baseUrl)) return;
    chatModels.set(modelID, {
      name: modelID, reasoning: false, input: ["text"], contextWindow: 128000, maxTokens: 16384,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      ...fields, id: modelID, provider: providerID, api: modelApi, baseUrl: url,
      compat: mergeCompat(mergeCompat(undefined, compat), modelCompat),
    });
  }
  for (const [modelID, override] of Object.entries(config.modelOverrides ?? {})) {
    const model = chatModels.get(modelID);
    if (model) chatModels.set(modelID, overrideModel(model, override));
  }
  const allChatModels = [...chatModels.values()];
  const provider: CatalogProvider = {
    id: providerID, name,
    auth: base?.auth ?? { apiKey: envApiKeyAuth("API key", []) },
    getModels: () => allChatModels,
  };
  return { provider, config };
}

interface PiProviderConfig {
  providers: Map<string, CatalogProvider>;
  customProviderIds: Map<string, string>;
  modelsConfig: Record<string, SafeProviderConfig>;
  invalid?: boolean;
}

export async function piProviderConfig(
  builtin: (id: string) => Provider | undefined,
  directory = process.env.HVC_LOGIN_DIR ?? process.env.HVC_PI_HOME ?? process.env.PI_CODING_AGENT_DIR,
): Promise<PiProviderConfig> {
  const providers = new Map<string, CatalogProvider>();
  const customProviderIds = new Map<string, string>();
  const modelsConfig: Record<string, SafeProviderConfig> = Object.create(null);
  const config = { providers, customProviderIds, modelsConfig };
  if (!directory || !isAbsolute(directory)) return config;
  try {
    let invalid = false;
    for (const [id, definition] of Object.entries(await loadModels(join(directory, "models.json")))) {
      if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id) || Object.hasOwn(Object.prototype, id) || !checkProvider(definition)) {
        invalid = true;
        continue;
      }
      const accepted = configuredProvider(id, definition, builtin(id));
      if (accepted) {
        const provider = accepted.provider;
        providers.set(provider.id, provider);
        if (provider.id !== id) customProviderIds.set(provider.id, id);
        modelsConfig[id] = accepted.config;
      } else {
        invalid = true;
      }
    }
    return { ...config, invalid: invalid || undefined };
  } catch {
    return { ...config, invalid: true };
  }
}
