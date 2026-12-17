import assert from "node:assert/strict";
import { test } from "node:test";
import { cloudEnvironments, validEnvironmentID } from "./codex-environments.ts";

function login(routed = true) {
  return {
    async call<T>(method: string, params?: unknown): Promise<T> {
      switch (method) {
        case "account/read":
          return { account: { type: "chatgpt" }, workspaceRouting: routed ? { chatgptAccountId: "selected" } : null } as T;
        case "accountSession/list":
          assert.equal(routed, false);
          return { sessions: [
            { isActive: false, selectedWorkspaceAccountId: "other" },
            { isActive: true, selectedWorkspaceAccountId: "selected" },
          ] } as T;
        case "getAuthStatus":
          assert.deepEqual(params, { includeToken: true, refreshToken: false });
          return { authMethod: "chatgpt", authToken: "fixture-token" } as T;
        default: throw new Error("Unexpected request");
      }
    },
  };
}

test("Cloud loads published personal and shared environments once by ID, following each scope's cursors", async () => {
  const personal = { id: "asenvcfg_front", name: "Frontend", status: "ready", versionRevision: 2, latestReadyVersionId: "v2" };
  const team = { ...personal, id: "ws~asenvcfg_api", name: "API", status: "pending" };
  const pages = [
    { data: [{ ...personal, id: "asenvcfg_base" }, { ...personal, id: "setup", versionRevision: 1 }], nextCursor: "a+b&c" },
    { data: [personal, { ...team, status: "draft" }, { ...team, status: "archived" }, { ...team, latestReadyVersionId: null }] },
    { data: [personal, team, { ...team, id: "--remote" }] },
  ];
  const queries: string[] = [];
  const result = await cloudEnvironments(login(), async (url, init) => {
    const target = new URL(String(url));
    assert.equal(target.origin + target.pathname, "https://codex-cloud-backend.chatgpt.com/v2/environment-configs");
    assert.equal(init?.redirect, "error");
    assert.deepEqual(init.headers, {
      authorization: "Bearer fixture-token", "chatgpt-account-id": "selected", "x-openai-product-sku": "codex",
    });
    queries.push(target.search);
    return Response.json(pages.shift());
  });
  assert.deepEqual(queries, [
    "?scope=user&limit=100&omitDraft=true", "?scope=user&limit=100&omitDraft=true&cursor=a%2Bb%26c",
    "?scope=workspace&limit=100&omitDraft=true",
  ]);
  assert.deepEqual(result, { environments: [
    { id: personal.id, name: "Frontend", shared: false }, { id: team.id, name: "API", shared: true },
  ] });
});

test("Cloud reads the active session when routing is absent and never requests a token for an API key", async () => {
  const result = await cloudEnvironments(login(false), async (_, init) => {
    assert.equal(new Headers(init?.headers).get("chatgpt-account-id"), "selected");
    return Response.json({ data: [] });
  });
  assert.deepEqual(result, { environments: [] });
  const apiKey = { async call<T>(method: string) {
    assert.equal(method, "account/read");
    return { account: { type: "apiKey" } } as T;
  } };
  assert.deepEqual(await cloudEnvironments(apiKey, async () => assert.fail()), { error: "signed_out" });
});

test("Cloud rejects invalid IDs, oversized pages and repeated cursors without returning a partial catalog", async () => {
  for (const input of [undefined, null, "", "asenvcfg_base", "--help", "id\n--env", "../path"]) {
    assert.equal(validEnvironmentID(input), false);
  }
  await assert.rejects(cloudEnvironments(login(), async () => Response.json({ data: [], nextCursor: "same" })), /cursor/);
  await assert.rejects(cloudEnvironments(login(), async () => new Response("x".repeat(1024 * 1024 + 1))), /too large/);
  assert.deepEqual(await cloudEnvironments(login(), async () => new Response("private", { status: 401 })), { error: "signed_out" });
});
