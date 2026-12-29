import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { expect, test, vi } from "vitest";
import type { CloudflareOptions } from "./RemoteAccess";
import { cloudflareSetup } from "./cloudflareSetup";
import { CloudflareSetupError } from "./contract";

const remote = resolve("../Remote");
const client = join(remote, "dist/client");
const accountID = "b".repeat(32);
const accounts = [{ id: "c".repeat(32), name: "Team" }, { id: accountID, name: "Personal" }];
const turn = { turnID: "a".repeat(32), turnSecret: "k1" + "s".repeat(110) };

function fixture() {
  const values = new Map<string, string>();
  const vault = {
    exists: async (key: string) => values.has(key),
    get: async (key: string) => values.get(key),
    set: async (key: string, value: string) => { values.set(key, value); },
    remove: async (key: string) => { values.delete(key); },
  };
  const controller = new AbortController();
  const choose = vi.fn(async () => accountID);
  const progress = vi.fn();
  const options: CloudflareOptions = { signal: controller.signal, progress, choose, vault, account: "this-mac", onRevokeFailure: vi.fn() };
  const cli = {
    login: vi.fn(async (show: (url: string, code: string) => void) => show("https://dash.cloudflare.com/authorize", "ACBD")),
    revoke: vi.fn(async () => {}),
    accounts: vi.fn(async () => accounts),
    deploy: vi.fn(async (_id: string, name: string) => "https://" + name + ".my-account.workers.dev"),
    createTurn: vi.fn(async (_id: string, _name: string) => turn),
    turnExists: vi.fn(async () => false),
  };
  const run = vi.fn((_node: string, _path: string, _cwd: string) => cli);
  const setup = cloudflareSetup(process.execPath, remote, client, run);
  return { setup, options, values, cli, run, controller };
}

test("revokes the setup credentials before deleting the temporary profile", async () => {
  const { setup, options, cli, run } = fixture();
  let directoryPresentAtRevocation = false;
  cli.revoke.mockImplementation(async () => {
    directoryPresentAtRevocation = existsSync(run.mock.calls[0]![2]);
  });
  await setup(options);
  expect(directoryPresentAtRevocation).toBe(true);
  expect(existsSync(run.mock.calls[0]![2])).toBe(false);
});

test("the Worker receives the host and TURN credentials only as secrets on setup and update", async () => {
  const { setup, options, cli, run } = fixture();
  let secret = "";
  cli.deploy.mockImplementation(async (id, name) => {
    expect(id).toBe(accountID);
    const [node, tool, cwd] = run.mock.calls.at(-1)!;
    const dir = join(cwd, ".cloudflare/output/v1/workers/default");
    expect(readFileSync(join(dir, "bundle/worker.mjs"), "utf8")).toBe(readFileSync(join(remote, "worker/worker.mjs"), "utf8"));
    expect(readFileSync(join(dir, "assets/index.html"), "utf8")).toContain("data-hvc-rtc");
    const manifest = readFileSync(join(dir, "worker.config.json"), "utf8");
    const file = join(cwd, "secret.json");
    const secrets = JSON.parse(readFileSync(file, "utf8"));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    secret = secrets.HVC_HOST_TOKEN;
    expect(secret).toMatch(/^[a-f0-9]{64}$/);
    expect(secrets).toEqual({ HVC_HOST_TOKEN: secret, HVC_TURN_ID: turn.turnID, HVC_TURN_SECRET: turn.turnSecret });
    for (const key of Object.keys(secrets)) {
      expect(JSON.parse(manifest).env[key]).toEqual({ type: "secret" });
      expect(manifest).not.toContain(secrets[key]);
    }
    const { stdout, stderr } = await promisify(execFile)(node!, [tool!, "deploy", "--prebuilt", "--secrets-file", "secret.json", "--dry-run"], {
      cwd, env: { HOME: cwd, XDG_CONFIG_HOME: cwd, NO_COLOR: "1", CI: "1", CF_TELEMETRY_DISABLED: "1" },
    });
    expect(stdout + stderr).toContain("HVC_HOST_TOKEN");
    expect(stdout + stderr).not.toContain(secret);
    expect(stdout + stderr).not.toContain(turn.turnSecret);
    return "https://" + name + ".my-account.workers.dev";
  });
  const first = await setup(options);
  expect(first).toMatchObject({ ...turn, hostToken: secret });
  expect(options.choose).toHaveBeenCalledWith(accounts);
  expect(existsSync(run.mock.calls[0]![2])).toBe(false);
  expect(cli.createTurn).toHaveBeenCalledOnce();
  expect(cli.createTurn).toHaveBeenCalledWith(accountID, cli.deploy.mock.calls[0]![1]);
  const next = await setup({ ...options, previous: first });
  expect(next).toEqual(first);
  expect(secret).toBe(first.hostToken);
  expect(cli.deploy).toHaveBeenCalledTimes(2);
  expect(cli.revoke).toHaveBeenCalledTimes(2);
  expect(cli.deploy.mock.calls[1]).toEqual(cli.deploy.mock.calls[0]);
  expect(cli.createTurn).toHaveBeenCalledOnce();
  expect(JSON.stringify(vi.mocked(options.progress).mock.calls)).not.toContain(first.hostToken);
});

test("retry after a deployment failure reuses the same Worker without creating extra keys", async () => {
  const { setup, options, cli, run } = fixture();
  cli.deploy.mockRejectedValueOnce(new Error("deploy"));
  cli.revoke.mockRejectedValueOnce(new Error("private OAuth token"));
  await expect(setup(options)).rejects.toThrow("Worker deployment failed");
  expect(options.onRevokeFailure).toHaveBeenCalledExactlyOnceWith();
  expect(existsSync(run.mock.calls[0]![2])).toBe(false);
  expect(cli.createTurn).toHaveBeenCalledOnce();
  const result = await setup(options);
  expect(result.turnID).toBe(turn.turnID);
  expect(cli.deploy.mock.calls[1]).toEqual(cli.deploy.mock.calls[0]);
  await expect(setup(options)).resolves.toEqual(result);
  expect(cli.createTurn).toHaveBeenCalledOnce();
});

test("interrupted issuance checks for an orphan before retrying and never guesses which secret belongs to a key", async () => {
  const { setup, options, cli } = fixture();
  cli.createTurn.mockRejectedValueOnce(new Error("turn"));
  await expect(setup(options)).rejects.toBeInstanceOf(CloudflareSetupError);
  cli.turnExists.mockResolvedValueOnce(true);
  await expect(setup(options)).rejects.toThrow(/TURN/);
  expect(cli.createTurn).toHaveBeenCalledOnce();
  cli.turnExists.mockResolvedValueOnce(false);
  await expect(setup(options)).resolves.toMatchObject(turn);
  expect(cli.createTurn).toHaveBeenCalledTimes(2);
});

test("fails closed on cancel, wrong account or a missing local owner record", async () => {
  const { setup, options, cli, controller } = fixture();
  await expect(setup({ ...options, previous: { ...turn, hostToken: "a".repeat(64), origin: "https://example.com" } })).rejects.toThrow();
  await expect(setup({ ...options, choose: async () => "bad" })).rejects.toThrow();
  cli.accounts.mockImplementationOnce(async () => { controller.abort(); return accounts; });
  await expect(setup(options)).rejects.toThrow();
  expect(cli.revoke).toHaveBeenCalledTimes(2);
  expect(cli.createTurn).not.toHaveBeenCalled();
  expect(cli.deploy).not.toHaveBeenCalled();
});

test("attempts revocation when the login command fails", async () => {
  const { setup, options, cli, run } = fixture();
  cli.login.mockRejectedValueOnce(new Error("login"));
  await expect(setup(options)).rejects.toThrow("Cloudflare sign-in failed");
  expect(cli.revoke).toHaveBeenCalledOnce();
  expect(existsSync(run.mock.calls[0]![2])).toBe(false);
});
