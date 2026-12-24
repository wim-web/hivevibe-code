import { fixturePi } from "../scripts/fixtures/pi-cli.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { ambientKey, codexCredential, codexModel, commitSubject, nexusKey, otherLoginRoutes, replyText } from "./fixtures/saved-login-upstream.ts";

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "pi-saved-login-"));
  const loginDir = join(root, "login");
  const agentDir = join(root, "workspace-agent");
  const requests = join(root, "requests");
  const efforts = join(root, "efforts");
  const authPath = join(loginDir, "auth.json");
  const children = new Set<{ child: ChildProcess; closed: Promise<unknown[]> }>();
  const rotated = codexCredential({ state: "rotated" });
  const secrets = new Set([ambientKey, rotated.access, rotated.refresh]);
  for (const directory of [loginDir, agentDir]) mkdirSync(directory, { mode: 0o700 });
  t.after(async () => {
    for (const worker of children) worker.child.kill();
    await Promise.all([...children].map(({ closed }) => closed));
    rmSync(root, { recursive: true, force: true });
  });

  const profile = (accountId = "") => createHash("sha256").update(loginDir + "\0" + accountId).digest("hex");
  function auth(credentials: Record<string, { type?: string; key?: string; access?: string; refresh?: string; [field: string]: unknown }>) {
    for (const { access, refresh } of Object.values(credentials)) {
      if (access) secrets.add(access);
      if (refresh) secrets.add(refresh);
    }
    writeFileSync(authPath, JSON.stringify(credentials), { mode: 0o600 });
  }
  function assertPrivate(text: string, location: string) {
    for (const secret of secrets) assert(!text.includes(secret), `Fixture credential in ${location}`);
  }
  function start(type: string, overrides: Record<string, unknown> = {}, apiKey?: string) {
    if (apiKey) secrets.add(apiKey);
    const threadID = randomUUID();
    const sessionDir = join(root, threadID);
    const child = spawn(process.execPath, [
      "--import", join(import.meta.dirname, "fixtures", "saved-login-upstream.ts"),
      join(import.meta.dirname, "worker.ts"),
    ], {
      cwd: root,
      env: {
        PATH: "/usr/bin:/bin",
        HOME: root,
        TMPDIR: root,
        HVC_PI_BINARY: fixturePi({ directory: root, preload: join(import.meta.dirname, "fixtures", "saved-login-upstream.ts"),
          env: { HVC_OAUTH_FIXTURE_LOG: requests, HVC_OAUTH_FIXTURE_EFFORT_LOG: efforts } }).binary, PI_CODING_AGENT_DIR: agentDir,
        HVC_LOGIN_DIR: loginDir,
        HVC_OAUTH_FIXTURE_LOG: requests,
        HVC_OAUTH_FIXTURE_EFFORT_LOG: efforts,
        PI_OFFLINE: "1",
        PI_TELEMETRY: "0",
        OPENAI_API_KEY: ambientKey,
        FIREWORKS_API_KEY: ambientKey,
        ANTHROPIC_API_KEY: ambientKey,
        COPILOT_GITHUB_TOKEN: ambientKey,
      },
      timeout: 10_000,
    });
    const closed = once(child, "close");
    const worker = { child, closed };
    children.add(worker);
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    let stderr = "";
    child.stderr.setEncoding("utf8").on("data", (text: string) => { stderr += text; });
    const send = (command: unknown) => child.stdin.write(JSON.stringify(command) + "\n");
    const decode = (line: string) => {
      assertPrivate(line, "worker stdout");
      const event = JSON.parse(line);
      if (event.type === "credential" && apiKey) {
        send({ type: "credentialResult", requestID: event.requestID, exists: true,
          key: event.operation === "read" ? apiKey : undefined });
        return event;
      }
      assert.notEqual(event.type, "credential", "Saved Pi login requested Keychain IPC");
      return event;
    };
    async function receive(target: string) {
      for (;;) {
        const { value, done } = await lines.next();
        assert(!done, "Worker exited before " + target);
        const event = decode(value);
        if (event.type === target) return event;
        assert.notEqual(event.type, "fatal", event.error);
      }
    }
    async function close(expectedCode = 0) {
      child.stdin.end();
      for await (const line of lines) decode(line);
      const [code, signal] = await closed;
      children.delete(worker);
      assertPrivate(stderr, "worker stderr");
      assert.equal(signal, null);
      assert.equal(code, expectedCode, stderr);
      if (existsSync(sessionDir)) {
        for (const name of readdirSync(sessionDir)) {
          assertPrivate(readFileSync(join(sessionDir, name), "utf8"), "saved history");
        }
      }
    }
    send({
      type, cwd: root, threadID, sessionDir, toolPermission: "fullAccess",
      config: {
        provider: "pi:openai-codex", model: codexModel, contextWindow: 8192,
        piLoginProfile: profile(codexCredential().accountId),
        ...overrides,
      },
      patch: "+use saved Pi login",
      style: "conventional_commits",
    });
    return {
      receive, close,
      prompt(text = "First saved-login message") {
        const turnID = randomUUID();
        send({ type: "prompt", turnID, text });
        return receive("finished");
      },
    };
  }
  return {
    auth, authPath, root, start, profile,
    models(providers: object) {
      writeFileSync(join(loginDir, "models.json"), JSON.stringify({ providers }));
    },
    catalog() {
      const reply = execFileSync(process.execPath, [join(import.meta.dirname, "pi-catalog.ts")], {
        input: '{"type":"catalog"}\n', encoding: "utf8", timeout: 10_000,
        env: { HVC_PI_BINARY: fixturePi({ directory: root }).binary, HOME: root, HVC_LOGIN_DIR: loginDir, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_TELEMETRY: "0" },
      });
      return JSON.parse(reply).providers as { id: string; name: string; models: { id: string; levels: string[] }[] }[];
    },
    requestLog: () => existsSync(requests) ? readFileSync(requests, "utf8").trim().split("\n") : [],
    effortLog: () => existsSync(efforts) ? readFileSync(efforts, "utf8").trim().split("\n") : [],
  };
}

test("Saved Pi login answers the first message and drafts a commit without Keychain IPC", { timeout: 15_000 }, async (t) => {
  const pi = fixture(t);
  pi.auth({ "openai-codex": codexCredential() });
  const worker = pi.start("open");
  assert.deepEqual((await worker.receive("ready")).messages, []);
  const finished = await worker.prompt();
  assert.equal(finished.error, undefined);
  assert.deepEqual(finished.messages.map(({ role, text }: { role: string; text: string }) => [role, text]), [
    ["user", "First saved-login message"],
    ["assistant", replyText],
  ]);
  const denied = await worker.prompt("Reject my login");
  assert.match(denied.error, /Token revoked: Bearer \[Pi login token removed\]/);
  await worker.close();

  const commit = pi.start("generateCommitMessage");
  assert.equal((await commit.receive("commitMessage")).text, commitSubject);
  await commit.close();
  assert.deepEqual(pi.requestLog(), ["codex", "codex", "codex"]);
});

test("Each model runs at an effort it offers, with a default when none is chosen", { timeout: 15_000 }, async (t) => {
  const pi = fixture(t);
  pi.auth({ "openai-codex": codexCredential() });
  const worker = pi.start("open");
  const { thinkingLevels } = await worker.receive("modelCatalog");
  // Sol has no off level. Pi sends minimal to ChatGPT models as low, so minimal is left out as well.
  assert.deepEqual(thinkingLevels["pi:openai-codex"]["gpt-6.2-sol"], ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(thinkingLevels["pi:openai-codex"][codexModel], ["off", "low", "medium", "high", "xhigh", "max"]);
  await worker.receive("ready");
  assert.equal((await worker.prompt()).error, undefined);
  await worker.close();

  const chosen = pi.start("open", { thinkingLevel: "high" });
  await chosen.receive("ready");
  assert.equal((await chosen.prompt()).error, undefined);
  await chosen.close();

  const commit = pi.start("generateCommitMessage");
  assert.equal((await commit.receive("commitMessage")).text, commitSubject);
  await commit.close();
  // Conversations default to Pi's medium, commit messages to T3 Code's low.
  assert.deepEqual(pi.effortLog(), ["medium", "high", "low"]);
});

for (const { provider, access, model } of otherLoginRoutes) {
  test(`Pi's saved ${provider} login sends the first message`, { timeout: 10_000 }, async (t) => {
    const pi = fixture(t);
    pi.auth({ [provider]: { type: "oauth", access, refresh: "fixture-refresh", expires: Date.now() + 3_600_000 } });
    const worker = pi.start("open", { provider: "pi:" + provider, model, piLoginProfile: pi.profile() });
    await worker.receive("ready");
    const result = await worker.prompt();
    assert.equal(result.error, undefined);
    assert.equal(result.messages.at(-1)?.text, replyText);
    assert.deepEqual(pi.requestLog(), [provider]);
    await worker.close();
  });
}

test("An API-key worker publishes only its own route's models", { timeout: 10_000 }, async (t) => {
  const pi = fixture(t);
  const worker = pi.start("open", { provider: "openai", model: "gpt-5.4-mini" });
  const { models } = await worker.receive("modelCatalog");
  assert.deepEqual(Object.keys(models), ["openai"]);
  assert.equal(typeof models.openai["gpt-5.4-mini"], "string");
  await worker.receive("ready");
  await worker.close();
  assert.deepEqual(pi.requestLog(), []);
  assert(!existsSync(pi.authPath));

  // Any Pi provider with an API key opens on its "pi-key:" route.
  const zen = pi.start("open", { provider: "pi-key:opencode", model: "kimi-k3" });
  assert.deepEqual(Object.keys((await zen.receive("modelCatalog")).models), ["pi-key:opencode"]);
  await zen.receive("ready");
  await zen.close();
});

test("Fireworks catalog, preflight and RPC selection agree on CLI models without models.json", { timeout: 30_000 }, async t => {
  const pi = fixture(t);
  const provider = "pi-key:fireworks";
  const fireworks = pi.catalog().find(p => p.id === "fireworks")!;
  for (const name of ["deepseek-v4p1-flash-1214", "minimax-m4", "kimi-k3p1-pro"]) {
    const model = "accounts/fireworks/models/" + name;
    const entry = fireworks.models.find(m => m.id === model);
    assert(entry && entry.levels.includes("max"), model);
    const worker = pi.start("open", { provider, model, thinkingLevel: "max" });
    const { thinkingLevels } = await worker.receive("modelCatalog");
    assert.deepEqual(thinkingLevels[provider][model], entry.levels);
    await worker.receive("ready");
    await worker.close();
  }
  assert.deepEqual(pi.requestLog(), []);
  assert(!existsSync(pi.authPath));
});

test("Pi adds Nexus Auto from models.json to Fireworks and uses only the Keychain key", { timeout: 10_000 }, async (t) => {
  const pi = fixture(t);
  const marker = join(pi.root, "command-ran");
  const headers = { "x-secret": `!touch '${marker}'` };
  pi.models({ fireworks: {
    apiKey: "fixture-file-key", headers,
    models: [{ id: "auto", name: "Nexus Auto", reasoning: true, input: ["text", "image"], headers,
      contextWindow: 1_048_575, maxTokens: 131_072, compat: { sendSessionAffinityHeaders: true } }],
    modelOverrides: { auto: { headers } },
  } });
  const provider = "pi-key:fireworks";
  const worker = pi.start("open", { provider, model: "auto", thinkingLevel: "high" }, nexusKey);
  const { models } = await worker.receive("modelCatalog");
  assert.equal(models[provider].auto, "Nexus Auto");
  assert(Object.keys(models[provider]).length > 1);
  assert.equal((await worker.receive("ready")).supportsImages, true);
  const result = await worker.prompt();
  assert.equal(result.error, undefined);
  assert.equal(result.messages.at(-1)?.text, replyText);
  assert.deepEqual(pi.requestLog(), ["fireworks-nexus"]);
  await worker.close();
  assert(!existsSync(marker));
});

test("models.json cannot redirect a built-in provider's credentials", async (t) => {
  const pi = fixture(t);
  pi.models({ fireworks: { models: [{ id: "auto", baseUrl: "https://elsewhere.invalid" }] } });
  const worker = pi.start("open", { provider: "pi-key:fireworks", model: "auto" });
  assert.match((await worker.receive("fatal")).error, /models.json/);
  await worker.close(1);
  assert.deepEqual(pi.requestLog(), []);
});

test("a models.json provider accepts its catalog ID only while the endpoint matches", async t => {
  const pi = fixture(t);
  const gateway = { name: "Team", baseUrl: "https://gateway.invalid/v1", api: "openai-responses",
    apiKey: "!false", models: [{ id: "team-model" }] };
  pi.models({ team: gateway });
  const team = pi.catalog().find(p => p.name === "Team (gateway.invalid)")!;
  const config = { provider: "pi-key:" + team.id, model: "team-model" };
  const worker = pi.start("open", config, "fixture-gateway-key");
  await worker.receive("ready");
  const result = await worker.prompt();
  assert.equal(result.error, undefined);
  assert.equal(result.messages.at(-1)?.text, replyText);
  await worker.close();

  pi.models({ team: { ...gateway, baseUrl: "https://changed.invalid/v1" } });
  const stale = pi.start("open", config);
  await stale.receive("fatal");
  await stale.close(1);
  assert.deepEqual(pi.requestLog(), ["team"]);
});

test("Saved-login routes fail closed with a missing profile, wrong account or stored API key", { timeout: 15_000 }, async (t) => {
  const pi = fixture(t);
  const wrong = pi.start("open", { piLoginProfile: undefined });
  pi.auth({ "openai-codex": codexCredential() });
  await wrong.receive("ready");
  assert.match((await wrong.prompt()).error, /Sign in again in Settings › Providers/);
  await wrong.close();

  const worker = pi.start("open");
  await worker.receive("ready");
  pi.auth({ "openai-codex": codexCredential({ accountId: "different-account" }) });
  const finished = await worker.prompt();
  assert.match(finished.error, /Sign in again in Settings › Providers/);
  assert.deepEqual(finished.messages, []);
  await worker.close();

  const direct = pi.start("open", { provider: "pi:openai", model: "gpt-5.4-mini", piLoginProfile: pi.profile() });
  await direct.receive("ready");
  assert.match((await direct.prompt()).error, /Sign in again in Settings › Providers/);
  pi.auth({ openai: { type: "api_key", key: "!touch executed-auth-command" } });
  assert.match((await direct.prompt()).error, /Sign in again in Settings › Providers/);
  await direct.close();
  assert.deepEqual(pi.requestLog(), []);
  assert(!existsSync(join(pi.root, "executed-auth-command")));
});

test("CLI refresh persists a rotated credential and never sends with revoked or switched auth", { timeout: 15_000 }, async (t) => {
  const pi = fixture(t);
  const otherCredential = { type: "api_key", key: "fixture-unrelated-key" };
  for (const state of ["revoked", "malformed", "switched", "expired"]) {
    const saved = codexCredential({ state });
    pi.auth({ "openai-codex": saved, openai: otherCredential });
    const worker = pi.start("open");
    await worker.receive("ready");
    const result = await worker.prompt();
    await worker.close();
    const auth = JSON.parse(readFileSync(pi.authPath, "utf8"));
    assert.deepEqual(auth.openai, otherCredential);
    if (state === "expired") {
      assert.equal(result.error, undefined);
      assert.equal(result.messages.at(-1).text, replyText);
      assert.equal(auth["openai-codex"].access, codexCredential({ state: "rotated" }).access);
      assert.equal(auth["openai-codex"].refresh, codexCredential({ state: "rotated" }).refresh);
    } else {
      assert.match(result.error, /Sign in again in Settings › Providers/);
      assert.deepEqual(auth["openai-codex"], saved);
    }
  }
  assert.deepEqual(pi.requestLog(), ["refresh", "refresh", "refresh", "refresh", "codex"]);
});
