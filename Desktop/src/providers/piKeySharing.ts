import { z } from "zod";
import { findPiKeychainReference, isPiKeychainReference, piKeychainCommand } from "../../../Server/pi-key-reference.ts";
import type { CatalogProvider, ProviderEntry } from "./contract";
import { piCatalogID } from "./model";
import type { ProviderTransport } from "./server";
import { t } from "../i18n";

function reference(account: string, route: CatalogProvider | undefined, service: string | undefined) {
  const id = piCatalogID(account);
  const provider = route?.authProvider ?? (id && /^custom-[a-f0-9]{32}$/.test(id) ? undefined : id);
  const command = piKeychainCommand(service, account);
  if (command) return {provider, command};
}

export function piKeyShareStatus(account: string, route: CatalogProvider | undefined, service: string | undefined,
  keySaved: boolean, auth: Record<string, unknown>): ProviderEntry["piKeyShare"] {
  const target = reference(account, route, service);
  if (!target) return;
  if (!target.provider) return findPiKeychainReference(auth, target.command) ? "shared" : undefined;
  const current = Object.hasOwn(auth, target.provider) ? auth[target.provider] : undefined;
  if (isPiKeychainReference(current, target.command)) return "shared";
  if (keySaved && route?.apiKey?.keyOnly) return current === undefined ? "available" : "occupied";
}

const response = z.object({
  type: z.literal("piKeyShare"), status: z.enum(["ok", "occupied", "unavailable"]),
});

export async function writePiKeyShare(transport: ProviderTransport, loginDirectory: string,
  account: string, route: CatalogProvider | undefined, service: string | undefined, shared: boolean) {
  const target = reference(account, route, service);
  if (!target || (shared && !target.provider)) throw new Error(t("Pi key sharing is unavailable for this provider.", "このプロバイダーのキーは Pi と共有できません。"));
  const [event] = await transport.request("pi-key-share.ts", {HVC_LOGIN_DIR: loginDirectory},
    {type: "piKeyShare", action: shared ? "share" : "unshare", provider: target.provider, account, service},
    value => response.safeParse(value).success).catch(() => []);
  const status = response.safeParse(event).data?.status;
  if (status === "ok") return;
  if (status === "occupied") {
    throw new Error(t("Pi already has a credential for this provider.", "Pi にはこのプロバイダーの認証情報がすでにあります。"));
  }
  throw new Error(t("Could not update Pi’s auth.json. Check the file and try again.", "Pi の auth.json を更新できませんでした。ファイルを確認して、もう一度お試しください。"));
}
