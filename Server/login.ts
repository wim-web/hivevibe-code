import { randomInt } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import type { AuthEvent, AuthPrompt, Credential } from "./pi-protocol.ts";
import { requestPiLogin } from "./pi-providers.ts";
import { FileAuthStorageBackend } from "./pi-auth.ts";

interface LoginCommand {
  provider?: string;
  method?: string;
  auth?: string;
}

interface Command extends LoginCommand {
  type?: string;
  id?: number;
  value?: unknown;
}

// Pi's own choice between its browser callback and a code the user copies, answered from the app's button.
const codeMethods = new Map([["openai-codex", "device_code"], ["anthropic", "copy_code"]]);
const providerID = /^[a-z0-9][a-z0-9-]{0,63}$/;

function apiKeyCredential(credential: Credential | undefined) {
  if (credential?.type !== "api_key") return;
  const { key, env } = credential;
  if (key !== undefined && (typeof key !== "string" || !key)) return;
  if (env !== undefined && (!env || typeof env !== "object" || Array.isArray(env) ||
      Object.entries(env).some(([name, value]) => !/^[A-Z][A-Z0-9_]{0,127}$/.test(name) || typeof value !== "string"))) return;
  // Amazon Bedrock's "Existing AWS credential chain" saves neither: Pi resolves the AWS chain when it runs.
  return { key, env };
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const controller = new AbortController();
const { signal } = controller;
let started = false;
let finished = false;
let nextPromptID = randomInt(2 ** 46);
let pending: { id: number; answer(value: string): void } | undefined;

function emit(step: string, fields: Record<string, unknown> = {}, flushed?: () => void) {
  process.stdout.write(JSON.stringify({ type: "login", step, ...fields }) + "\n", flushed);
}

function finish(error?: string) {
  if (finished) return;
  finished = true;
  input.close();
  // This is a single-use process. Exit after flushing IPC even if a browser kept a callback connection open.
  emit(error ? "error" : "complete", error ? { message: error } : {}, () => process.exit(0));
}

function cancel() {
  if (finished) return;
  controller.abort();
  if (!started) finish("cancelled");
}

function present(prompt: AuthPrompt) {
  const promptSignal = prompt.signal ? AbortSignal.any([signal, prompt.signal]) : signal;
  promptSignal.throwIfAborted();
  const id = ++nextPromptID;
  const options = prompt.options?.map(({ id, label }) => ({ id, label }));
  return new Promise<string>((resolve, reject) => {
    function dismiss() {
      pending = undefined;
      promptSignal.removeEventListener("abort", abort);
      emit("dismissPrompt", { id });
    }
    function abort() {
      dismiss();
      reject(promptSignal.reason);
    }
    pending = {
      id,
      answer(value: string) {
        if (options && !options.some((option) => option.id === value)) return;
        dismiss();
        resolve(value);
      },
    };
    promptSignal.addEventListener("abort", abort, { once: true });
    emit("prompt", { id, kind: prompt.type, message: prompt.message, placeholder: prompt.placeholder, options });
  });
}

function notify(event: AuthEvent) {
  signal.throwIfAborted();
  switch (event.type) {
    case "info": {
      const links = event.links?.flatMap(({ url, label }) => {
        try {
          const link = new URL(url);
          return link.protocol === "https:" && !link.username && !link.password ? [{ url: link.href, label }] : [];
        } catch { return []; }
      });
      emit("info", { message: event.message, links: links?.length ? links : undefined });
      break;
    }
    case "auth_url":
      emit("browser", { url: event.url });
      break;
    case "device_code": {
      const url = new URL(event.verificationUri);
      if (url.protocol !== "https:" || url.username || url.password ||
          typeof event.userCode !== "string" || !/^[A-Z0-9-]{4,32}$/i.test(event.userCode)) {
        throw new Error("Invalid device verification details");
      }
      emit("device", { url: url.href, code: event.userCode });
      break;
    }
    case "progress":
      emit("progress");
      break;
  }
}

async function login({ provider: id, method, auth = "oauth" }: LoginCommand) {
  if (auth !== "oauth" && auth !== "apiKey") return finish("invalid_request");
  if (typeof id !== "string" || !providerID.test(id)) return finish("unsupported_provider");
  const code = auth === "oauth" ? codeMethods.get(id) : undefined;
  if (method !== undefined && (auth !== "oauth" || (method !== "browser" && (method !== "code" || !code)))) {
    return finish("invalid_request");
  }
  const loginDir = process.env.HVC_LOGIN_DIR;
  if (auth === "oauth" && (!loginDir || !isAbsolute(loginDir))) return finish("missing_login_directory");

  try {
    const credential = await requestPiLogin(id, auth, {
      signal, notify,
      async prompt(prompt) {
        signal.throwIfAborted();
        if (code && prompt.type === "select" && prompt.options?.length === 2 &&
            prompt.options.some(({ id }) => id === "browser") && prompt.options.some(({ id }) => id === code)) {
          return method === "code" ? code : "browser";
        }
        return present(prompt);
      },
    });
    signal.throwIfAborted();
    if (auth === "apiKey") {
      // The app stores this credential in Keychain. Never put it in Pi's auth.json.
      const key = apiKeyCredential(credential);
      if (!key) return finish("login_failed");
      emit("credential", key);
    } else {
      if (credential.type !== "oauth" || typeof credential.access !== "string" || !credential.access ||
          typeof credential.refresh !== "string" || !credential.refresh || !Number.isFinite(credential.expires)) {
        return finish("login_failed");
      }
      try {
        await new FileAuthStorageBackend(join(loginDir!, "auth.json")).withLockAsync(current => {
          const data = JSON.parse(current?.replace(/^\uFEFF/, "") || "{}");
          if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Invalid auth store");
          return { result: undefined, next: JSON.stringify({ ...data, [id]: credential }, null, 2) };
        }, { signal });
      } catch {
        return finish(signal.aborted ? "cancelled" : "credential_store_failed");
      }
    }
    finish();
  } catch (error) {
    const reason = error instanceof Error ? error.message : "";
    finish(signal.aborted ? "cancelled" : ["callback_unavailable", "unsupported_provider"].includes(reason) ? reason : "login_failed");
  }
}

input.on("line", (line) => {
  if (finished || signal.aborted) return;
  let command: Command | undefined;
  try { command = JSON.parse(line); }
  catch {
    if (!started) finish("invalid_request");
    return;
  }
  if (command?.type === "cancel") return cancel();
  if (command?.type === "answer" && pending && command.id === pending.id && typeof command.value === "string") {
    pending.answer(command.value);
  } else if (!started) {
    if (command?.type !== "login") return finish("invalid_request");
    started = true;
    void login(command);
  }
});
input.on("close", cancel);
process.stdin.on("error", cancel);
input.on("error", cancel);
process.stdout.on("error", cancel);
process.on("SIGTERM", cancel);
process.on("SIGINT", cancel);
