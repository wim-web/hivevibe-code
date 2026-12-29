import type { JsonRpcProcess } from "./json-rpc.ts";

type Environment = { id: string; name: string; shared: boolean };
type Entry = { id?: unknown; name?: unknown; status?: unknown; versionRevision?: unknown; latestReadyVersionId?: unknown };
type Page = { data?: Entry[]; nextCursor?: unknown };

export function validEnvironmentID(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.~-]{0,255}$/.test(id) && id !== "asenvcfg_base";
}

async function pageData(response: Response): Promise<Page> {
  if (!response.ok || !response.body) throw new Error("Cloud catalog unavailable.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > 1024 * 1024) throw new Error("Cloud catalog page too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

// Mirrors codex-rs/cloud-client/src/environments.rs. This endpoint is internal to
// the CLI. Keep the selected ChatGPT login in the short-lived helper process.
export async function cloudEnvironments(rpc: Pick<JsonRpcProcess, "call">, request = fetch) {
  const signal = AbortSignal.timeout(10_000);
  const account = await rpc.call<{ account?: { type: string }; workspaceRouting?: { chatgptAccountId: string } }>(
    "account/read", { refreshToken: false }, { signal });
  if (account.account?.type !== "chatgpt") return { error: "signed_out" };
  let accountID = account.workspaceRouting?.chatgptAccountId;
  if (!accountID) {
    const { sessions } = await rpc.call<{ sessions: { isActive: boolean; selectedWorkspaceAccountId?: string }[] }>(
      "accountSession/list", { refreshWorkspaceMetadata: false }, { signal });
    accountID = sessions.find(session => session.isActive)?.selectedWorkspaceAccountId;
  }
  if (!accountID) return { error: "unavailable" };
  const auth = await rpc.call<{ authMethod?: string; authToken?: string }>(
    "getAuthStatus", { includeToken: true, refreshToken: false }, { signal });
  if (!auth.authToken || (auth.authMethod !== "chatgpt" && auth.authMethod !== "chatgptAuthTokens")) {
    return { error: "signed_out" };
  }
  const headers = {
    authorization: "Bearer " + auth.authToken, "chatgpt-account-id": accountID, "x-openai-product-sku": "codex",
  };
  const saved = new Map<string, Environment>();
  for (const scope of ["user", "workspace"]) {
    const url = new URL("https://codex-cloud-backend.chatgpt.com/v2/environment-configs");
    url.search = new URLSearchParams({ scope, limit: "100", omitDraft: "true" }).toString();
    const seen = new Set<string>();
    for (;;) {
      const response = await request(url, { headers, signal, redirect: "error" });
      if (response.status === 401) return { error: "signed_out" };
      const { data, nextCursor } = await pageData(response);
      if (!Array.isArray(data)) throw new Error("Invalid Cloud catalog.");
      for (const item of data) {
        // A failed or pending update can still have a published, runnable version.
        if (!validEnvironmentID(item?.id) || saved.has(item.id) || typeof item.name !== "string" || !item.name.trim()
          || item.name.length > 512 || typeof item.versionRevision !== "number" || item.versionRevision <= 1
          || typeof item.latestReadyVersionId !== "string" || !item.latestReadyVersionId
          || (item.status !== "ready" && item.status !== "pending" && item.status !== "failed")) continue;
        saved.set(item.id, { id: item.id, name: item.name.trim(), shared: scope === "workspace" });
      }
      if (nextCursor == null) break;
      if (typeof nextCursor !== "string" || !nextCursor || seen.has(nextCursor)) throw new Error("Invalid Cloud cursor.");
      seen.add(nextCursor);
      url.searchParams.set("cursor", nextCursor);
    }
  }
  return { environments: [...saved.values()] };
}
