// Lists Pi providers and their models, so Settings › Providers offers every one of them without a list kept in
// the app. A single-use helper: it takes one `catalog` request on stdin, writes one `catalog` line, then exits.
import { findAgent } from "./agent-exec.ts";
import { createInterface } from "node:readline";
import type { ApiKeyAuth } from "@earendil-works/pi-ai";
import { piProviderConfig } from "./pi-provider-config.ts";
import { defaultModelPerProvider, offeredThinkingLevels } from "./pi-models.ts";

// Pi's API-key entries mostly ask for one secret. Those keep the app's key field; the others (Amazon Bedrock,
// Google Vertex, Cloudflare and so on) run Pi's own questions in login.ts.
async function asksOnlyForKey(apiKey: ApiKeyAuth) {
  const controller = new AbortController();
  let prompts = 0;
  let notified = false;
  try {
    const credential = await Promise.race([
      apiKey.login!({
        signal: controller.signal,
        async prompt(prompt) {
          prompts += 1;
          if (prompts > 1 || prompt.type !== "secret") throw new Error("Pi asks more than a key");
          return "hvc-catalog-probe";
        },
        notify() { notified = true; },
      }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 2_000).unref()),
    ]);
    return prompts === 1 && !notified && credential?.type === "api_key" &&
      credential.key === "hvc-catalog-probe" && credential.env === undefined;
  } catch {
    return false;
  } finally {
    controller.abort();
  }
}

async function piCatalog() {
  const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
  const builtin = new Map(builtinProviders().map(provider => [provider.id, provider]));
  const configured = await piProviderConfig(id => builtin.get(id));
  const all: typeof configured.providers = new Map(builtin);
  for (const [id, provider] of configured.providers) all.set(id, provider);
  const providers = await Promise.all([...all.values()].map(async (provider) => {
    const { oauth, apiKey } = provider.auth ?? {};
    const models = (provider.getModels?.() ?? []).map((model) => {
      const levels = offeredThinkingLevels(model);
      return {
        id: model.id,
        name: model.name || model.id,
        levels: levels.length ? levels : undefined,
        images: model.input?.includes("image") || undefined,
      };
    });
    const defaultModel = defaultModelPerProvider[provider.id];
    return {
      id: provider.id,
      name: provider.name || provider.id,
      authProvider: configured.customProviderIds.get(provider.id),
      oauth: oauth?.login ? { name: oauth.name || provider.name } : undefined,
      apiKey: apiKey?.login ? { name: apiKey.name || provider.name, keyOnly: await asksOnlyForKey(apiKey) } : undefined,
      defaultModel: models.some(({ id }) => id === defaultModel) ? defaultModel : models[0]?.id,
      models,
    };
  }));
  let piInstalled = false;
  try {
    findAgent("pi", { label: "Pi CLI", binaryPath: process.env.HVC_PI_BINARY });
    piInstalled = true;
  } catch { /* The catalog and existing histories still work without Pi. */ }
  return { providers, piInstalled, modelsConfigWarning: configured.invalid };
}

async function main() {
  const emit = (event: Record<string, unknown>) => process.stdout.write(JSON.stringify(event) + "\n");
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
  let request: { type?: unknown } | undefined;
  for await (const line of input) {
    try { request = JSON.parse(line); } catch {}
    break;
  }
  input.close();
  if (request?.type !== "catalog") {
    emit({ type: "catalog", error: "invalid_request" });
  } else {
    try {
      emit({ type: "catalog", ...await piCatalog() });
    } catch {
      emit({ type: "catalog", error: "unavailable" });
    }
  }
  process.stdout.end(() => process.exit(0));
}

await main();
