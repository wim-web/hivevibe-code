// Loaded only in an isolated, offline CLI with no project, user extensions or stored credentials.
import { createInterface } from "node:readline";
import { piPipe } from "./pi-pipe.ts";
import type { AuthInteraction, Credential, OAuthCredential, PiModel, PiProvider } from "./pi-protocol.ts";

interface Login {
  name: string;
  login?(interaction: AuthInteraction, options?: { agentName: string }): Promise<Credential>;
}
interface Provider {
  id: string;
  name: string;
  auth: { apiKey?: Login; oauth?: Login & { refresh(current: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> } };
  getModels(): PiModel[];
  getDefaultModelId?(): string | undefined;
}
interface Registry {
  getAll(): PiModel[];
  getProvider(id: string): Provider | undefined;
  refresh(options: { allowNetwork: false }): Promise<unknown>;
  getError(): string | undefined;
}
interface ProviderExtension {
  on(event: "session_start", handler: (event: unknown, context: { modelRegistry: Registry }) => void): void;
}

// A single secret can use the native key field. Multi-step entries use Pi's own questions.
async function asksOnlyForKey(method: Login) {
  const controller = new AbortController();
  let prompts = 0;
  let notified = false;
  try {
    const credential = await Promise.race([
      method.login!({
        signal: controller.signal,
        async prompt(prompt) {
          if (++prompts > 1 || prompt.type !== "secret") throw new Error();
          return "hvc-catalog-probe";
        },
        notify() { notified = true; },
      }),
      new Promise<never>((_, reject) => setTimeout(reject, 2000).unref()),
    ]);
    return prompts === 1 && !notified && credential?.type === "api_key" &&
      credential.key === "hvc-catalog-probe" && credential.env === undefined;
  } catch {
    return false;
  } finally {
    controller.abort();
  }
}

async function catalog(registry: Registry, ids: string[], probe: boolean): Promise<PiProvider[]> {
  const names = new Set([...registry.getAll().map(model => model.provider), ...ids]);
  const providers = [...names].flatMap(id => registry.getProvider(id) ?? []);
  return Promise.all(providers.map(async provider => {
    const { apiKey, oauth } = provider.auth;
    return {
      id: provider.id, name: provider.name, defaultModel: provider.getDefaultModelId?.(),
      oauth: oauth?.login ? { name: oauth.name || provider.name } : undefined,
      apiKey: apiKey?.login ? { name: apiKey.name || provider.name, keyOnly: probe && await asksOnlyForKey(apiKey) } : undefined,
      models: provider.getModels().map(({ id, name, api, baseUrl, provider, input, reasoning, thinkingLevelMap, contextWindow }) =>
        ({ id, name, api, baseUrl, provider, input, reasoning, thinkingLevelMap, contextWindow })),
    };
  }));
}

export default function providerExtension(pi: ProviderExtension) {
  pi.on("session_start", (_, { modelRegistry }) => {
    const { input, output } = piPipe();
    const send = (event: object) => output.write(JSON.stringify(event) + "\n");
    const lines = createInterface({ input, crlfDelay: Infinity });
    const controller = new AbortController();
    const signal = controller.signal;
    lines.on("close", () => controller.abort());
    let answer: ((value: string) => void) | undefined;
    let promptId = 0;
    const interaction: AuthInteraction = {
      signal,
      notify: event => { send({ type: "notify", event }); },
      prompt({ signal: cancel, ...prompt }) {
        const id = ++promptId;
        return new Promise<string>((resolve, reject) => {
          const abort = () => {
            send({ type: "dismiss", id });
            reject(new Error("Dismissed"));
          };
          if (cancel?.aborted) return abort();
          answer = value => {
            cancel?.removeEventListener("abort", abort);
            resolve(value);
          };
          cancel?.addEventListener("abort", abort, { once: true });
          send({ type: "prompt", id, prompt });
        }).finally(() => { if (promptId === id) answer = undefined; });
      },
    };
    lines.on("line", async line => {
      try {
        const request = JSON.parse(line);
        if (request.type === "answer") {
          if (request.id === promptId) answer?.(request.value);
          return;
        }
        if (request.type === "catalog") {
          if (request.reload) await modelRegistry.refresh({ allowNetwork: false });
          send({ type: "catalog", invalid: !!modelRegistry.getError(),
            providers: await catalog(modelRegistry, request.ids, request.probe) });
          return;
        }
        const auth = modelRegistry.getProvider(request.provider)?.auth;
        const method = request.auth === "apiKey" ? auth?.apiKey : auth?.oauth;
        if (request.type === "refresh" && auth?.oauth) {
          send({ type: "credential", credential: await auth.oauth.refresh(request.current, signal) });
        } else if (request.type === "login" && method?.login) {
          send({ type: "credential", credential: await method.login(interaction, { agentName: "hvc" }) });
        } else send({ type: "error", error: "unsupported_provider" });
      } catch (error) {
        const busy = (error as NodeJS.ErrnoException)?.code === "EADDRINUSE" ||
          /^Port \d+ is in use\b/.test((error as Error)?.message ?? "");
        send({ type: "error", error: busy ? "callback_unavailable" : "login_failed" });
      }
    });
    send({ type: "ready" });
  });
}
