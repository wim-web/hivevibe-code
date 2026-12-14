import { promisify } from "node:util";
import koffi from "koffi";

const cf = koffi.load("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation");
const security = koffi.load("/System/Library/Frameworks/Security.framework/Security");
const createString = cf.func("void *CFStringCreateWithBytes(void *, const uint8_t *, intptr_t, uint32_t, uint8_t)");
const createDictionary = cf.func("void *CFDictionaryCreateMutable(void *, intptr_t, const void *, const void *)");
const setValue = cf.func("void CFDictionarySetValue(void *, const void *, const void *)");
const release = cf.func("void CFRelease(const void *)");
const keyCallbacks = cf.symbol("kCFTypeDictionaryKeyCallBacks");
const valueCallbacks = cf.symbol("kCFTypeDictionaryValueCallBacks");
const constant = (name: string) => koffi.decode(security.symbol(name), "void *") as bigint;
const itemClass = constant("kSecClass");
const genericPassword = constant("kSecClassGenericPassword");
const serviceKey = constant("kSecAttrService");
const accountKey = constant("kSecAttrAccount");
const copyMatching = promisify(security.func("int32_t SecItemCopyMatching(const void *, void **)").async);
const errSecItemNotFound = -25300;
const utf8 = 0x08000100;

function setString(query: bigint, key: bigint, value: string) {
  const bytes = Buffer.from(value);
  const string = createString(null, bytes, bytes.length, utf8, 0);
  if (!string) throw new Error("Could not create a Keychain search attribute.");
  try { setValue(query, key, string); }
  finally { release(string); }
}

// Omit kSecReturnData and the output buffer so discovery never retrieves passwords.
export async function keychainItemExists(service: string, account: string): Promise<boolean> {
  const query = createDictionary(null, 0, keyCallbacks, valueCallbacks);
  if (!query) throw new Error("Could not create a Keychain query.");
  try {
    setValue(query, itemClass, genericPassword);
    setString(query, serviceKey, service);
    setString(query, accountKey, account);
    const status = await copyMatching(query, null);
    if (status === errSecItemNotFound) return false;
    if (status !== 0) throw new Error(`Keychain lookup failed (${status}).`);
    return true;
  } finally { release(query); }
}
