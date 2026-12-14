import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { type LoginState, loginNote, loginPrompt } from "./contract";
import { type CredentialVault } from "./credentials";
import { authKind, piCatalogID } from "./model";
import type { ProviderTransport } from "./sidecar";

const eventBase = z.object({type: z.literal("login")});
const signInEvent = z.discriminatedUnion("step", [
  eventBase.extend({step: z.literal("browser"), url: z.string()}),
  eventBase.extend({step: z.literal("device"), url: z.string(), code: z.string()}),
  eventBase.extend({step: z.literal("prompt"), ...loginPrompt.shape}),
  eventBase.extend({step: z.literal("dismissPrompt"), id: z.number().int()}),
  eventBase.extend({step: z.literal("info"), ...loginNote.shape}),
  eventBase.extend({step: z.literal("credential"), key: z.string().optional(),
    env: z.record(z.string().regex(/^[A-Z][A-Z0-9_]{0,127}$/), z.string()).optional()}),
  eventBase.extend({step: z.literal("progress")}),
  eventBase.extend({step: z.literal("complete")}),
  eventBase.extend({step: z.literal("error"), message: z.string().optional()}),
]);

function safePage(value: string): string | undefined {
  const url = URL.parse(value);
  return url?.protocol === "https:" && url.hostname && !url.username && !url.password ? url.href : undefined;
}

export function validateKey(key: string): string {
  if (!/^[!-~]{8,}$/.test(key)) throw new Error("Enter the API key as a single line of at least eight characters.");
  return key;
}

export function providerLogin(transport: ProviderTransport, env: NodeJS.ProcessEnv, directory: string,
  vault: CredentialVault, openExternal: ((url: string) => void | Promise<void>) | undefined,
  adopt: (provider: string) => Promise<void>) {
  type Helper = ReturnType<ProviderTransport["start"]>;
  const sessions = new Map<string, {helper?: Helper; view: LoginState; timer: NodeJS.Timeout}>();
  let active: string | undefined;
  let closed = false;

  function get(id: string) {
    const login = sessions.get(id);
    if (!login) throw new Error("That sign-in session has ended.");
    return login;
  }

  function finish(id: string, state: LoginState["state"], message?: string) {
    const login = get(id);
    if (login.view.state !== "pending") return;
    login.view = {id, provider: login.view.provider, state, notes: [], error: message};
    if (active === id) active = undefined;
    clearTimeout(login.timer);
    login.helper?.close();
    login.helper = undefined;
    const discard = setTimeout(() => sessions.delete(id), 5 * 60_000);
    discard.unref();
  }

  async function open(id: string) {
    const {view} = get(id);
    if (!view.url || !openExternal) return;
    try {
      await openExternal(view.url);
      if (view.state === "pending") view.error = undefined;
    } catch {
      if (view.state === "pending") view.error = "Could not open the browser. Try opening the sign-in page again.";
    }
  }

  async function start(provider: string, method = "browser") {
    if (closed) throw new Error("The provider service is closed.");
    const route = piCatalogID(provider);
    const apiKey = authKind(provider) === "apiKey";
    if (!route || active != null) throw new Error("Finish or cancel the current sign-in first.");
    const id = randomUUID();
    active = id;
    const view: LoginState = {id, provider, state: "pending", notes: []};
    const timer = setTimeout(() => finish(id, "error", "Sign-in timed out. Try again."), 10 * 60_000);
    timer.unref();
    const login: ReturnType<typeof get> = {view, timer};
    sessions.set(id, login);
    let credential: {key?: string; env?: Record<string, string>} | undefined;
    let completing = false;
    try {
      await mkdir(directory, {recursive: true, mode: 0o700});
      if (closed || login.view.state !== "pending") return login.view;
      const helper = transport.start("login.mjs", {...env, PI_CODING_AGENT_DIR: directory}, (raw) => {
        if (login.view.state !== "pending") return;
        const event = signInEvent.safeParse(raw).data;
        if (!event) return;
        switch (event.step) {
          case "browser":
          case "device": {
            const url = safePage(event.url);
            if (!url) {
              finish(id, "error", "The service returned an invalid sign-in address.");
              break;
            }
            const changed = view.url !== url;
            view.url = url;
            view.deviceCode = event.step === "device" ? event.code : undefined;
            if (changed) void open(id);
            break;
          }
          case "prompt":
            view.prompt = loginPrompt.parse(event);
            break;
          case "dismissPrompt":
            if (view.prompt?.id === event.id) view.prompt = undefined;
            break;
          case "info":
            view.notes.push({message: event.message, links: event.links?.flatMap(({url, label}) => {
              const safe = safePage(url);
              return safe ? [{url: safe, label}] : [];
            })});
            break;
          case "credential":
            if (apiKey) credential = {key: event.key, env: event.env};
            break;
          case "progress":
            break;
          case "complete":
            completing = true;
            void (async () => {
              try {
                if (apiKey) {
                  if (!credential) throw new Error("The provider returned no credential.");
                  if (credential.key) validateKey(credential.key);
                  await vault.set(provider, JSON.stringify(credential));
                } else {
                  await adopt(provider);
                }
                finish(id, "complete");
              } catch { finish(id, "error", "Could not save the provider sign-in. Try again."); }
            })();
            break;
          case "error": {
            const message = event.message === "callback_unavailable"
              ? "The browser callback is busy. Close the other sign-in and try again."
              : event.message === "credential_store_failed"
                ? "Could not save this account. Check write access and try again."
                : "Could not complete sign-in. Try again.";
            finish(id, "error", message);
            break;
          }
        }
      }, () => {
        if (!completing) finish(id, "error", "Sign-in ended before it finished. Try again.");
      });
      login.helper = helper;
      helper.send({type: "login", provider: route, method: apiKey ? undefined : method, auth: apiKey ? "apiKey" : undefined});
    } catch {
      finish(id, "error", "Could not start sign-in. Check the app installation and try again.");
    }
    return login.view;
  }

  return {
    start,
    state(id: string) { return structuredClone(get(id).view); },
    async open(id: string) { await open(id); return structuredClone(get(id).view); },
    answer(id: string, promptID: number, value: string) {
      const login = get(id);
      const prompt = login.view.prompt;
      if (!prompt || prompt.id !== promptID) throw new Error("That sign-in question has ended.");
      if (prompt.options && !prompt.options.some(({id}) => id === value)) throw new Error("Select an offered sign-in option.");
      login.helper?.send({type: "answer", id: promptID, value});
      login.view.prompt = undefined;
      return structuredClone(login.view);
    },
    cancel(id: string) {
      const login = get(id);
      login.helper?.send({type: "cancel"});
      finish(id, "cancelled");
      return structuredClone(login.view);
    },
    close() {
      closed = true;
      if (active) finish(active, "cancelled");
    },
  };
}
