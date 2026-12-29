import { threadIDPattern } from "../shared/protocol";
import { secretPattern } from "../shared/rtc";

interface DeviceRef { phone: string; id: string }
export interface Access extends DeviceRef { token: string }
type Selection = DeviceRef | { invite: Access } | "none" | "unknown";

const legacyKey = "hvc.webrtc.v1";
const selectionKey = "hvc.webrtc.v2.selection";
const defaultKey = "hvc.webrtc.v2.default";
const accessPrefix = "hvc.webrtc.v2.access.";
const credentialsKey = ({ phone, id }: DeviceRef) => accessPrefix + phone + "." + id;
const nameKey = (id: string) => "hvc.webrtc.v2.name." + id;
const phonePattern = /^[0-9a-f]{64}$/;

export let accessStorageUnavailable = false;

function readJSON(storage: Storage, key: string): unknown {
  try {
    return JSON.parse(storage.getItem(key) ?? "null");
  } catch {
    return undefined;
  }
}

function validAccess(value: unknown): value is Access {
  const access = value as Partial<Access> | null;
  return typeof access?.phone === "string" && phonePattern.test(access.phone)
    && typeof access.id === "string" && (access.id === "invite" || threadIDPattern.test(access.id))
    && typeof access.token === "string" && secretPattern.test(access.token);
}

export function invitation(hash: string): Access | undefined {
  const parts = /^#hvc=([0-9a-f]{64})\.([\w-]{43})$/.exec(hash);
  if (parts) return { phone: parts[1]!, id: "invite", token: parts[2]! };
}

function savedAccess(key: string) {
  const value = readJSON(localStorage, key);
  if (validAccess(value) && value.id !== "invite" && credentialsKey(value) === key) return value;
}

function writeAccess(access: Access) {
  const previous = savedAccesses().find(item => item.phone === access.phone);
  localStorage.setItem(credentialsKey(access), JSON.stringify(access));
  if (previous && previous.id !== access.id) {
    const name = localStorage.getItem(nameKey(previous.id));
    if (name) localStorage.setItem(nameKey(access.id), name);
    removeAccess(previous);
  }
}

function removeAccess(access: DeviceRef) {
  localStorage.removeItem(credentialsKey(access));
  localStorage.removeItem(nameKey(access.id));
}

function savedAccesses() {
  const entries = [];
  for (let index = 0; index < localStorage.length; index++) {
    const key = localStorage.key(index);
    if (key?.startsWith(accessPrefix)) {
      const access = savedAccess(key);
      if (access) entries.push(access);
    }
  }
  return entries;
}

function selection(): Selection | undefined {
  const value = readJSON(sessionStorage, selectionKey);
  if (value === "none" || value === "unknown") return value;
  const item = value as (Partial<DeviceRef> & { invite?: unknown }) | null;
  if (validAccess(item?.invite) && item.invite.id === "invite") return { invite: item.invite };
  if (typeof item?.phone === "string" && phonePattern.test(item.phone)
      && typeof item.id === "string" && threadIDPattern.test(item.id)) return { phone: item.phone, id: item.id };
}

function pin(value: Selection) {
  sessionStorage.setItem(selectionKey, JSON.stringify(value));
}

export function deviceStorageKey(key: string) {
  const current = typeof sessionStorage === "undefined" ? undefined : selection();
  return typeof current === "object" && "id" in current ? key + "." + current.id : key;
}

function select(access: Access) {
  localStorage.setItem(defaultKey, access.id);
  pin({ phone: access.phone, id: access.id });
}

export function selectDevice(id: string) {
  const target = threadIDPattern.test(id)
    ? savedAccesses().find(access => access.id.toLowerCase() === id.toLowerCase())
    : undefined;
  if (target) select(target);
  else pin("unknown");
}

export function hasAccessFragment(hash: string) {
  return hash.startsWith("#device=") || Boolean(invitation(hash));
}

export function acceptAccessFragment(hash: string) {
  if (!hasAccessFragment(hash)) return false;
  if (!accessStorageUnavailable) {
    try {
      const invite = invitation(hash);
      if (invite) pin({ invite });
      else selectDevice(hash.slice("#device=".length));
    } catch {
      accessStorageUnavailable = true;
    }
  }
  history.replaceState(history.state, "", location.pathname + location.search);
  return true;
}

function migrateLegacyData(id: string) {
  function move(storage: Storage, key: string) {
    const value = storage.getItem(key);
    if (value === null) return;
    const target = key + "." + id;
    if (storage.getItem(target) === null) storage.setItem(target, value);
    storage.removeItem(key);
  }
  move(localStorage, "hvc.remote.filter");
  move(localStorage, "hvc.remote.newThreadProject");
  move(localStorage, "hvc.remote.collapsed");
  move(sessionStorage, "hvc.remote.uploads");
}

export function startAccess() {
  accessStorageUnavailable = false;
  try {
    const legacy = readJSON(localStorage, legacyKey);
    const tab = readJSON(sessionStorage, legacyKey);
    for (const access of [legacy, tab]) {
      if (validAccess(access) && access.id !== "invite" && !savedAccesses().some(item => item.phone === access.phone)) {
        writeAccess(access);
      }
    }
    if (validAccess(legacy) && legacy.id !== "invite") migrateLegacyData(legacy.id);
    localStorage.removeItem(legacyKey);
    sessionStorage.removeItem(legacyKey);
    if (acceptAccessFragment(location.hash) || selection()) return;

    if (validAccess(tab) && tab.id === "invite") {
      pin({ invite: tab });
      return;
    }
    const last = localStorage.getItem(defaultKey);
    const macs = savedAccesses();
    const preferred = macs.find(item => item.id === last) ?? macs[0];
    pin(preferred ? { phone: preferred.phone, id: preferred.id } : "none");
  } catch {
    accessStorageUnavailable = true;
    acceptAccessFragment(location.hash);
  }
}

export function readAccess() {
  if (accessStorageUnavailable) return;
  const current = selection();
  if (typeof current !== "object") return undefined;
  if ("invite" in current) return current.invite;
  return savedAccess(credentialsKey(current));
}

export function unknownDevice() {
  return !accessStorageUnavailable && selection() === "unknown";
}

export function savedMacs() {
  const current = readAccess();
  return savedAccesses().map(({ phone, id }) => ({
    id, name: localStorage.getItem(nameKey(id)), active: current?.id === id && current.phone === phone,
  }));
}

export function rememberMacName(access: Access, name: string) {
  if (savedAccess(credentialsKey(access))) localStorage.setItem(nameKey(access.id), name);
}

export function forgetAccess(access: Access) {
  const active = readAccess();
  if (active?.phone === access.phone && active.id === access.id) pin("none");
  if (access.id !== "invite") removeAccess(access);
}

export function remember(access: Access | undefined, previous: Access) {
  if (!access) {
    forgetAccess(previous);
    return;
  }
  const active = readAccess();
  if (access.phone !== previous.phone || previous.id !== "invite" || active?.id !== "invite"
      || active.phone !== previous.phone || active.token !== previous.token) return;

  writeAccess(access);
  select(access);
}
