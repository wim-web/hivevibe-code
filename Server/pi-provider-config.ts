import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { PiProvider } from "./pi-protocol.ts";

const maxFileBytes = 4 * 1024 * 1024;
const identifier = z.string().min(1);
const parameters = z.record(z.string(), z.unknown());
const modelFields = {
  name: identifier.optional(),
  reasoning: z.boolean().optional(),
  thinkingLevelMap: z.record(z.string(), z.string().nullable()).optional(),
  input: z.array(z.enum(["text", "image"])).optional(),
  inputLimits: parameters.optional(),
  promptCache: parameters.optional(),
  contextWindow: z.number().positive().optional(),
  maxTokens: z.number().positive().optional(),
  samplingParams: parameters.optional(),
  samplingParamsByThinkingLevel: z.record(z.string(), parameters).optional(),
  compat: parameters.optional(),
  cost: parameters.optional(),
};

// Only project model fields. Pi validates their provider-specific schemas on reload.
// In particular, never forward auth commands, headers or new top-level fields.
const providerSchema = z.object({
  name: identifier.optional(),
  baseUrl: identifier.optional(),
  api: identifier.optional(),
  compat: parameters.optional(),
  authHeader: z.boolean().optional(),
  oauth: z.never().optional(),
  models: z.array(z.object({
    ...modelFields, id: identifier, api: identifier.optional(), baseUrl: identifier.optional(),
  })).optional(),
  modelOverrides: z.record(z.string(), z.object(modelFields)).optional(),
});
export type SafeProviderConfig = z.infer<typeof providerSchema>;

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

async function loadModels(path: string): Promise<Record<string, unknown>> {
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

function configuredProvider(id: string, definition: SafeProviderConfig, base?: PiProvider) {
  const { api, models } = definition;
  const endpoint = base ? undefined : customEndpoint(definition.baseUrl);
  if (base) {
    if (definition.baseUrl && !base.models.some(model => model.baseUrl === definition.baseUrl)) return;
    if (api && !base.models.some(model => model.api === api)) return;
  } else if (!endpoint || !models?.length) return;
  for (const model of models ?? []) {
    const modelApi = model.api ?? api;
    if (base) {
      if (!base.models.some(entry => (!modelApi || entry.api === modelApi) &&
          (!model.baseUrl || entry.baseUrl === model.baseUrl))) return;
    } else if (!customApis.has(modelApi ?? "") || (model.baseUrl && customEndpoint(model.baseUrl)?.href !== endpoint!.href)) {
      return;
    }
  }
  const baseUrl = endpoint?.href;
  const providerID = base ? id : "custom-" + createHash("sha256").update(id + "\0" + baseUrl).digest("hex").slice(0, 32);
  const name = base?.name ?? `${definition.name ?? id} (${endpoint!.host})`;
  return { providerID, config: { ...definition, name, baseUrl, authHeader: !base && definition.authHeader } };
}

export async function readPiConfig(directory = process.env.HVC_LOGIN_DIR ?? process.env.HVC_PI_HOME ?? process.env.PI_CODING_AGENT_DIR) {
  const definitions = new Map<string, SafeProviderConfig>();
  let invalid = false;
  if (directory && isAbsolute(directory)) {
    try {
      for (const [id, definition] of Object.entries(await loadModels(join(directory, "models.json")))) {
        const parsed = providerSchema.safeParse(definition);
        if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(id) || Object.hasOwn(Object.prototype, id) || !parsed.success) {
          invalid = true;
        } else definitions.set(id, parsed.data);
      }
    } catch { invalid = true; }
  }
  return { definitions, invalid };
}

export function piProviderConfig(input: Awaited<ReturnType<typeof readPiConfig>>, builtin: Map<string, PiProvider>) {
  const accepted = new Map<string, { providerID: string; config: SafeProviderConfig }>();
  let invalid = input.invalid;
  for (const [id, definition] of input.definitions) {
    const provider = configuredProvider(id, definition, builtin.get(id));
    if (provider) accepted.set(id, provider);
    else invalid = true;
  }
  return { accepted, invalid };
}
