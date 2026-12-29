import { existsSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cloudflareCli } from "./cloudflareCli";

const accountID = "0123456789abcdef0123456789abcdef";
const worker = "hvc-remote-123";
const workerURL = "https://hvc-remote-123.personal.workers.dev";

let cwd: string;

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "hvc-cf-test-"));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(cwd, { recursive: true, force: true });
});

async function fakeCLI(source: string, signal = new AbortController().signal) {
  const cliPath = join(cwd, "cf.mjs");
  await writeFile(cliPath, source);
  return cloudflareCli(process.execPath, cliPath, cwd, signal);
}

describe("Cloudflare CLI", () => {
  it("presents the device approval promptly, without inherited credentials or a browser", async () => {
    for (const key of ["CLOUDFLARE_API_TOKEN", "CF_API_TOKEN", "WRANGLER_API_KEY", "CLOUDFLARE_AUTH_PROFILE", "NODE_OPTIONS", "HTTPS_PROXY"]) {
      vi.stubEnv(key, "caller-only");
    }
    const cli = await fakeCLI(`
      import assert from "node:assert/strict";
      import { readFileSync, realpathSync, existsSync } from "node:fs";
      import { isAbsolute, join } from "node:path";
      assert.deepEqual(process.argv.slice(2), [
        "auth", "login", "--device", "--no-browser", "--no-use-keyring",
        "--scopes", "account:read", "workers:write", "workers_scripts:write", "realtime.write",
      ]);
      for (const key of ["CLOUDFLARE_API_TOKEN", "CF_API_TOKEN", "WRANGLER_API_KEY", "CLOUDFLARE_AUTH_PROFILE", "NODE_OPTIONS", "HTTPS_PROXY"]) {
        assert.equal(process.env[key], undefined);
      }
      for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "TMPDIR"]) {
        assert.ok(isAbsolute(process.env[key]));
        assert.ok(realpathSync(process.env[key]).startsWith(realpathSync(process.cwd()) + "/"));
      }
      assert.equal(process.env.CLOUDFLARE_AUTH_USE_KEYRING, "false");
      assert.equal(process.env.NO_COLOR, "1");
      assert.equal(process.env.CF_SEND_TELEMETRY, "false");
      assert.equal(readFileSync(join(process.cwd(), "cloudflare.config.ts"), "utf8"), "export default {};\\n");
      console.log("To authorize cf, please visit:\\n\\n  https://dash.cloudflare.com/device\\n\\nand enter the code:\\n\\n  WRONG-CODE\\n");
      process.stderr.write("To authorize cf, please visit:\\n\\n  https://dash.cloudflare.com/oauth2/device?debug=caller-only\\n\\nand enter the code:\\n\\n  ABCD-");
      setTimeout(() => process.stderr.write("EFGH\\n"), 20);
      await new Promise(resolve => {
        const approval = setInterval(() => {
          if (existsSync("approved")) { clearInterval(approval); resolve(); }
        }, 20);
        setTimeout(() => { clearInterval(approval); resolve(); process.exitCode = 1; }, 2000).unref();
      });
    `);
    const show = vi.fn(() => writeFileSync(join(cwd, "approved"), ""));
    await cli.login(show);
    expect(show).toHaveBeenCalledExactlyOnceWith(
      "https://dash.cloudflare.com/oauth2/device?user_code=ABCD-EFGH",
      "ABCD-EFGH",
    );
  });

  it("does not show an approval link on another host", async () => {
    const cli = await fakeCLI(`
      console.error("To authorize cf, please visit:\\n\\n  https://dash.cloudflare.com.attacker.example/device\\n\\nand enter the code:\\n\\n  ABCD-EFGH\\n");
    `);
    const show = vi.fn();
    await expect(cli.login(show)).rejects.toThrow(/^login$/);
    expect(show).not.toHaveBeenCalled();
  });

  const prompt = 'console.error("To authorize cf, please visit:\\nhttps://dash.cloudflare.com/device\\nand enter the code:\\nABCD-EFGH");';
  const tokens = { refresh_token: "refresh+/=&", oauth_token: "access+/=&" };
  async function writeProfile(profile: unknown) {
    const dir = join(cwd, "config/cloudflare/config");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "default.json"), JSON.stringify(profile));
  }

  it("revokes the latest private profile's refresh and access tokens after cancellation", async () => {
    const controller = new AbortController();
    const cli = await fakeCLI(prompt, controller.signal);
    await cli.login(vi.fn());
    await writeProfile(tokens);
    controller.abort();
    const post = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", post);
    await cli.revoke();
    const requests = post.mock.calls.map(([url, init]) => new Request(url, init));
    expect(requests).toHaveLength(2);
    for (const [i, request] of requests.entries()) {
      expect(request.url).toBe("https://dash.cloudflare.com/oauth2/revoke");
      expect(request.method).toBe("POST");
      expect(request.redirect).toBe("error");
      expect(request.signal.aborted).toBe(false);
      expect(request.headers.get("content-type")).toMatch(/^application\/x-www-form-urlencoded/);
      expect(Object.fromEntries(await request.formData())).toEqual({
        client_id: "cbca97e7-c331-4cdd-8fd8-e25a451b98bf", token_type_hint: i === 0 ? "refresh_token" : "access_token",
        token: i === 0 ? tokens.refresh_token : tokens.oauth_token,
      });
    }
  });

  it.each([
    { profile: tokens, statuses: [403, 200], sent: ["refresh_token", "access_token"] },
    { profile: tokens, statuses: [0, 200], sent: ["refresh_token", "access_token"] },
    { profile: { oauth_token: tokens.oauth_token }, statuses: [200], sent: ["access_token"] },
    { profile: { ...tokens, oauth_token: [] }, statuses: [200], sent: ["refresh_token"] },
    { profile: { api_token: "other-secret" }, statuses: [], sent: [] },
  ])("revokes every available OAuth token and redacts incomplete cleanup %#", async ({ profile, statuses, sent }) => {
    const cli = await fakeCLI("");
    await writeProfile(profile);
    const post = vi.fn<typeof fetch>();
    for (const status of statuses) {
      if (status) post.mockResolvedValueOnce(new Response("private details", { status }));
      else post.mockRejectedValueOnce(new Error(tokens.refresh_token));
    }
    vi.stubGlobal("fetch", post);
    await expect(cli.revoke()).rejects.toThrow(/^revoke$/);
    expect(post.mock.calls.map(([, init]) => (init?.body as URLSearchParams).get("token_type_hint"))).toEqual(sent);
  });

  it("treats a missing profile after device approval was offered as unconfirmed", async () => {
    const cli = await fakeCLI(prompt + "process.exitCode = 1;");
    const post = vi.fn();
    vi.stubGlobal("fetch", post);
    await cli.revoke();
    await expect(cli.login(vi.fn())).rejects.toThrow(/^login$/);
    await expect(cli.revoke()).rejects.toThrow(/^revoke$/);
    expect(post).not.toHaveBeenCalled();
  });

  it("loads every account page and returns only account identity", async () => {
    const cli = await fakeCLI(`
      const args = process.argv.slice(2);
      if (args.slice(0, 2).join(" ") !== "accounts list") process.exit(1);
      const page = Number(args[args.indexOf("--page") + 1]);
      const perPage = Number(args[args.indexOf("--per-page") + 1]);
      const accounts = Array.from({ length: 51 }, (_, i) => ({
        id: i.toString(16).padStart(32, "0"), name: "account " + i, settings: { unused: true },
      }));
      console.log(JSON.stringify(accounts.slice((page - 1) * perPage, page * perPage)));
    `);
    const accounts = await cli.accounts();
    expect(accounts).toHaveLength(51);
    expect(accounts.at(-1)).toEqual({ id: "00000000000000000000000000000032", name: "account 50" });
  });

  it("uses the selected account for deploy and TURN and recovers an existing named key", async () => {
    const cli = await fakeCLI(`
      import assert from "node:assert/strict";
      assert.equal(process.env.CLOUDFLARE_ACCOUNT_ID, ${JSON.stringify(accountID)});
      const args = process.argv.slice(2);
      if (args[0] === "deploy") {
        assert.deepEqual(args, ["deploy", "--prebuilt", "--secrets-file", "secret.json", "--worker", "${worker}"]);
        console.error("│  Deployed ${worker} triggers (0.1 sec)");
        console.error("│    ${workerURL}");
      } else if (args[3] === "create") {
        assert.deepEqual(args, ["realtime", "turn", "keys", "create", "--name=HVC TURN"]);
        console.log(JSON.stringify({ uid: "turn-key", secret: "turn-secret" }));
      } else {
        assert.deepEqual(args, ["realtime", "turn", "keys", "list"]);
        console.log(JSON.stringify([{ name: "HVC TURN", uid: "turn-key" }, { name: null, uid: "unnamed" }]));
      }
    `);
    await expect(cli.deploy(accountID, worker)).resolves.toBe(workerURL);
    await expect(cli.createTurn(accountID, "HVC TURN")).resolves.toEqual({ turnID: "turn-key", turnSecret: "turn-secret" });
    await expect(cli.turnExists(accountID, "HVC TURN")).resolves.toBe(true);
    await expect(cli.turnExists(accountID, "HVC TUR")).resolves.toBe(false);
  });

  it("rejects unrelated or malformed Worker origins", async () => {
    const urls = [
      "https://hvc-remote-123.personal.workers.dev.attacker.example",
      "https://hvc-remote-123.personal.workers.dev@attacker.example",
      "https://hvc-remote-123.personal.workers.dev/path",
      "https://preview-hvc-remote-123.personal.workers.dev",
      "https://hvc-remote-123.invalid-.workers.dev",
    ];
    const cli = await fakeCLI(`console.error(${JSON.stringify(urls.join("\n"))});`);
    await expect(cli.deploy(accountID, worker)).rejects.toThrow(/^deploy$/);
  });

  it("distinguishes a missing workers.dev subdomain and redacts all command failures", async () => {
    const cli = await fakeCLI(`
      if (process.argv[2] === "deploy") {
        console.error("You need to register a workers.dev subdomain before publishing to workers.dev");
        console.error("private-token");
        process.exitCode = 1;
      } else if (process.argv[2] === "accounts") {
        console.log("malformed-private-token");
      } else {
        console.log(JSON.stringify({ secret: "private-token" }));
      }
    `);
    await expect(cli.deploy(accountID, worker)).rejects.toThrow(/^subdomain$/);
    await expect(cli.accounts()).rejects.toThrow(/^accounts$/);
    await expect(cli.createTurn(accountID, "HVC TURN")).rejects.toThrow(/^turn$/);
    await expect(cli.turnExists(accountID, "HVC TURN")).rejects.toThrow(/^turn$/);
  });

  it("stops a running command when setup is cancelled", async () => {
    const controller = new AbortController();
    const cli = await fakeCLI(`
      import { writeFileSync } from "node:fs";
      writeFileSync("started", "");
      setInterval(() => {}, 1000);
    `, controller.signal);
    const result = expect(cli.accounts()).rejects.toThrow(/^accounts$/);
    await vi.waitFor(() => expect(existsSync(join(cwd, "started"))).toBe(true));
    controller.abort(new Error("private-token"));
    await result;
  });

  it("rejects unbounded output on either stream", async () => {
    const cli = await fakeCLI(`
      const destination = process.argv[2] === "accounts" ? process.stdout : process.stderr;
      destination.write("private-token".repeat(100000));
      setInterval(() => {}, 1000);
    `);
    await expect(cli.accounts()).rejects.toThrow(/^accounts$/);
    await expect(cli.createTurn(accountID, "HVC TURN")).rejects.toThrow(/^turn$/);
  });
});
