import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { interactionMode, runtimeMode } from "./contract";

type Mode = z.infer<typeof runtimeMode>;
type Interaction = z.infer<typeof interactionMode>;
type Environment = { origin: string; environmentId: string; maximumRuntimeMode: Mode };
type Credential = { token: string; sessionId: string };
const protocol = "2025-06-18";
const callback = "http://127.0.0.1/t3code-peer-link";
const maximumBody = 8 * 1024 * 1024;
const modeDenied = "The requested runtime mode exceeds the linked environment grant.";

export class LinkedError extends Error {
  constructor(readonly code: string, message: string, readonly permanent = false) {
    super(message);
    this.name = "LinkedError";
  }
}
export const unreadable = () => new LinkedError("unreadable", "The linked environment returned an unexpected response.");
const unauthenticated = () => new LinkedError("pairing_required", "The linked environment needs an active pairing grant.", true);

export function readCredential(token: string | undefined): Credential {
  if (!token || !/^[\w-]+\.[\w-]+$/.test(token) || token.length > 32_768) throw unauthenticated();
  try {
    const claims = z.object({
      sid: z.string().min(1), kind: z.literal("session"), method: z.literal("bearer-access-token"), plk: z.literal(1),
    }).parse(JSON.parse(Buffer.from(token.split(".")[0]!, "base64url").toString("utf8")));
    return { token, sessionId: claims.sid };
  } catch { throw unauthenticated(); }
}

const rpcReply = z.object({ id: z.number(), result: z.unknown() });
const textContent = z.object({ content: z.array(z.object({ text: z.string().optional() })).optional() });
const toolReply = textContent.extend({ isError: z.boolean().optional(), structuredContent: z.unknown().optional() });
const refusal = z.object({ code: z.string() });

async function readBody(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      length += next.value.length;
      if (length > maximumBody) throw unreadable();
      parts.push(next.value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(parts, length).toString("utf8");
}

function parseJSON(value: string): unknown {
  try { return JSON.parse(value); } catch { throw unreadable(); }
}

export class LinkedHTTP {
  constructor(private readonly fetcher: typeof fetch = fetch) {}

  private async send(origin: string, path: string, request: RequestInit, signal?: AbortSignal, timeout = 40_000) {
    try {
      const response = await this.fetcher(new URL(path, origin), {
        ...request, redirect: "error", credentials: "omit", cache: "no-store",
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        if (response.status === 401) throw unauthenticated();
        throw new LinkedError(`http_${response.status}`, `The linked environment returned HTTP ${response.status}.`, response.status === 403);
      }
      return { response, text: await readBody(response) };
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof LinkedError) throw error;
      throw new LinkedError("unavailable", "The linked environment did not answer.");
    }
  }

  private async verify(environment: Environment, signal?: AbortSignal) {
    const { text } = await this.send(environment.origin, "/.well-known/t3/environment", {}, signal);
    const identity = z.object({
      environmentId: z.string(), capabilities: z.object({ mcpModeLimitHeader: z.boolean().optional(), linkFence: z.boolean().optional() }),
    }).safeParse(parseJSON(text)).data;
    if (identity?.environmentId !== environment.environmentId) {
      throw new LinkedError("identity", "The address answered as a different T3 environment.", true);
    }
    if (!identity.capabilities.mcpModeLimitHeader || !identity.capabilities.linkFence) {
      throw new LinkedError("incompatible", "Update the linked environment to a T3 version that enforces peer link permissions.", true);
    }
  }

  private async oauth(environment: Environment, path: string, body: object | URLSearchParams, signal?: AbortSignal) {
    const form = body instanceof URLSearchParams;
    try {
      const { text } = await this.send(environment.origin, `/oauth/mcp/${path}`, {
        method: "POST", body: form ? body : JSON.stringify(body),
        headers: { "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json" },
      }, signal);
      return parseJSON(text);
    } catch (error) {
      if (error instanceof LinkedError && error.code === "http_400") {
        throw new LinkedError("pairing_rejected", "The linked environment refused the pairing request.", true);
      }
      throw error;
    }
  }

  async pair(environment: Environment, code: string, signal?: AbortSignal): Promise<string> {
    await this.verify(environment, signal);
    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const state = randomBytes(16).toString("base64url");
    const resource = new URL("/mcp", environment.origin).href;
    const registration = z.object({ client_id: z.string().min(1) }).parse(await this.oauth(environment, "register", {
      client_name: "HiveVibe Code", software_id: "t3code-peer-link", redirect_uris: [callback],
    }, signal));
    const decision = z.object({ redirectTo: z.string() }).parse(await this.oauth(environment, "decision", {
      authorization: {
        response_type: "code", client_id: registration.client_id, redirect_uri: callback,
        code_challenge: challenge, code_challenge_method: "S256", state, resource,
      },
      decision: { _tag: "pairing-code", access: environment.maximumRuntimeMode, code },
    }, signal));
    const redirect = URL.parse(decision.redirectTo);
    const receivedState = redirect?.searchParams.getAll("state");
    const codes = redirect?.searchParams.getAll("code");
    if (redirect) redirect.search = "";
    if (redirect?.href !== callback || receivedState?.length !== 1 || receivedState[0] !== state || codes?.length !== 1 || !codes[0]) {
      throw new LinkedError("pairing_rejected", "The linked environment refused the pairing request.", true);
    }
    const token = z.object({ access_token: z.string() }).parse(await this.oauth(environment, "token", new URLSearchParams({
      grant_type: "authorization_code", code: codes[0], redirect_uri: callback, client_id: registration.client_id,
      code_verifier: verifier, resource,
    }), signal));
    return readCredential(token.access_token).token;
  }

  async connect(environment: Environment, credential: Credential, mode: Mode, interaction: Interaction, signal?: AbortSignal) {
    await this.verify(environment, signal);
    const headers = new Headers({
      Accept: "application/json, text/event-stream", Authorization: `Bearer ${credential.token}`,
      "T3-Mode-Limit": `${mode}/${interaction}`, "Content-Type": "application/json",
    });
    const post = async (message: Record<string, unknown>) => this.send(environment.origin, "/mcp", {
      method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    }, signal);
    const initialized = await post({
      id: 0, method: "initialize", params: {
        protocolVersion: protocol, capabilities: {}, clientInfo: { name: "HiveVibe Code", version: "1" },
      },
    });
    const reply = parseReply(initialized, 0);
    const session = initialized.response.headers.get("MCP-Session-Id");
    if (!session || z.object({ protocolVersion: z.literal(protocol) }).safeParse(reply).success === false) throw unreadable();
    headers.set("MCP-Session-Id", session);
    headers.set("MCP-Protocol-Version", protocol);
    const close = async () => {
      try { await this.send(environment.origin, "/mcp", { method: "DELETE", headers }, undefined, 2000); } catch {}
    };
    try {
      await post({ method: "notifications/initialized" });
    } catch (error) { await close(); throw error; }
    return {
      close,
      call: async <T>(name: string, args: Record<string, unknown>, schema: z.ZodType<T>): Promise<T> => {
        const message = parseReply(await post({ id: 1, method: "tools/call", params: { name, arguments: args } }), 1);
        const reply = toolReply.safeParse(message).data;
        if (!reply) throw unreadable();
        const text = reply.content?.flatMap((item) => item.text ?? []).join("") ?? "";
        if (reply.isError) {
          const code = refusal.safeParse(reply.structuredContent).data?.code ?? refusal.safeParse(parseOptionalJSON(text)).data?.code;
          if (code === "runtime_mode_escalation_denied") throw new LinkedError(code, modeDenied, true);
          const permanent = ["thread_not_found", "run_not_found", "capability_denied", "invalid_request", "model_unavailable", "provider_unavailable"].includes(code ?? "");
          const status = permanent ? code! : "tool_error";
          throw new LinkedError(status, `The linked environment refused the request (${status}).`, permanent);
        }
        const decoded = schema.safeParse(reply.structuredContent ?? parseOptionalJSON(text));
        if (!decoded.success) throw unreadable();
        return decoded.data;
      },
    };
  }
}

function parseOptionalJSON(value: string) {
  try { return JSON.parse(value); } catch { return undefined; }
}

function parseReply(reply: { text: string; response: Response }, id: number): unknown {
  const bodies = reply.response.headers.get("Content-Type")?.includes("text/event-stream")
    ? reply.text.replaceAll("\r\n", "\n").split("\n\n").map((block) =>
      block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n"))
    : [reply.text];
  for (const body of bodies) {
    const result = rpcReply.safeParse(parseOptionalJSON(body)).data;
    if (result?.id === id && result.result !== undefined) return result.result;
  }
  throw unreadable();
}

export type LinkedConnection = Awaited<ReturnType<LinkedHTTP["connect"]>>;
