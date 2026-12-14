import assert from "node:assert/strict";
import koffi from "koffi";
import { keychainService, keyringVault } from "../src/providers/credentials";
import { linkedVaultService } from "../src/keychain/protocol";

const security = koffi.load("/System/Library/Frameworks/Security.framework/Security");
assert.equal(security.func("int32_t SecKeychainSetUserInteractionAllowed(uint8_t)")(0), 0);
const [operation, id] = process.argv.slice(2);
assert.ok(id && /^hvc-test-[a-f0-9-]{36}$/.test(id));
const account = id + "/テスト";

async function probe() {
  for (const name of [keychainService, linkedVaultService, keychainService + "." + "f".repeat(64)]) {
    const vault = keyringVault(name, true);
    switch (operation) {
      case "create":
        assert.equal(await vault.exists(account), false);
        assert.equal(await vault.get(account), undefined);
        await vault.set(account, "fixture-" + name);
        assert.equal(await vault.exists(account), true);
        break;
      case "upgrade":
        assert.equal(await vault.get(account), "fixture-" + name);
        await vault.set(account, "更新\n" + name);
        assert.equal(await vault.get(account), "更新\n" + name);
        break;
      case "reject":
        await assert.rejects(vault.get(account), /Could not authenticate/);
        return;
      case "remove":
        await vault.remove(account);
        await vault.remove(account);
        assert.equal(await vault.exists(account), false);
        assert.equal(await vault.get(account), undefined);
        break;
      default: throw new Error("Unknown probe operation.");
    }
  }
  await assert.rejects(keyringVault("invalid", true).get(account), /-50/);
}

probe().catch(error => { console.error(error); process.exitCode = 1; });
