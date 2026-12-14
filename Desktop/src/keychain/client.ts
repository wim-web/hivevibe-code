import { promisify } from "node:util";
import koffi from "koffi";
import { notFound, type Reply, type Request, requirement, serviceID } from "./protocol";

const xpc = koffi.load("/usr/lib/system/libxpc.dylib");
const create = xpc.func("void *xpc_session_create_xpc_service(const char *, void *, uint64_t, void **)");
const send = promisify(xpc.func("void *xpc_session_send_message_with_reply_sync(void *, void *, void **)").async);
const cancel = xpc.func("void xpc_session_cancel(void *)");
const release = xpc.func("void xpc_release(void *)");
const dictionary = xpc.func("void *xpc_dictionary_create_empty(void)");
const set = xpc.func("void xpc_dictionary_set_string(void *, const char *, const char *)");
const get = xpc.func("const char *xpc_dictionary_get_string(void *, const char *)");

const cf = koffi.load("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation");
const free = cf.func("void CFRelease(void *)");
const string = cf.func("void *CFStringCreateWithCString(void *, const char *, uint32_t)");
const read = cf.func("uint8_t CFStringGetCString(void *, void *, intptr_t, uint32_t)");
const bundle = cf.func("void *CFBundleGetMainBundle(void)");
const info = cf.func("void *CFBundleGetValueForInfoDictionaryKey(void *, void *)");
const security = koffi.load("/System/Library/Frameworks/Security.framework/Security");
const compile = security.func("int32_t SecRequirementCreateWithString(void *, uint32_t, _Out_ void **)");
const sender = security.func("int32_t SecCodeCreateWithXPCMessage(void *, uint32_t, _Out_ void **)");
const check = security.func("int32_t SecCodeCheckValidity(void *, uint32_t, void *)");
const utf8 = 0x08000100;

function serviceRequirement() {
  const key = string(null, "HVCKeychainSigner", utf8);
  const fingerprint = Buffer.alloc(41);
  try {
    const value = info(bundle(), key);
    if (!value || !read(value, fingerprint, fingerprint.length, utf8)) throw new Error("Missing Keychain signer.");
  } finally { free(key); }
  const rule = string(null, requirement(serviceID, fingerprint.toString("ascii", 0, 40)), utf8);
  const out = [null];
  try {
    if (compile(rule, 0, out)) throw new Error("Invalid Keychain service requirement.");
    return out[0];
  } finally { free(rule); }
}

const rule = serviceRequirement();
const unavailable = () => new Error("Could not authenticate the HiveVibe Code Keychain service.");

async function exchange(session: bigint, input: string): Promise<Reply | undefined> {
  const message = dictionary();
  try {
    set(message, "request", input);
    const reply = await send(session, message, null);
    if (!reply) return;
    try {
      const code = [null];
      if (sender(reply, 0, code)) throw unavailable();
      try { if (check(code[0], 0, rule)) throw unavailable(); }
      finally { free(code[0]); }
      const response = get(reply, "response");
      if (!response) throw unavailable();
      return JSON.parse(response);
    } finally { release(reply); }
  } finally { release(message); }
}

let active: bigint | undefined;
let pending = Promise.resolve();

function disconnect() {
  if (!active) return;
  cancel(active);
  release(active);
  active = undefined;
}

async function perform(request: Request) {
  let result: Reply;
  try {
    // launchd can retire an idle service. Reconnect only for an unanswered
    // handshake, before sending an account or credential. Never replay writes.
    let hello = active ? await exchange(active, "hello") : undefined;
    if (!hello) {
      disconnect();
      active = create(serviceID, null, 0, null);
      if (!active) throw unavailable();
      hello = await exchange(active, "hello");
    }
    if (!active || hello?.status !== 0) throw unavailable();
    const reply = await exchange(active, JSON.stringify(request));
    if (!reply) throw unavailable();
    result = reply;
  } catch (error) {
    disconnect();
    throw error;
  }
  if (result.status === notFound && request.op === "get") return;
  if (result.status !== 0) throw new Error(`Keychain operation failed (${result.status}).`);
  return result.value;
}

export function requestKeychain(request: Request) {
  const result = pending.then(() => perform(request));
  pending = result.then(() => {}, () => {});
  return result;
}
