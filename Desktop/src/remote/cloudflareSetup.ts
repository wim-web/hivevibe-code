import { randomBytes } from "node:crypto";
import { copyFile, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { OwnerRtcConfig } from "../../../Remote/src/shared/rtc";
import { t } from "../i18n";
import { cloudflareCli, type CloudflareCli } from "./cloudflareCli";
import { CloudflareSetupError, rtcConfig } from "./contract";
import type { CloudflareOptions } from "./RemoteAccess";

const deployment = z.strictObject({
  accountID: z.string().regex(/^[a-f0-9]{32}$/i),
  name: z.string().regex(/^hvc-remote-[a-f0-9]{24}$/),
  hostToken: z.string().regex(/^[a-f0-9]{64}$/),
  turn: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("new") }),
    z.strictObject({ kind: z.literal("issuing") }),
    rtcConfig.pick({ turnID: true, turnSecret: true }).extend({ kind: z.literal("created") }),
  ]),
});
type Deployment = z.infer<typeof deployment>;

async function prepare(cwd: string, remote: string, client: string, record: Deployment,
  turn: Extract<Deployment["turn"], { kind: "created" }>) {
  const root = join(cwd, ".cloudflare/output/v1");
  const dir = join(root, "workers/default");
  await mkdir(join(dir, "bundle"), { recursive: true });
  await copyFile(join(remote, "worker/worker.mjs"), join(dir, "bundle/worker.mjs"));
  await cp(client, join(dir, "assets"), { recursive: true });
  await writeFile(join(root, "config.json"), JSON.stringify({
    settings: { accountId: record.accountID }, buildContext: { isPreview: false },
  }));
  await writeFile(join(dir, "worker.config.json"), JSON.stringify({
    name: record.name, compatibilityDate: "2026-05-01", workersDev: true, previewUrls: false,
    manifest: { type: "complete", mainModule: "worker.mjs", modules: { "worker.mjs": { type: "esm" } } },
    env: { ASSETS: { type: "assets" }, HVC_HOST_TOKEN: { type: "secret" },
      HVC_TURN_ID: { type: "secret" }, HVC_TURN_SECRET: { type: "secret" } },
    assets: { runWorkerFirst: true }, exports: { Signaling: { type: "durable-object", storage: "sqlite" } },
  }));
  await writeFile(join(cwd, "secret.json"), JSON.stringify({
    HVC_HOST_TOKEN: record.hostToken, HVC_TURN_ID: turn.turnID, HVC_TURN_SECRET: turn.turnSecret,
  }), { mode: 0o600 });
}

function setupError(reason: unknown) {
  if (reason instanceof CloudflareSetupError) return reason;
  const kind = reason instanceof Error ? reason.message : "";
  switch (kind) {
    case "login": return new CloudflareSetupError(t("Cloudflare sign-in failed or timed out. Try again.",
      "Cloudflare の認証に失敗したか、時間切れになりました。もう一度お試しください。"));
    case "accounts": return new CloudflareSetupError(t("Sign in with the Cloudflare account for this Mac.",
      "この Mac で使う Cloudflare アカウントでログインしてください。"));
    case "subdomain": return new CloudflareSetupError(t("Register a workers.dev subdomain in Cloudflare → Workers & Pages, then try again.",
      "Cloudflare の Workers & Pages で workers.dev サブドメインを登録し、再試行してください。"));
    case "deploy": return new CloudflareSetupError(t("Worker deployment failed. Check Workers permissions and retry.",
      "Worker を公開できませんでした。Workers の権限を確認して再試行してください。"));
    case "turn": return new CloudflareSetupError(t("Check TURN access in Cloudflare → Realtime → TURN Server, then retry.",
      "Cloudflare の Realtime → TURN Server で利用権限を確認し、再試行してください。"));
    default: return new CloudflareSetupError(t("Could not prepare Cloudflare. Check Keychain access and try again.",
      "Cloudflare の設定を準備できませんでした。キーチェーンへのアクセスを確認して再試行してください。"));
  }
}

export function cloudflareSetup(node: string, remote: string, client: string, run = cloudflareCli) {
  return async ({ account, vault, previous, signal, progress, choose, onRevokeFailure }: CloudflareOptions): Promise<OwnerRtcConfig> => {
    const key = account + ".setup";
    const cwd = await mkdtemp(join(tmpdir(), "hvc-cloudflare-"));
    let cli: CloudflareCli | undefined;
    try {
      const saved = await vault.get(key);
      let record = saved ? deployment.parse(JSON.parse(saved)) : undefined;
      if (previous && (!record || record.hostToken !== previous.hostToken || record.turn.kind !== "created" ||
          previous.turnID !== record.turn.turnID || previous.turnSecret !== record.turn.turnSecret ||
          !previous.origin.startsWith("https://" + record.name + "."))) throw new Error("accounts");
      signal.throwIfAborted();
      cli = run(node, join(remote, "node_modules/cf/bin/cf"), cwd, signal);
      await cli.login((url, code) => progress({ kind: "login", url, code }));
      signal.throwIfAborted();
      progress({ kind: "starting" });
      const accounts = await cli.accounts();
      signal.throwIfAborted();
      if (!accounts.length) throw new Error("accounts");
      const accountID = record?.accountID ?? (accounts.length === 1 ? accounts[0]!.id : await choose(accounts));
      if (!accounts.some(item => item.id === accountID)) throw new Error("accounts");
      signal.throwIfAborted();
      if (!record) {
        record = deployment.parse({ accountID, name: "hvc-remote-" + randomBytes(12).toString("hex"),
          hostToken: randomBytes(32).toString("hex"), turn: { kind: "new" } });
        await vault.set(key, JSON.stringify(record));
      }
      if (record.turn.kind !== "created") {
        progress({ kind: "turn" });
        // A key's secret is returned only once.
        if (record.turn.kind === "issuing" && await cli.turnExists(accountID, record.name)) {
          throw new CloudflareSetupError(t(
            `Cloudflare already issued “${record.name}” but its secret was lost. Remove that key in Realtime → TURN Server, then retry.`,
            `「${record.name}」の TURN キーは発行済みですが、秘密鍵を保存できていません。Realtime → TURN Server でそのキーを削除してから再試行してください。`));
        }
        signal.throwIfAborted();
        record.turn = { kind: "issuing" };
        await vault.set(key, JSON.stringify(record));
        signal.throwIfAborted();
        const issued = await cli.createTurn(accountID, record.name);
        record.turn = { kind: "created", ...rtcConfig.pick({ turnID: true, turnSecret: true }).parse(issued) };
        await vault.set(key, JSON.stringify(record));
      }
      signal.throwIfAborted();
      progress({ kind: "publishing" });
      await prepare(cwd, remote, client, record, record.turn);
      signal.throwIfAborted();
      const origin = await cli.deploy(accountID, record.name);
      if (previous && origin !== previous.origin) throw new Error("deploy");
      signal.throwIfAborted();
      return { origin, hostToken: record.hostToken, turnID: record.turn.turnID, turnSecret: record.turn.turnSecret };
    } catch (error) {
      throw setupError(error);
    } finally {
      try {
        await cli?.revoke();
      } catch {
        onRevokeFailure();
      } finally {
        await rm(cwd, { recursive: true, force: true });
      }
    }
  };
}
