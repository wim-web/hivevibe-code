// Lists Pi providers and their models, so Settings › Providers offers every one of them without a list kept in
// the app. A single-use helper: it takes one `catalog` request on stdin, writes one `catalog` line, then exits.
import { AgentError } from "./agent-exec.ts";
import { createInterface } from "node:readline";
import { readPiProviders } from "./pi-providers.ts";
import { defaultModelPerProvider, offeredThinkingLevels } from "./pi-models.ts";

async function piCatalog() {
  const configured = await readPiProviders({ probe: true });
  const providers = [...configured.providers.values()].map(provider => {
    const { apiKey, oauth } = provider;
    const models = provider.models.map((model) => {
      const levels = offeredThinkingLevels(model);
      return {
        id: model.id,
        name: model.name || model.id,
        levels: levels.length ? levels : undefined,
        images: model.input?.includes("image") || undefined,
      };
    });
    const defaultModel = provider.defaultModel ?? defaultModelPerProvider[provider.id];
    return {
      id: provider.id,
      name: provider.name || provider.id,
      authProvider: configured.customProviderIds.get(provider.id),
      oauth, apiKey,
      defaultModel: models.some(({ id }) => id === defaultModel) ? defaultModel : models[0]?.id,
      models,
    };
  });
  return { providers, piInstalled: true, modelsConfigWarning: configured.invalid };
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
    } catch (error) {
      const missing = error instanceof AgentError && ["not_installed", "invalid_executable"].includes(error.code);
      emit({ type: "catalog", error: "unavailable", piInstalled: missing ? false : undefined });
    }
  }
  process.stdout.end(() => process.exit(0));
}

await main();
