import koffi from "koffi";
import { expect, it, vi } from "vitest";
import { keyringVault } from "./credentials";

// Build the actual Core Foundation dictionary, but keep tests off the login keychain.
const lookup = vi.hoisted(() => vi.fn());
vi.mock("koffi", async importOriginal => {
  const { default: native } = await importOriginal<typeof import("koffi")>();
  return {default: {
    decode: native.decode,
    load(path: string) {
      const lib = native.load(path);
      if (!path.endsWith("/Security")) return lib;
      return {
        symbol: (name: string) => lib.symbol(name),
        func(signature: string) {
          expect(signature).toContain("SecItemCopyMatching");
          return {async: lookup};
        },
      };
    },
  }};
});

it("asks macOS for a match by service and account with no result data", async () => {
  const cf = koffi.load("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation");
  const security = koffi.load("/System/Library/Frameworks/Security.framework/Security");
  const constant = (name: string) => koffi.decode(security.symbol(name), "void *");
  const count = cf.func("intptr_t CFDictionaryGetCount(const void *)");
  const get = cf.func("const void *CFDictionaryGetValue(const void *, const void *)");
  const readString = cf.func("uint8_t CFStringGetCString(const void *, void *, intptr_t, uint32_t)");
  const service = "dev.hivevibe.code.model-key.fixture";
  const account = "local:http://localhost:1234/日本語";
  const vault = keyringVault(service, true);
  let status = 0;
  lookup.mockImplementation((query: bigint, result: unknown, done: (error: null, status: number) => void) => {
    expect(result).toBeNull();
    expect(Number(count(query))).toBe(3);
    expect(get(query, constant("kSecClass"))).toBe(constant("kSecClassGenericPassword"));
    for (const [key, value] of [["kSecAttrService", service], ["kSecAttrAccount", account]] as const) {
      const buffer = Buffer.alloc(128);
      const field = get(query, constant(key));
      expect(field).toBeTruthy();
      expect(readString(field, buffer, buffer.length, 0x08000100)).toBe(1);
      expect(buffer.toString("utf8", 0, buffer.indexOf(0))).toBe(value);
    }
    done(null, status);
  });
  await expect(vault.exists(account)).resolves.toBe(true);
  status = -25300;
  await expect(vault.exists(account)).resolves.toBe(false);
  status = -25308;
  await expect(vault.exists(account)).rejects.toThrow("-25308");
  expect(lookup).toHaveBeenCalledTimes(3);
});
