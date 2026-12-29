import { spawn } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

export interface CloudflareCli {
  login(show: (url: string, code: string) => void): Promise<void>;
  revoke(): Promise<void>;
  accounts(): Promise<{ id: string; name: string }[]>;
  deploy(accountID: string, workerName: string): Promise<string>;
  createTurn(accountID: string, name: string): Promise<{ turnID: string; turnSecret: string }>;
  turnExists(accountID: string, name: string): Promise<boolean>;
}

type Operation = "login" | "accounts" | "deploy" | "turn";

const accountIDSchema = z.string().regex(/^[0-9a-f]{32}$/i);
const accountList = z.array(z.object({ id: accountIDSchema, name: z.string().min(1) }));
const turnKey = z.object({ uid: z.string().min(1), secret: z.string().min(1) });
const turnKeyList = z.array(z.object({ name: z.string().nullable() }));
const profileToken = z.string().regex(/\S/).catch("");
const oauthProfile = z.object({ refresh_token: profileToken, oauth_token: profileToken });
const cfOAuthClientID = "cbca97e7-c331-4cdd-8fd8-e25a451b98bf";
const maximumOutput = 1024 * 1024;
const commandTimeout = 60_000;
const loginTimeout = 330_000;
const deployTimeout = 300_000;

function readJSON<T>(stdout: string, schema: z.ZodType<T>, error: Operation): T {
  try {
    return schema.parse(JSON.parse(stdout));
  } catch {
    throw new Error(error);
  }
}

function devicePrompt(stderr: string) {
  // cf 1.4.0 prints the verification URI and user code on separate lines.
  const match = /^To authorize cf, please visit:\s*\n[ \t]*(\S+)[ \t]*\r?\n\s*and enter the code:\s*\n[ \t]*(\S+)[ \t]*\r?\n/m.exec(stderr);
  if (!match?.[1] || !match[2]) return;
  const url = new URL(match[1]);
  if (url.origin !== "https://dash.cloudflare.com" || url.username || url.password ||
      !/^[a-z0-9][a-z0-9-]{2,30}[a-z0-9]$/i.test(match[2])) throw new Error("login");
  url.search = "";
  url.hash = "";
  url.searchParams.set("user_code", match[2]);
  return { url: url.href, code: match[2] };
}

function deploymentTargets(output: string, workerName: string): string[] {
  const targets: string[] = [];
  for (const line of output.split("\n")) {
    const match = /^\s*(?:│\s*)?https:\/\/([a-z0-9-]+)\.([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)\.workers\.dev\/?\s*$/.exec(line);
    if (match && match[1] === workerName) targets.push(`https://${workerName}.${match[2]}.workers.dev`);
  }
  return targets;
}

export function cloudflareCli(nodePath: string, cliPath: string, cwd: string, signal: AbortSignal): CloudflareCli {
  const home = join(cwd, "home");
  const config = join(cwd, "config");
  const cache = join(cwd, "cache");
  const data = join(cwd, "data");
  const state = join(cwd, "state");
  const tmp = join(cwd, "tmp");
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: config,
    XDG_CACHE_HOME: cache,
    XDG_DATA_HOME: data,
    XDG_STATE_HOME: state,
    TMPDIR: tmp,
    TMP: tmp,
    TEMP: tmp,
    PATH: "/usr/bin:/bin",
    CI: "true",
    CF_DELEGATION: "1",
    CF_SEND_TELEMETRY: "false",
    DO_NOT_TRACK: "1",
    WRANGLER_SEND_METRICS: "false",
    CLOUDFLARE_AUTH_USE_KEYRING: "false",
    NO_COLOR: "1",
  };

  let setup: Promise<unknown> | undefined;
  let approvalOffered = false;

  async function run(
    operation: Operation,
    args: string[],
    timeout: number,
    options: { accountID?: string; show?: (url: string, code: string) => void } = {},
  ): Promise<{ stdout: string; stderr: string }> {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
    let result: { status: number | null; stdout: string; stderr: string };
    try {
      stop.throwIfAborted();
      const accountID = options.accountID === undefined ? undefined : accountIDSchema.parse(options.accountID);
      setup ??= Promise.all([
        ...[home, config, cache, data, state, tmp].map(path => mkdir(path, { mode: 0o700 })),
        // Keep cf's upward search for Cloudflare project settings inside the temporary workspace.
        writeFile(join(cwd, "cloudflare.config.ts"), "export default {};\n", { mode: 0o600, flag: "wx" }),
      ]);
      await setup;
      stop.throwIfAborted();
      result = await new Promise((resolve, reject) => {
        const child = spawn(nodePath, [cliPath, ...args], {
          cwd,
          env: { ...env, CLOUDFLARE_ACCOUNT_ID: accountID },
          stdio: ["ignore", "pipe", "pipe"],
          signal: stop,
          killSignal: "SIGKILL",
        });
        let stdout = "";
        let stderr = "";
        let failed = false;
        let prompted = false;
        let size = 0;
        const fail = () => {
          failed = true;
          child.kill("SIGKILL");
          child.stdout.destroy();
          child.stderr.destroy();
        };
        const accept = (chunk: string) => {
          if (failed) return false;
          size += Buffer.byteLength(chunk);
          if (size <= maximumOutput) return true;
          fail();
          return false;
        };
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          if (accept(chunk)) stdout += chunk;
        });
        child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
          if (!accept(chunk)) return;
          stderr += chunk;
          if (!options.show || prompted) return;
          try {
            const prompt = devicePrompt(stderr.slice(0, 8192));
            if (!prompt) return;
            prompted = true;
            approvalOffered = true;
            options.show(prompt.url, prompt.code);
          } catch {
            fail();
          }
        });
        child.once("error", () => {
          failed = true;
          child.stdout.destroy();
          child.stderr.destroy();
        });
        child.once("close", status => {
          if (failed || stop.aborted || (options.show && !prompted)) reject(new Error(operation));
          else resolve({ status, stdout, stderr });
        });
      });
    } catch {
      throw new Error(operation);
    }
    if (result.status !== 0) {
      const missingSubdomain = operation === "deploy" && (
        result.stderr.includes("You need to register a workers.dev subdomain before publishing to workers.dev") ||
        result.stderr.includes("or register a workers.dev subdomain here:")
      );
      throw new Error(missingSubdomain ? "subdomain" : operation);
    }
    return result;
  }

  return {
    async login(show) {
      await run("login", [
        "auth", "login", "--device", "--no-browser", "--no-use-keyring",
        "--scopes", "account:read", "workers:write", "workers_scripts:write", "realtime.write",
      ], loginTimeout, { show });
    },
    async revoke() {
      let profile: z.infer<typeof oauthProfile>;
      try {
        const json = await readFile(join(config, "cloudflare/config/default.json"), "utf8");
        profile = oauthProfile.parse(JSON.parse(json));
      } catch (error) {
        if (!approvalOffered && (error as NodeJS.ErrnoException).code === "ENOENT") return;
        throw new Error("revoke");
      }
      let complete = true;
      for (const [hint, token] of [["refresh_token", profile.refresh_token], ["access_token", profile.oauth_token]] as const) {
        if (!token) {
          complete = false;
          continue;
        }
        try {
          const response = await fetch("https://dash.cloudflare.com/oauth2/revoke", {
            method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
            body: new URLSearchParams({ client_id: cfOAuthClientID, token_type_hint: hint, token }),
          });
          if (!response.ok) complete = false;
          await response.body?.cancel();
        } catch {
          complete = false;
        }
      }
      if (!complete) throw new Error("revoke");
    },
    async accounts() {
      const pageSize = 50;
      const accounts = new Map<string, { id: string; name: string }>();
      const deadline = Date.now() + commandTimeout;
      for (let page = 1; Date.now() < deadline; page++) {
        const { stdout } = await run("accounts", [
          "accounts", "list", "--direction", "asc", "--page", String(page), "--per-page", String(pageSize),
        ], Math.max(1, deadline - Date.now()));
        const batch = readJSON(stdout, accountList, "accounts");
        const count = accounts.size;
        for (const account of batch) accounts.set(account.id, account);
        if (batch.length < pageSize) return [...accounts.values()];
        if (accounts.size === count) break;
      }
      throw new Error("accounts");
    },
    async deploy(accountID, workerName) {
      if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workerName)) throw new Error("deploy");
      const { stdout, stderr } = await run("deploy", [
        "deploy", "--prebuilt", "--secrets-file", "secret.json", "--worker", workerName,
      ], deployTimeout, { accountID });
      const targets = new Set([...deploymentTargets(stdout, workerName), ...deploymentTargets(stderr, workerName)]);
      const [origin] = targets;
      if (!origin || targets.size !== 1) throw new Error("deploy");
      return origin;
    },
    async createTurn(accountID, name) {
      const { stdout } = await run("turn", ["realtime", "turn", "keys", "create", `--name=${name}`], commandTimeout, { accountID });
      const { uid, secret } = readJSON(stdout, turnKey, "turn");
      return { turnID: uid, turnSecret: secret };
    },
    async turnExists(accountID, name) {
      const { stdout } = await run("turn", ["realtime", "turn", "keys", "list"], commandTimeout, { accountID });
      return readJSON(stdout, turnKeyList, "turn").some(key => key.name === name);
    },
  };
}
