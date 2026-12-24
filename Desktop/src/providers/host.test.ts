import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Workspace } from "../domain";
import type { ProviderRequest } from "./contract";
import { createProviderHost } from "./host";
import { piLaunchArguments } from "./launchArguments";
import { defaultModelID, modelSettings, normalizeLocalEndpoint } from "./model";

const projectID = "5FBB3313-1627-421C-AC23-149C370EB54F";
const threadID = "CCB9AB75-6EE6-4C7B-A64D-6DF2971C4980";
const removed = "F9A0B70E-4E15-43C7-A234-8095F46B1787";
const providerModel = {id: "codex-fixture", name: "Codex Fixture", isDefault: true, efforts: ["low", "high"],
  options: [{id: "serviceTier", label: "Speed", type: "select", currentValue: "normal",
    options: [{id: "fast", label: "Fast"}, {id: "normal", label: "Normal"}]}]};
const catalog = [
  {id: "openai-codex", name: "ChatGPT", oauth: {name: "ChatGPT"}, models: [{id: "gpt-6.2-sol", name: "GPT 6.2", levels: ["low", "medium"]}]},
  {id: "openai", name: "OpenAI", apiKey: {name: "API key", keyOnly: true}, models: [{id: "gpt-5-mini", name: "GPT 5 Mini"}]},
  {id: "cloudflare", name: "Cloudflare", apiKey: {name: "Cloudflare", keyOnly: false}, models: [{id: "model-fixture", name: "Cloudflare Fixture"}]},
  {id: "other", name: "Other", oauth: {name: "Other"}, models: []},
];
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(service?: string) {
  const root = await mkdtemp(join(tmpdir(), "hvc-provider-test-"));
  cleanups.push(() => rm(root, {recursive: true, force: true}));
  const server = join(root, "server");
  const credentials = join(root, "credentials");
  const loginDirectory = join(root, "pi-alias");
  await Promise.all([mkdir(server), mkdir(credentials)]);
  await symlink(credentials, loginDirectory);
  const workspace: Workspace = {
    model: modelSettings("pi:openai-codex", "gpt-6.2-sol"),
    projects: [{id: projectID, title: "Fixture", path: root, selectedConversation: threadID,
      conversations: [{id: threadID, title: "Draft", archived: false, isDraft: true, delegatedPermission: "fullAccess"}]}],
  };
  const logins = {"openai-codex": {type: "oauth", accountId: "fixture-account", access: "fixture-token"}};
  await writeFile(join(credentials, "auth.json"), JSON.stringify(logins));
  const saved = new Map<string, string>();
  const exists = vi.fn(async (account: string) => saved.has(account));
  const get = vi.fn(async (account: string) => saved.get(account));
  const set = vi.fn(async (account: string, value: string) => { saved.set(account, value); });
  const remove = vi.fn(async (account: string) => { saved.delete(account); });
  const openExternal = vi.fn(async (_url: string) => {});
  const getLocal = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({data: [{id: "llama-fixture"}]}));
  const host = createProviderHost({
    root, nodePath: process.execPath, server, env: {HOME: root, PATH: "/bin:/usr/bin"}, loginDirectory,
    workspace: () => workspace, edit: (change) => change(workspace), vault: {service, exists, get, set, remove},
    openExternal, fetch: getLocal as typeof fetch,
  });
  cleanups.push(() => host.close());
  await Promise.all([
    writeFile(join(server, "pi-catalog.ts"), `
      import {createInterface} from 'node:readline';
      const input = createInterface({input:process.stdin});
      input.once('line', () => {console.log(JSON.stringify({type:'catalog',providers:${JSON.stringify(catalog)}})); input.close()});
    `),
    writeFile(join(server, "agent-status.ts"), `
      import {createInterface} from 'node:readline';
      const input = createInterface({input:process.stdin});
      input.once('line', line => {
        const request = JSON.parse(line);
        for (const {provider,home} of request.agents) {
          const result = request.type === 'limits' ? {type:'limits', provider, plan:'pro', windows:[{id:'five_hour',kind:'session',usedPercent:125}]}
            : {type:'agentStatus', provider, installed:provider.startsWith('codex') || provider === 'opencode',
               supportsLimits:provider.startsWith('codex'), auth:provider.startsWith('codex') ? 'authenticated' : 'unknown',
               executablePath:'/fake/agent with spaces', version:'0.0-fixture', models:[${JSON.stringify(providerModel)}]};
          if (home?.endsWith('secret')) result.error='Fixture probe failure';
          console.log(JSON.stringify(result));
        }
        console.log('{"type":"done"}');
        input.close();
      });
    `),
    writeFile(join(server, "limits.ts"), `
      import {createInterface} from 'node:readline';
      const input = createInterface({input:process.stdin});
      input.once('line', line => {
        for (const provider of JSON.parse(line).providers)
          console.log(JSON.stringify({type:'limits',provider,error:'rate_limited',retryAfter:200}));
        console.log('{"type":"done"}'); input.close();
      });
    `),
    writeFile(join(server, "login.ts"), `
      import {createInterface} from 'node:readline';
      const input = createInterface({input:process.stdin});
      const emit = (step, rest={}) => console.log(JSON.stringify({type:'login',step,...rest}));
      input.on('line', line => {
        const request=JSON.parse(line);
        if (request.type === 'login') {
          if (request.provider === 'other') {emit('browser',{url:'file:///tmp/private'}); return;}
          emit('browser',{url:'https://fixture.example/login'});
          emit('info',{message:'A note',links:[{url:'https://fixture.example/guide'},{url:'javascript:alert(1)'}]});
          emit('prompt',{id:5,kind:'secret',message:'Fixture secret'});
        } else if (request.type === 'answer') {
          if (request.id !== 5) return;
          emit('credential',{key:request.value,env:{CLOUDFLARE_ACCOUNT:'fixture'}});
          emit('complete'); input.close();
        } else if (request.type === 'cancel') {
          emit('error',{message:'cancelled'}); input.close();
        }
      });
    `),
  ]);
  if (service) await symlink(fileURLToPath(new URL("../../../Server/pi-key-share.ts", import.meta.url)), join(server, "pi-key-share.ts"));
  return {root, server, workspace, host, saved, exists, get, openExternal, getLocal, loginDirectory};
}

describe("provider host", () => {
  it("keeps Cloud opt-in per unsent Codex thread and restores the draft checkout when switching back", async () => {
    const {host, workspace} = await fixture();
    const thread = workspace.projects[0]!.conversations[0]!;
    const choose = (destination: "local" | "cloud") => host.invoke({type: "codexDestination", threadID, destination});
    delete thread.delegatedPermission;
    expect((await choose("cloud")).type).toBe("error");
    workspace.model = modelSettings("codex", "codex-fixture");
    const location = {newWorktree: {branch: "keep-me", base: "origin/main"}};
    thread.location = location;
    thread.worktreeStartsFromRemote = false;
    expect((await choose("cloud")).type).toBe("ok");
    expect(thread.location).toHaveProperty("codexCloud");
    expect(workspace.lastPickedModel).toBeUndefined();
    expect(thread.modelSelection?.provider).toBe("codex");
    expect((await host.invoke({type: "chooseModel", target: {scope: "thread", threadID},
      provider: "opencode", model: "codex-fixture"})).type).toBe("error");
    expect((await choose("local")).type).toBe("ok");
    expect(thread.location).toEqual(location);
    expect(thread.worktreeStartsFromRemote).toBe(false);
    thread.isDraft = false;
    expect((await choose("cloud")).type).toBe("error");
  });

  it("preserves discovered models when a visual edit normalizes an explicit default", async () => {
    const {host, workspace} = await fixture();
    workspace.providers = {codex: {enabled: true}};
    const codex = async () => (await host.list()).entries.find(({id}) => id === "codex");
    await host.refresh();
    const ready = {status: "ready", version: "0.0-fixture", models: [providerModel]};
    expect(await codex()).toMatchObject(ready);
    for (const accentColor of ["#1ea6a5", null]) {
      expect(await host.invoke({type: "providerPreferences", provider: "codex", patch: {accentColor}})).toEqual({type: "ok"});
      expect(await codex()).toMatchObject(ready);
    }
    expect(await host.invoke({type: "providerPreferences", provider: "codex", patch: {enabled: false}})).toEqual({type: "ok"});
    expect(await codex()).toMatchObject({enabled: false});
    await host.invoke({type: "providerPreferences", provider: "codex", patch: {enabled: true}});
    expect(await codex()).toMatchObject({enabled: true, status: "checking"});
  });

  it("toggles only built-in rows and moves models within the displayed groups", async () => {
    const {host, workspace} = await fixture();
    await host.refresh();
    const provider = "codex";
    const first = "custom-z", second = "custom-a";
    for (const model of [first, second]) {
      expect(await host.invoke({type: "customModel", provider, model})).toEqual({type: "ok"});
    }
    expect(await host.invoke({type: "hideAllModels", provider, hidden: true})).toEqual({type: "ok"});
    expect(workspace.providers?.codex?.hiddenModels).toEqual([providerModel.id]);
    await host.invoke({type: "moveModel", provider, model: second, direction: "up"});
    expect(workspace.providers?.codex?.modelOrder).toEqual([second, first]);
    await host.invoke({type: "hideAllModels", provider, hidden: false});
    expect(workspace.providers?.codex?.hiddenModels).toEqual([]);
    for (const model of [first, second]) await host.invoke({type: "favoriteModel", provider, model});
    await host.invoke({type: "moveModel", provider, model: first, direction: "down"});
    expect(workspace.favoriteModels?.map(item => item.model)).toEqual([second, first]);
    await host.invoke({type: "moveModel", provider, model: first, direction: "down"});
    expect(workspace.favoriteModels?.map(item => item.model)).toEqual([second, first]);
    expect(workspace.providers?.codex?.modelOrder).toEqual([second, first]);
  });

  it("uses a model offered by Pi when a previous default has been retired", () => {
    expect(defaultModelID("openai", {
      id: "openai", name: "OpenAI", defaultModel: "available", models: [{id: "available", name: "Available"}],
    })).toBe("available");
  });

  it("reports a missing Pi CLI while retaining the cached models and other CLI providers", async () => {
    const {host, server} = await fixture();
    await host.refresh();
    await writeFile(join(server, "pi-catalog.ts"), `
      process.stdin.once("data", () => console.log(JSON.stringify({type: "catalog", error: "unavailable", piInstalled: false})));
    `);
    const list = await host.refresh();
    expect(list.piInstalled).toBe(false);
    expect(list.entries.find(entry => entry.id === "pi:openai-codex")).toMatchObject({
      status: "error", models: [expect.objectContaining({id: "gpt-6.2-sol"})],
    });
    expect(list.entries.find(entry => entry.id === "codex")?.status).toBe("ready");
  });

  it("discovers CLI options and Pi providers, preserves OAuth identity, and validates model/permission picks", async () => {
    const {host, workspace, loginDirectory, root} = await fixture();
    const {entries, addable} = await host.refresh();
    const profile = entries.find(({id}) => id === "pi:openai-codex")?.profiles[0];
    expect(profile?.piLoginProfile).toBe(createHash("sha256")
      .update(await realpath(loginDirectory) + "\0fixture-account").digest("hex"));
    expect((await host.runtime(profile!)).loginDirectory).toBe(await realpath(loginDirectory));
    expect(await host.credential(profile!, false)).toEqual({exists: true});
    expect(await host.credential(profile!, true)).toEqual({});
    expect(addable.map(({id}) => id)).toEqual(expect.arrayContaining(["openai", "pi-key:cloudflare", "local"]));
    expect(entries.find(({id}) => id === "codex")).toMatchObject({status: "ready", version: "0.0-fixture", models: [providerModel]});
    expect(JSON.parse(await readFile(join(root, "pi-catalog.json"), "utf8")).providers).toEqual(catalog);

    const choice = {type: "chooseModel", provider: "codex", target: {scope: "thread", threadID},
      model: providerModel.id, thinkingLevel: "high", options: {serviceTier: "fast"}} as const;
    expect(await host.invoke({...choice, path: "/outside"})).toMatchObject({type: "error"});
    expect(await host.invoke({...choice, thinkingLevel: "max"})).toMatchObject({type: "error"});
    expect(await host.invoke({...choice, options: {serviceTier: "invalid"}})).toMatchObject({type: "error"});
    expect(await host.invoke(choice)).toEqual({type: "ok"});
    expect(workspace.projects[0]?.conversations[0]?.modelSelection).toMatchObject({
      provider: "codex", model: providerModel.id, options: {serviceTier: "fast"}, thinkingLevel: "high",
    });
    expect(workspace.lastPickedModel?.model).toBe(providerModel.id);
    expect(await host.invoke({type: "delegatedPermission", threadID, permission: "fullAccess"})).toMatchObject({type: "error"});
    expect(await host.invoke({type: "projectPermission", projectID, provider: "codex", permission: "fullAccess"})).toEqual({type: "ok"});
    expect(await host.invoke({type: "delegatedPermission", threadID, permission: "autoAcceptEdits"})).toEqual({type: "ok"});
    expect(workspace.projects[0]?.conversations[0]?.delegatedPermission).toBe("autoAcceptEdits");
    expect(await host.invoke({type: "delegatedPermission", threadID, permission: "fullAccess"})).toMatchObject({type: "error"});
    expect(await host.invoke({type: "projectPermission", projectID: removed, provider: "codex", permission: "auto"})).toMatchObject({type: "error"});
  });

  it("sends Claude only the effort and options its cached status offered for the model", async () => {
    const {host} = await fixture();
    await host.refresh();
    const chosen = {...modelSettings("claude", providerModel.id), thinkingLevel: "max" as const,
      options: {serviceTier: "fast", fastMode: true}};
    expect(await host.selectableModel(chosen)).toMatchObject({
      provider: "claude", model: providerModel.id, thinkingLevel: undefined, options: {serviceTier: "fast"},
    });
    expect(await host.selectableModel({...chosen, thinkingLevel: "high", options: {serviceTier: "invalid"}}))
      .toMatchObject({thinkingLevel: "high", options: undefined});
    const unlisted = {...chosen, model: "claude-next-1"};
    expect(await host.selectableModel(unlisted)).toEqual(unlisted);
    const codex = {...chosen, provider: "codex"};
    expect(await host.selectableModel(codex)).toEqual(codex);
  });

  it("checks two saved API keys without reading either secret at startup or while refreshing limits", async () => {
    const {host, workspace, saved, get, exists} = await fixture();
    workspace.piProviders = ["openai", "anthropic"];
    saved.set("openai", "first-fixture-key");
    saved.set("anthropic", "second-fixture-key");
    const [providers] = await Promise.all([host.refresh(), host.invoke({type: "providers"}), host.invoke({type: "providerLimits"})]);
    expect(providers.entries.filter(e => e.kind === "apiKey" && e.signedIn).map(e => e.id)).toEqual(["openai", "anthropic"]);
    expect(get).not.toHaveBeenCalled();
    expect(exists).toHaveBeenCalledWith("openai");
    expect(exists).toHaveBeenCalledWith("anthropic");
    const model = modelSettings("openai", "gpt-5-mini");
    expect(await host.credential(model, false)).toEqual({exists: true});
    await host.invoke({type: "providerLimits", refresh: true});
    expect(get).not.toHaveBeenCalled();
    expect(await host.credential(model, true)).toEqual({key: "first-fixture-key"});
    expect(get.mock.calls).toEqual([["openai"]]);
  });

  it("only checks for an OpenCode password in the listing, and never falls back to reading a secret after a lookup error", async () => {
    const {host, workspace, saved, get, exists} = await fixture();
    workspace.providers = {opencode: {enabled: false, serverUrl: "https://fixture.example"}};
    workspace.piProviders = ["openai"];
    saved.set("opencode.server-password", "fixture-password");
    const entry = (await host.refresh()).entries.find(e => e.id === "opencode");
    expect(entry).toMatchObject({enabled: false, serverPasswordSaved: true});
    expect(await host.invoke({type: "removeServerPassword", provider: "opencode"})).toEqual({type: "ok"});
    expect((await host.list()).entries.find(e => e.id === "opencode")?.serverPasswordSaved).toBe(false);
    exists.mockRejectedValue(new Error("Keychain unavailable"));
    expect((await host.list()).entries.find(e => e.id === "openai")?.signedIn).toBe(false);
    expect(await host.credential(modelSettings("openai", "gpt-5-mini"), false)).toEqual({error: true});
    expect(get).not.toHaveBeenCalled();
  });

  it("uses the original Keychain accounts, rejects secrets in drafts, and refreshes loopback models", async () => {
    const {host, workspace, saved, get, getLocal} = await fixture();
    await host.refresh();
    expect(await host.invoke({type: "addProvider", provider: "openai"})).toMatchObject({type: "ok"});
    expect(await host.invoke({type: "saveKey", provider: "openai", key: "short"})).toMatchObject({type: "error"});
    expect(await host.invoke({type: "saveKey", provider: "openai", key: "fake-Secret-123"})).toEqual({type: "ok"});
    const model = modelSettings("openai", "gpt-5-mini");
    const result = await host.invoke({type: "providers"});
    expect(JSON.stringify(result)).not.toContain("fake-Secret-123");
    expect(await host.credential(model, true)).toEqual({key: "fake-Secret-123"});
    const reads = get.mock.calls.length;
    await expect(host.validateDraft(model, "note with fake-Secret-123")).rejects.toThrow("Enter your API key");
    await expect(host.validateDraft(model, "normal", [{id: threadID, name: "fake-Secret-123", payload: undefined}])).rejects.toThrow("Remove the attachment");
    await expect(host.validateDraft(model, "normal", [{id: threadID, name: "notes.txt",
      payload: {mimeType: "text/plain", data: Buffer.from("fake-Secret-123").toString("base64")}}])).rejects.toThrow("Remove the attachment");
    expect(get.mock.calls.length).toBe(reads);
    expect(await host.invoke({type: "removeKey", provider: "openai"})).toEqual({type: "ok"});
    await expect(host.validateDraft(model, "fake-Secret-123")).resolves.toBeUndefined();

    expect(await host.invoke({type: "addProvider", provider: "local"})).toMatchObject({type: "ok"});
    expect(await host.invoke({type: "providerPreferences", provider: "local", patch: {endpoint: "https://outside.example"}})).toMatchObject({type: "error"});
    expect(await host.invoke({type: "providerPreferences", provider: "local", patch: {endpoint: "http://127.0.0.1:3000/v1/",
      localTools: true, localImages: true, contextWindow: 32768}})).toEqual({type: "ok"});
    await host.refresh();
    expect(getLocal).toHaveBeenCalledWith("http://127.0.0.1:3000/v1/models", expect.objectContaining({redirect: "error"}));
    const selected = await host.resolveModel({provider: "local", model: "llama-fixture"});
    expect(selected).toMatchObject({endpoint: "http://127.0.0.1:3000/v1", contextWindow: 32768, localTools: true, localImages: true});
    expect(await host.credential(selected, false)).toEqual({exists: true});
    expect(await host.invoke({type: "saveKey", provider: "local", key: "fixture-local-pass"})).toEqual({type: "ok"});
    expect(saved.get("local:http://127.0.0.1:3000/v1")).toBe("fixture-local-pass");
    expect(await host.resolveModel({provider: "local", model: "does-not-exist"}).catch((error) => error.message)).toMatch(/no longer available/);
    expect(workspace.providers?.local?.endpoint).toBe("http://127.0.0.1:3000/v1");
  });

  it("shares only a selected plain Keychain key and keeps existing Pi credentials", async () => {
    const service = "com.hivevibe.code.model-key." + "a".repeat(64);
    const {host, saved, get, loginDirectory} = await fixture(service);
    const authPath = join(loginDirectory, "auth.json");
    const config = {
      "openai-codex": {type: "oauth", accountId: "fixture-account", access: "fixture-token"},
      "other": {type: "extension", data: "keep-this"},
    };
    const readAuth = async () => JSON.parse(await readFile(authPath, "utf8"));
    await writeFile(authPath, JSON.stringify(config));
    await host.refresh();
    expect(await host.invoke({type: "addProvider", provider: "openai"})).toMatchObject({type: "ok"});
    const query = async () => (await host.list()).entries.find(entry => entry.id === "openai");
    const share = (shared: boolean) => host.invoke({type: "shareKey", provider: "openai", shared});
    const key = "fixture-api-key";
    expect(await host.invoke({type: "saveKey", provider: "openai", key})).toEqual({type: "ok"});
    expect(await readAuth()).toEqual(config);
    expect(await query()).toMatchObject({piKeyShare: "available", keySaved: true});
    expect(get).not.toHaveBeenCalled();

    expect(await share(true)).toEqual({type: "ok"});
    const command = `!/usr/bin/security find-generic-password -s ${service} -a openai -w`;
    expect(await readAuth()).toEqual({...config, openai: {type: "api_key", key: command}});
    expect(await query()).toMatchObject({piKeyShare: "shared"});
    expect(await share(true)).toEqual({type: "ok"});
    expect(await share(false)).toEqual({type: "ok"});
    expect(await readAuth()).toEqual(config);
    expect(saved.get("openai")).toBe(key);

    const occupied = {...config, openai: {type: "oauth", access: "existing-oauth", extra: true}};
    await writeFile(authPath, JSON.stringify(occupied));
    expect(await query()).toMatchObject({piKeyShare: "occupied"});
    expect(await share(true)).toMatchObject({type: "error"});
    expect(await share(false)).toEqual({type: "ok"});
    expect(await readAuth()).toEqual(occupied);

    await writeFile(authPath, JSON.stringify(config));
    saved.set("openai", JSON.stringify({key, env: {TEST_TOKEN: "data"}}));
    expect(await share(true)).toMatchObject({type: "error"});
    expect(await readAuth()).toEqual(config);
    saved.set("openai", key);
    expect(await share(true)).toEqual({type: "ok"});
    expect(await host.invoke({type: "removeKey", provider: "openai"})).toEqual({type: "ok"});
    expect(await readAuth()).toEqual(config);
    expect(saved.has("openai")).toBe(false);
  });

  it("starts new drafts on a changed default and keeps started threads on their history account", async () => {
    const {host, workspace} = await fixture();
    await host.refresh();
    workspace.lastPickedModel = modelSettings("claude", "some-old-choice");
    const project = workspace.projects[0]!;
    project.conversations.push({id: removed, title: "Started thread", archived: false, isDraft: false});
    expect(await host.invoke({type: "chooseModel", target: {scope: "workspace"}, provider: "codex", model: providerModel.id})).toEqual({type: "ok"});
    expect(workspace.lastPickedModel).toBeUndefined();
    expect(project.conversations[0]?.historyModel).toBeUndefined();
    expect(project.conversations[1]?.historyModel).toMatchObject({provider: "pi:openai-codex"});
    const preserved = await host.selectableModel(project.conversations[1]!.historyModel!, true);
    expect(preserved).toMatchObject({provider: "pi:openai-codex", piLoginProfile: expect.any(String)});
  });

  it("supports cancellable sign-in, redacts guided credentials from IPC, and rejects unsafe browser URLs", async () => {
    const {host, openExternal, saved} = await fixture();
    await host.refresh();
    for (const provider of ["pi-key:cloudflare", "pi:other"]) {
      expect(await host.invoke({type: "addProvider", provider})).toMatchObject({type: "ok"});
    }
    const start = async (provider = "pi-key:cloudflare") => {
      const result = await host.invoke({type: "loginStart", provider});
      if (result.type !== "login") throw new Error(JSON.stringify(result));
      return result.login.id;
    };
    const state = (id: string) => host.invoke({type: "loginState", id});
    const first = await start();
    await vi.waitFor(async () => expect(await state(first)).toMatchObject({login: {prompt: {id: 5}}}));
    expect(await host.invoke({type: "loginAnswer", id: first, promptID: 6, value: "stale"})).toMatchObject({type: "error"});
    expect(await host.invoke({type: "loginCancel", id: first})).toMatchObject({login: {state: "cancelled"}});
    const second = await start();
    await vi.waitFor(async () => expect(await state(second)).toMatchObject({login: {prompt: {id: 5}, notes: [{links: [{url: "https://fixture.example/guide"}]}]}}));
    expect(await host.invoke({type: "loginAnswer", id: second, promptID: 5, value: "guided-fake-secret"})).toMatchObject({type: "login"});
    await vi.waitFor(async () => expect(await state(second)).toMatchObject({login: {state: "complete"}}));
    expect(saved.get("pi-key:cloudflare")).toBe('{"key":"guided-fake-secret","env":{"CLOUDFLARE_ACCOUNT":"fixture"}}');
    expect(JSON.stringify(await state(second))).not.toContain("guided-fake-secret");
    const unsafe = await start("pi:other");
    await vi.waitFor(async () => expect(await state(unsafe)).toMatchObject({login: {state: "error", error: "The service returned an invalid sign-in address."}}));
    expect(openExternal.mock.calls).toEqual([["https://fixture.example/login"], ["https://fixture.example/login"]]);
  });

  it("manages named accounts and runtime settings, reads limits and honors provider backoff", async () => {
    const {host, workspace, root, saved} = await fixture();
    await host.refresh();
    const first = await host.invoke({type: "addAccount", family: "codex", name: "Alternate", homePath: join(root, "name with ' quote")});
    expect(first).toMatchObject({type: "ok"});
    const named = first.type === "ok" ? first.provider! : "";
    expect(await host.invoke({type: "addAccount", family: "codex", name: "Duplicate", homePath: join(root, "name with ' quote")})).toMatchObject({type: "error"});
    await host.refresh();
    expect((await host.list()).entries.find(({id}) => id === named)?.signInCommand).toBe(
      `/usr/bin/env 'CODEX_HOME=${await realpath(root)}/name with '\"'\"' quote' '/fake/agent with spaces' login`);
    expect(await host.invoke({type: "providerPreferences", provider: "claude", patch: {autoCompactWindow: "99000"}})).toMatchObject({type: "error"});
    expect(await host.invoke({type: "providerPreferences", provider: "claude", patch: {autoCompactWindow: "200000",
      idleCompaction: "beforeCacheExpires", launchArgs: "--fixture"}})).toEqual({type: "ok"});
    expect(await host.runtime(modelSettings("claude", "model"))).toMatchObject({runtime: {
      autoCompactWindow: "200000", idleCompaction: "beforeCacheExpires", launchArgs: "--fixture",
    }});
    expect(await host.invoke({type: "providerPreferences", provider: "opencode", patch: {enabled: true, serverUrl: "https://fixture.example"}})).toEqual({type: "ok"});
    expect(await host.invoke({type: "saveServerPassword", provider: "opencode", password: "fake-password"})).toEqual({type: "ok"});
    expect(saved.get("opencode.server-password")).toBe("fake-password");
    expect(await host.runtime(modelSettings("opencode", "model"))).toMatchObject({runtime: {serverPassword: "fake-password"}});
    expect(workspace.providers?.opencode).toEqual({enabled: true, serverUrl: "https://fixture.example"});
    const readings = await host.invoke({type: "providerLimits"});
    expect(readings).toMatchObject({type: "providerLimits", limits: expect.arrayContaining([
      expect.objectContaining({provider: "codex", windows: [expect.objectContaining({usedPercent: 100})]}),
      expect.objectContaining({provider: "pi:openai-codex", error: "rate_limited"}),
    ])});
    const firstPi = host.cachedLimits().find(({provider}) => provider === "pi:openai-codex");
    await host.invoke({type: "providerLimits", refresh: true});
    expect(host.cachedLimits().find(({provider}) => provider === "pi:openai-codex")).toEqual(firstPi);
  });

  it("reads local usage once across fork copies and ignores other history shapes", async () => {
    const {host, root, workspace} = await fixture();
    const timestamp = new Date(Date.now() - 60_000).toISOString();
    workspace.projects[0]?.conversations.push({id: removed, title: "Fork", archived: false});
    for (const id of [threadID, removed]) {
      const directory = join(root, "sessions", projectID, id);
      await mkdir(directory, {recursive: true});
      const rows = [
        {type: "session", id, version: 3},
        {type: "message", id: "forked", timestamp, message: {role: "assistant", provider: "openai", model: "gpt-5-mini",
          usage: {input: 10, output: 5, cacheRead: 20, cacheWrite: 8, cost: {total: 0.012}}}},
        {type: "message", id: "wrong-role", timestamp, message: {role: "user", usage: {totalTokens: 999}}},
      ];
      await writeFile(join(directory, "fixture.jsonl"), rows.map((row) => JSON.stringify(row)).join("\n") + "\n{");
    }
    const request: ProviderRequest = {type: "providerUsage", since: Date.now() - 3_600_000, projectID};
    expect(await host.invoke(request)).toEqual({type: "providerUsage", usage: [
      {provider: "openai", model: "gpt-5-mini", tokens: 43, input: 10, output: 5, cacheRead: 20, cacheWrite: 8,
        cost: 0.012, projectID, timestamp: Date.parse(timestamp)},
    ]});
  });
});

it("preserves T3 shell quoting and validates local endpoints", () => {
  expect(piLaunchArguments('--approve --system-prompt="read mode" --fixture wim\\ web'))
    .toEqual(["--approve", "--system-prompt", "read mode", "--fixture", "wim web"]);
  expect(() => piLaunchArguments("--model=fixture")).toThrow("controlled");
  expect(() => piLaunchArguments("--system-prompt")).toThrow("requires a value");
  expect(() => piLaunchArguments("prompt")).toThrow("positional");
  expect(normalizeLocalEndpoint("http://[::1]:9999/v1/")).toBe("http://[::1]:9999/v1");
  for (const input of ["http://127.0.0.1@evil.example/v1", "http://0x7f000001", "http://localhost?api-key=secret",
    "http://localhost/v1#", "http://localhost\\@outside.example"]) {
    expect(() => normalizeLocalEndpoint(input)).toThrow("loopback");
  }
});
