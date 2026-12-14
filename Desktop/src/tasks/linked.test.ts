import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { newID } from "../domain";
import type { CredentialVault } from "../providers/credentials";
import type { RemoteStart } from "./contract";
import { LinkedHTTP } from "./linked-http";
import { LinkedDelegationClient } from "./linked";

const environment = {
  environmentId: "fixture-box", label: "Build fixture", origin: "https://build-fixture.example",
  maximumRuntimeMode: "approval-required",
  projects: [{ projectId: "repo-fixture", workspaceRoot: "/fixture/checkout", repository: "owner/repo",
    allowSharedCheckout: true, worktree: { baseRef: "origin/main", startFromOrigin: true } }],
};
const protocolVersion = "2025-06-18";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const token = (sid: string) =>
  Buffer.from(JSON.stringify({ sid, kind: "session", method: "bearer-access-token", plk: 1 })).toString("base64url") + ".fixture";
const close: (() => void)[] = [];
afterEach(() => close.splice(0).forEach((cleanup) => cleanup()));
const json = (value: unknown, init?: ResponseInit) => new Response(JSON.stringify(value), init);
type FixtureRun = { runId: string; ordinal: number; status: string; executedModel?: string };

function peerFixture() {
  const root = mkdtempSync(join(tmpdir(), "hvc-linked-fixture-"));
  close.push(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "linked-environments.json"), JSON.stringify([environment]));
  let stored = token("original-grant");
  const vault: CredentialVault = {
    exists: async () => !!stored, get: async () => stored,
    set: async (_account, value) => { stored = value; }, remove: async () => { stored = ""; },
  };
  const state = {
    identity: environment.environmentId, fence: true, loseLaunch: false, loseCancel: false, hasThread: false, pending: false,
    threadId: "", launch: [] as Record<string, unknown>[], interrupt: [] as Record<string, unknown>[],
    bearer: [] as string[], limits: [] as string[], cancelled: false, outputReads: [] as string[],
    status: "running", continuation: "", pairingState: "", pkceChallenge: "", pkceVerifier: "",
  };
  const fetcher: typeof fetch = async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    expect(url.origin).toBe(environment.origin);
    expect(options?.redirect).toBe("error");
    const headers = new Headers(options?.headers);
    if (headers.has("Authorization")) state.bearer.push(headers.get("Authorization")!);
    if (headers.has("T3-Mode-Limit")) state.limits.push(headers.get("T3-Mode-Limit")!);
    if (url.pathname === "/.well-known/t3/environment") {
      return json({ environmentId: state.identity, capabilities: { mcpModeLimitHeader: true, linkFence: state.fence } });
    }
    if (url.pathname.startsWith("/oauth/mcp/")) {
      if (url.pathname.endsWith("/register")) return json({ client_id: "fixture-client" });
      if (url.pathname.endsWith("/decision")) {
        const { authorization, decision } = JSON.parse(String(options?.body));
        state.pairingState = authorization.state;
        state.pkceChallenge = authorization.code_challenge;
        expect(decision).toMatchObject({ _tag: "pairing-code", code: "fixture-code", access: "approval-required" });
        return json({ redirectTo: authorization.redirect_uri + "?code=exchange-code&state=" + authorization.state });
      }
      const body = new URLSearchParams(String(options?.body));
      state.pkceVerifier = body.get("code_verifier")!;
      expect(body.get("code")).toBe("exchange-code");
      return json({ access_token: token("paired-grant") });
    }
    expect(url.pathname).toBe("/mcp");
    if (options?.method === "DELETE") return new Response(null, { status: 204 });
    const rpc = JSON.parse(String(options?.body));
    if (rpc.method === "initialize") return json({ id: 0, result: { protocolVersion } }, { headers: { "MCP-Session-Id": "fixture-session" } });
    expect(headers.get("MCP-Session-Id")).toBe("fixture-session");
    if (rpc.method === "notifications/initialized") return new Response(null, { status: 202 });
    const { name, arguments: args } = rpc.params;
    const response = (structuredContent: object, isError?: boolean) => json({ id: 1, result: { structuredContent, isError } });
    if (name === "t3_project_read") return response({ id: "repo-fixture", workspaceRoot: "/fixture/checkout" });
    if (name === "orchestrator_capabilities") {
      const capabilities = {
        runtimeMode: "full-access", interactionMode: "default", providers: [{
          providerInstanceId: "codex-fixture", driverKind: "codex", displayName: "Build Codex", canRunChildTask: true,
          models: [{ id: "fixture-model", options: [{ id: "effort", values: ["high", "low"], default: "low" }] }],
        }],
      };
      return new Response("event: message\r\ndata: " + JSON.stringify({ id: 1, result: { content: [{ text: JSON.stringify(capabilities) }] } }) + "\r\n\r\n", {
        headers: { "Content-Type": "text/event-stream" },
      });
    }
    if (name === "t3_thread_launch") {
      state.launch.push(args);
      state.hasThread = true;
      state.threadId = "mcp:launch:" + hash(JSON.stringify([`client:${stored === token("paired-grant") ? "paired-grant" : "original-grant"}`, args.clientRequestId]));
      if (state.loseLaunch) { state.loseLaunch = false; throw new Error("Fixture dropped launch response"); }
      return response({ threadId: state.threadId, projectId: "repo-fixture", runId: "run-1" });
    }
    if (name === "t3_thread_interrupt") {
      state.interrupt.push(args);
      state.status = "cancelled";
      if (state.loseCancel) { state.loseCancel = false; throw new Error("Fixture dropped interrupt response"); }
      return response({ threadId: state.threadId });
    }
    if (name === "t3_thread_wait") {
      expect(args.untilDelegatedWorkSettled).toBe(true);
      expect(args.runId).toBe("run-1");
      return response({
        threadId: state.threadId, runId: "run-1", status: state.status,
        timedOut: state.continuation === "running",
        resultRun: state.continuation === "completed" ? { runId: "continuation", status: "completed" } : undefined,
      });
    }
    if (name === "t3_pending_request") return response({ requestIds: state.pending ? ["question-fixture"] : [] });
    if (name !== "t3_thread_read") throw new Error("Unexpected fixture operation: " + name);
    if (!state.hasThread || args.threadId !== state.threadId) return response({ code: "thread_not_found" }, true);
    const recent: FixtureRun[] = [{ runId: "run-1", ordinal: 1, status: state.status, executedModel: "reported-model" }];
    if (state.continuation) recent.push({ runId: "continuation", ordinal: 2, status: state.continuation });
    recent.push({ runId: "unrelated", ordinal: 3, status: "completed" });
    const runId = state.continuation === "completed" ? "continuation" : "run-1";
    const thread = { threadId: state.threadId, projectId: "repo-fixture", pendingRequestCount: state.pending ? 1 : 0 };
    if (args.itemId) {
      state.outputReads.push(args.itemId);
      return response({
        thread, recentRuns: [], hasMore: false, items: [{
          itemId: args.itemId, runId, type: "assistant_message",
          text: args.textOffset ? " run result" : "Original", textTruncated: args.textOffset === 0,
          nextTextOffset: args.textOffset === 0 ? 8 : undefined,
        }],
      });
    }
    return response({
      thread, recentRuns: recent.map((r) => ({ ...r, providerInstanceId: "codex-fixture", model: "fixture-model" })), hasMore: false,
      items: args.limit === 100 ? [
        { itemId: "right-reply", type: "assistant_message", runId, textTruncated: false },
        { itemId: "wrong-reply", type: "assistant_message", runId: "unrelated", textTruncated: false },
      ] : [],
    });
  };
  const client = () => new LinkedDelegationClient(root, { http: new LinkedHTTP(fetcher), vault });
  const request = (patch: Partial<RemoteStart> = {}): RemoteStart => ({
    address: { environmentId: environment.environmentId, taskId: newID() }, repository: "owner/repo",
    providerInstanceId: "codex-fixture", model: "fixture-model", options: { effort: "high" },
    task: "Read literal $HOME and `git status` in the test fixture.", title: "Peer fixture",
    isolation: "shared", runtimeMode: "approval-required", interactionMode: "plan", ...patch,
  });
  return { client, request, state, putGrant: (sid: string) => { stored = token(sid); } };
}

test("linked launches preserve their receipt and exact request when the first reply is lost", async () => {
  const peer = peerFixture();
  peer.state.loseLaunch = true;
  const request = peer.request({ isolation: "worktree" });
  await expect(peer.client().start(request)).rejects.toMatchObject({ code: "unavailable" });
  const run = await peer.client().start(request);
  expect(run).toMatchObject({ status: "running", runId: "run-1", taskId: request.address.taskId, executedModel: "reported-model" });
  expect(run.child?.link).toContain("/threads/fixture-box/mcp");
  expect(peer.state.launch).toHaveLength(2);
  expect(peer.state.launch[0]).toEqual(peer.state.launch[1]);
  expect(peer.state.launch[0]).toMatchObject({
    message: request.task, runtimeMode: "approval-required", interactionMode: "plan",
    workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
    modelSelection: { instanceId: "codex-fixture", model: "fixture-model", options: [{ id: "effort", value: "high" }] },
  });
  peer.state.status = "completed";
  peer.state.continuation = "running";
  expect(await peer.client().status(request.address)).toMatchObject({ status: "waiting" });
  peer.state.continuation = "completed";
  expect(await peer.client().status(request.address)).toMatchObject({
    status: "completed", runId: "continuation", summary: "Original run result",
  });
  expect(peer.state.outputReads).toEqual(["right-reply", "right-reply"]);
  await expect(peer.client().start({ ...request, task: "Modified task" })).rejects.toMatchObject({ code: "changed_task" });
  peer.putGrant("replacement-grant");
  await expect(peer.client().status(request.address)).rejects.toMatchObject({ code: "changed_grant" });
});

test("linked cancellation finds an in-flight child even without a launch reply", async () => {
  const peer = peerFixture();
  const request = peer.request();
  peer.state.loseLaunch = true;
  peer.state.loseCancel = true;
  await expect(peer.client().start(request)).rejects.toMatchObject({ code: "unavailable" });
  await expect(peer.client().cancel(request.address, "first reason")).rejects.toMatchObject({ code: "unavailable" });
  expect(await peer.client().cancel(request.address, "different reason")).toMatchObject({ status: "cancelled" });
  expect(peer.state.launch).toHaveLength(1);
  expect(peer.state.interrupt).toEqual([expect.objectContaining({ reason: "first reason", stop: true })]);
});

test("proves peer identity and fencing before exposing authorization, then caps inherited runtime", async () => {
  const peer = peerFixture();
  const request = peer.request({ runtimeMode: "full-access" });
  await expect(peer.client().start(request)).rejects.toMatchObject({ code: "mode_not_granted" });
  await expect(peer.client().start(peer.request({ projectId: "other-project" }))).rejects.toMatchObject({ code: "project_not_granted" });
  expect(peer.state.bearer).toEqual([]);
  peer.state.identity = "unrelated";
  await expect(peer.client().start({ ...request, inheritsRuntimeMode: true })).rejects.toMatchObject({ code: "identity" });
  expect(peer.state.bearer).toEqual([]);
  peer.state.identity = environment.environmentId;
  peer.state.fence = false;
  await expect(peer.client().capabilities(environment.environmentId)).rejects.toMatchObject({ code: "incompatible" });
  expect(peer.state.bearer).toEqual([]);
  peer.state.fence = true;
  const launched = await peer.client().start({ ...request, inheritsRuntimeMode: true });
  expect(peer.state.limits).toContain("approval-required/plan");
  expect(peer.state.launch[0]).not.toHaveProperty("runtimeMode");
  expect(await peer.client().threadLink(environment.environmentId, launched.child!.threadId)).toBe(launched.child?.link);
  expect(await peer.client().threadLink(environment.environmentId, "deleted")).toBeUndefined();
});

test("pairing uses PKCE and read-only capabilities honor the configured grant", async () => {
  const peer = peerFixture();
  await peer.client().pair(environment.environmentId, "fixture-code");
  expect(peer.state.pairingState).not.toBe("");
  expect(peer.state.pkceChallenge).toBe(createHash("sha256").update(peer.state.pkceVerifier).digest("base64url"));
  const capabilities = await peer.client().capabilities(environment.environmentId);
  expect(peer.state.bearer.every((value) => value === "Bearer " + token("paired-grant"))).toBe(true);
  expect(capabilities.isolationModes).toEqual(["shared", "worktree"]);
  expect(capabilities.providers[0]).toMatchObject({
    runtimeModes: ["approval-required"], models: [{ id: "fixture-model", options: [{ id: "effort", currentValue: "low" }] }],
  });
});
