import { expect, it, vi } from "vitest";
import { keyringVault } from "../providers/credentials";
import { keychainService, linkedVaultService, requirement, serviceID, validRequest } from "./protocol";

const requestKeychain = vi.hoisted(() => vi.fn());
const direct = vi.hoisted(() => vi.fn());
vi.mock("./client", () => ({ requestKeychain }));
vi.mock("@napi-rs/keyring", () => ({ AsyncEntry: direct }));

it("restricts the XPC service to hvc generic passwords and workspace digests", () => {
  const get = {op: "get", account: "local:日本語", service: keychainService};
  for (const service of [keychainService, linkedVaultService, keychainService + "." + "f".repeat(64)]) {
    expect(validRequest({...get, service})).toBe(true);
    expect(validRequest({...get, service, op: "remove"})).toBe(true);
    expect(validRequest({...get, service, op: "set", value: "更新"})).toBe(true);
  }
  for (const changes of [
    {service: "dev.hivevibe.code.model-key"}, {service: "dev.hivevibe.code.linked-environment"},
    {service: "dev.hivevibe.code.model-key." + "f".repeat(64)},
    {service: "other"}, {service: keychainService + ".test"}, {service: linkedVaultService + ".test"},
    {service: keychainService + "." + "a".repeat(65)}, {account: ""}, {account: "a\0b"},
    {op: "list"}, {op: "set"}, {op: "set", value: 1},
  ]) expect(validRequest({...get, ...changes})).toBe(false);
  expect(validRequest(null)).toBe(false);
});

it("requires a full certificate fingerprint in the peer rule", () => {
  expect(() => requirement(serviceID, "")).toThrow();
  expect(() => requirement(serviceID, "a".repeat(40) + '" or always')).toThrow();
  expect(requirement(serviceID, "A".repeat(40))).toContain("certificate leaf");
});

it("routes all packaged credential operations through the helper and fails closed", async () => {
  const vault = keyringVault(linkedVaultService, true);
  requestKeychain.mockResolvedValueOnce("fixture");
  expect(await vault.get("a")).toBe("fixture");
  await vault.set("a", "new");
  await vault.remove("a");
  expect(requestKeychain.mock.calls).toEqual([
    [{ op: "get", service: linkedVaultService, account: "a" }],
    [{ op: "set", service: linkedVaultService, account: "a", value: "new" }],
    [{ op: "remove", service: linkedVaultService, account: "a" }],
  ]);
  requestKeychain.mockRejectedValue(new Error("untrusted"));
  await expect(vault.get("a")).rejects.toThrow("untrusted");
  await expect(vault.set("a", "value")).rejects.toThrow("untrusted");
  await expect(vault.remove("a")).rejects.toThrow("untrusted");
  expect(direct).not.toHaveBeenCalled();
});
