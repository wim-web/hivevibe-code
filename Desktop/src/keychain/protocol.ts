// Keep the signed XPC identity and saved credential namespaces stable across app ID changes.
export const serviceID = "dev.hivevibe.code.Keychain";
export const keychainService = "dev.hivevibe.code.model-key";
export const linkedVaultService = "dev.hivevibe.code.linked-environment";

export function requirement(id: string, fingerprint: string) {
  if (!/^[0-9a-f]{40}$/i.test(fingerprint)) throw new Error("Invalid Keychain signer.");
  return `identifier "${id}" and certificate leaf = H"${fingerprint}"`;
}

export type Request = { service: string; account: string } & (
  { op: "get" | "remove" } | { op: "set"; value: string }
);
export type Reply = { status: number; value?: string };
export const notFound = -25300;

export function validRequest(input: unknown): input is Request {
  if (!input || typeof input !== "object") return false;
  const { service, account, op, value } = input as Record<string, unknown>;
  return typeof service === "string" && (service === keychainService || service === linkedVaultService ||
    /^dev\.hivevibe\.code\.model-key\.[a-f0-9]{64}$/.test(service)) &&
    typeof account === "string" && account.length > 0 && !account.includes("\0") &&
    (op === "get" || op === "remove" || (op === "set" && typeof value === "string"));
}
