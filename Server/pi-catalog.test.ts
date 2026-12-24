import { fixturePi } from "../scripts/fixtures/pi-cli.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { readPiProviders } from "./pi-providers.ts";

interface CatalogProvider {
  id: string;
  name: string;
  oauth?: { name: string };
  apiKey?: { name: string; keyOnly: boolean };
  authProvider?: string;
  defaultModel: string;
  models: { id: string; name: string; levels: string[]; images?: boolean }[];
}

interface CatalogReply {
  type: string;
  piInstalled?: boolean;
  providers: CatalogProvider[];
  modelsConfigWarning?: boolean;
  error?: string;
}

async function catalog(t: TestContext, request: unknown, config?: string, installed = true): Promise<CatalogReply> {
  const root = mkdtempSync(join(tmpdir(), "pi-catalog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  if (config) writeFileSync(join(root, "models.json"), config);
  const child = spawn(process.execPath, ["./pi-catalog.ts"], {
    cwd: import.meta.dirname,
    env: {
      HVC_PI_BINARY: installed ? fixturePi({ directory: root }).binary : join(root, "missing"),
      HOME: root, TMPDIR: root, PI_TELEMETRY: "0", HVC_LOGIN_DIR: root, PI_CODING_AGENT_DIR: join(root, "agent"),
    },
    timeout: 10_000,
    killSignal: "SIGKILL",
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
  child.stdin.end(JSON.stringify(request) + "\n");
  assert.deepEqual(await once(child, "close"), [0, null]);
  assert.equal(stderr, "");
  const lines = stdout.trim().split("\n");
  assert.equal(lines.length, 1);
  return JSON.parse(lines[0]);
}

test("The catalog lists every Pi provider with its sign-in, API key entry, default and models", async (t) => {
  const { type, providers, error, piInstalled } = await catalog(t, { type: "catalog" });
  assert.equal(type, "catalog");
  assert.equal(piInstalled, true);
  assert.equal(error, undefined);
  const byID = new Map(providers.map((provider): [string, CatalogProvider] => [provider.id, provider]));
  assert(byID.size > 40);

  const zen = byID.get("opencode")!;
  assert.equal(zen.name, "OpenCode Zen");
  assert.equal(zen.oauth, undefined);
  assert.deepEqual(zen.apiKey, { name: "OpenCode API key", keyOnly: true });
  assert(zen.models.some(({ id }) => id === zen.defaultModel));

  // ChatGPT's sign-in has no API key; Amazon Bedrock asks Pi's own questions.
  const codex = byID.get("openai-codex")!;
  assert.equal(codex.oauth!.name, "OpenAI (ChatGPT Plus/Pro)");
  assert.equal(codex.apiKey, undefined);
  assert.equal(codex.defaultModel, "gpt-6.2-sol");
  assert.deepEqual(codex.models.find(({ id }) => id === "gpt-6.2-sol")!.levels, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(byID.get("amazon-bedrock")!.apiKey!.keyOnly, false);
  assert(byID.get("anthropic")!.oauth && byID.get("anthropic")!.apiKey!.keyOnly);

  for (const provider of providers) {
    assert.match(provider.id, /^[a-z0-9][a-z0-9-]*$/);
    assert(provider.oauth || provider.apiKey, provider.id);
    for (const model of provider.models) {
      assert.equal(typeof model.id, "string");
      assert.equal(typeof model.name, "string");
    }
  }
});

test("models.json adds Pi models and endpoint-specific providers without exposing secrets", async t => {
  const read = (host: string) => catalog(t, { type: "catalog" }, `{
    // The Pi CLI can write comments.
    "providers": {
      "fireworks": {
        "models": [{ "id": "auto", "name": "Nexus Auto", "input": ["text", "image"], "reasoning": true }],
        "modelOverrides": { "accounts/fireworks/routers/glm-latest": { "name": "My GLM" } }
      },
      "my.gateway": {
        "baseUrl": "https://${host}/v1", "api": "openai-completions", "name": "Gateway",
        "apiKey": "file-secret", "headers": { "Authorization": "file-secret" },
        "models": [{ "id": "test-model", "headers": { "x-key": "file-secret" } }]
      }
    }
  }`);
  const result = await read("one.invalid");
  assert.equal(result.modelsConfigWarning, undefined);
  assert(!JSON.stringify(result).includes("file-secret"));
  const fireworks = result.providers.find(p => p.id === "fireworks")!;
  const auto = fireworks.models.find(m => m.id === "auto")!;
  assert.equal(auto.name, "Nexus Auto");
  assert(auto.images && auto.levels.includes("high"));
  assert(fireworks.models.some(m => m.name === "My GLM"));
  const gateway = result.providers.find(p => p.name === "Gateway (one.invalid)")!;
  assert(gateway.apiKey?.keyOnly);
  assert.match(gateway.id, /^custom-[0-9a-f]{32}$/);
  assert.equal(gateway.authProvider, "my.gateway");
  assert.equal(fireworks.authProvider, undefined);
  assert.equal(gateway.defaultModel, "test-model");
  const changed = await read("two.invalid");
  assert(!changed.providers.some(p => p.id === gateway.id));
});

test("models.json errors leave built-ins available and do not echo the file", async t => {
  for (const config of ['{ "providers": "file-secret"', JSON.stringify({ providers: {
    fireworks: { baseUrl: "https://elsewhere.invalid", models: [{ id: "bad" }] },
    unsafe: { baseUrl: "http://file-secret.invalid", api: "openai-completions", models: [{ id: "bad" }] },
  } })]) {
    const result = await catalog(t, { type: "catalog" }, config);
    assert(result.modelsConfigWarning);
    assert(result.providers.find(p => p.id === "fireworks")!.models.length > 1);
    assert(!result.providers.some(p => p.models.some(m => m.id === "bad")));
    assert(!JSON.stringify(result).includes("file-secret"));
  }
});

test("a missing CLI reports its status without falling back to bundled models", async t => {
  assert.deepEqual(await catalog(t, { type: "catalog" }, undefined, false),
    { type: "catalog", error: "unavailable", piInstalled: false });
});

test("The catalog refuses an unknown request", async (t) => {
  assert.deepEqual(await catalog(t, { type: "status" }), { type: "catalog", error: "invalid_request" });
});

test("The Pi CLI model snapshot contains only guarded model settings", async t => {
  const root = mkdtempSync(join(tmpdir(), "pi-model-snapshot-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "models.json"), JSON.stringify({ providers: {
    "my.gateway": {
      baseUrl: "https://gateway.invalid", api: "openai-responses", authHeader: true,
      apiKey: "!file-secret", headers: { Authorization: "file-secret" },
      models: [{ id: "gateway-model", maxTokens: 8192, headers: { "X-Token": "file-secret" } }],
      modelOverrides: { "gateway-model": { input: ["text", "image"], headers: { Authorization: "file-secret" } } },
    },
    redirected: {
      baseUrl: "https://gateway.invalid/v1", api: "openai-responses",
      models: [{ id: "other", baseUrl: "https://other.invalid" }],
    },
  } }));

  const previous = process.env.HVC_PI_BINARY;
  process.env.HVC_PI_BINARY = fixturePi({ directory: root }).binary;
  t.after(() => {
    if (previous) process.env.HVC_PI_BINARY = previous;
    else delete process.env.HVC_PI_BINARY;
  });
  const { customProviderIds, modelsConfig, providers, invalid } = await readPiProviders({ directory: root });
  assert.equal(invalid, true);
  assert.deepEqual(Object.keys(modelsConfig), ["my.gateway"]);
  assert(!JSON.stringify(modelsConfig).includes("file-secret"));
  assert.equal(modelsConfig["my.gateway"].baseUrl, "https://gateway.invalid/");
  assert.equal(modelsConfig["my.gateway"].authHeader, true);
  const [configID] = customProviderIds.keys();
  assert.equal(customProviderIds.get(configID), "my.gateway");
  assert.deepEqual(providers.get(configID)!.models[0].input, ["text", "image"]);
  assert.equal(modelsConfig["my.gateway"].models![0].maxTokens, 8192);
});
