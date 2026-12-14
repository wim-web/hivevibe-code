import { crc32, gunzipSync, inflateRawSync } from "node:zlib";
import type { ArchiveEntry } from "./contract";
import { FileError } from "./errors";

const byteLimit = 50 * 1024 * 1024;
const entryLimit = 2_048;
const pathLimit = 1_024;
export const archiveEntryByteLimit = 10 * 1024 * 1024;

interface Member extends ArchiveEntry {
  bytes?: Buffer;
}

export function isArchive(fileName: string): boolean {
  return /\.(?:zip|jar|tar|gz|tgz)$/i.test(fileName);
}

function badArchive(): never {
  throw new FileError("invalidArchive");
}

function boundedPath(name: string): string {
  if (!name || name.length > pathLimit || name.includes("\0")) badArchive();
  return name;
}

function expansionLimit(inputSize: number): number {
  return Math.min(byteLimit, inputSize * 200);
}

function zipMembers(bytes: Buffer): Member[] {
  const u16 = (at: number) => bytes.readUInt16LE(at);
  const u32 = (at: number) => bytes.readUInt32LE(at);
  const u64 = (at: number) => {
    const value = Number(bytes.readBigUInt64LE(at));
    return Number.isSafeInteger(value) ? value : badArchive();
  };
  let end = bytes.length - 22;
  for (; end >= Math.max(0, bytes.length - 65_557); end--) {
    if (u32(end) === 0x06054b50 && end + 22 + u16(end + 20) === bytes.length) break;
  }
  if (end < Math.max(0, bytes.length - 65_557) || u16(end + 4) || u16(end + 6)) badArchive();
  let count = u16(end + 10);
  let size = u32(end + 12);
  let start = u32(end + 16);
  if (count === 0xffff || size === 0xffffffff || start === 0xffffffff) {
    const locator = end - 20;
    const record = locator - 56;
    if (record < 0 || u32(locator) !== 0x07064b50 || u32(record) !== 0x06064b50 ||
        u64(record + 4) !== 44 || u32(record + 16) || u32(record + 20) || u32(locator + 4) ||
        u64(locator + 8) !== record || u32(locator + 16) !== 1 || u64(record + 24) !== u64(record + 32)) badArchive();
    count = u64(record + 32);
    size = u64(record + 40);
    start = u64(record + 48);
    end = record;
    if (start !== end - size) badArchive();
  } else if (u16(end + 8) !== count) badArchive();
  if (count > entryLimit || size > end || start > end - size) badArchive();
  const central = end - size;
  const base = central - start;
  const members: Member[] = [];
  let offset = central;
  let expandedBudget = expansionLimit(bytes.length);
  let compressedBudget = central - base;
  for (let index = 0; index < count; index++) {
    if (end - offset < 46 || u32(offset) !== 0x02014b50 || u16(offset + 34)) badArchive();
    const flags = u16(offset + 8);
    const method = u16(offset + 10);
    if ((flags & 0x41) || (method !== 0 && method !== 8)) badArchive();
    const nameStart = offset + 46;
    const extraStart = nameStart + u16(offset + 28);
    const extraEnd = extraStart + u16(offset + 30);
    const next = extraEnd + u16(offset + 32);
    if (next > end || extraStart - nameStart > pathLimit) badArchive();
    const name = bytes.subarray(nameStart, extraStart);
    let path = name.toString("utf8");
    let zip64Start = 0;
    let zip64End = 0;
    for (let field = extraStart; field < extraEnd;) {
      if (extraEnd - field < 4) badArchive();
      const tag = u16(field);
      const from = field + 4;
      const to = from + u16(field + 2);
      if (to > extraEnd) badArchive();
      if (tag === 1) {
        zip64Start = from;
        zip64End = to;
      } else if (tag === 0x7075 && !(flags & 0x800) && to - from >= 5 &&
                 bytes[from] === 1 && u32(from + 1) === crc32(name)) {
        path = bytes.toString("utf8", from + 5, to);
      }
      field = to;
    }
    boundedPath(path);
    const zip64 = (value: number) => {
      if (value !== 0xffffffff) return value;
      if (zip64End - zip64Start < 8) badArchive();
      const result = u64(zip64Start);
      zip64Start += 8;
      return result;
    };
    const length = zip64(u32(offset + 24));
    const compressed = zip64(u32(offset + 20));
    const local = base + zip64(u32(offset + 42));
    if (length > expandedBudget || compressed > compressedBudget ||
        central - local < 30 || u32(local) !== 0x04034b50 ||
        u16(local + 6) !== flags || u16(local + 8) !== method) badArchive();
    const payload = local + 30 + u16(local + 26) + u16(local + 28);
    if (payload > central || compressed > central - payload) badArchive();
    const input = bytes.subarray(payload, payload + compressed);
    const content = method === 0 ? input : inflateRawSync(input, { maxOutputLength: Math.max(1, length) });
    if (content.length !== length || crc32(content) !== u32(offset + 16)) badArchive();
    const attributes = u32(offset + 38);
    const directory = path.endsWith("/") || Boolean(attributes & 0x10);
    const mode = attributes >>> 16;
    const canPreview = !directory && (mode & 0o170000) !== 0o120000 && length <= archiveEntryByteLimit;
    members.push({ path, size: length, kind: directory ? "directory" : "file", index,
      ...(canPreview ? { bytes: content } : {}) });
    expandedBudget -= length;
    compressedBudget -= compressed;
    offset = next;
  }
  if (offset !== end) badArchive();
  return members;
}

// Adapted from T3 Code v0.1.12 apps/web/src/components/files/binaryPreview.worker.ts.
function tarMembers(bytes: Buffer): Member[] {
  const members: Member[] = [];
  const files = new Map<string, Member>();
  const text = (offset: number, length: number) => bytes.toString("utf8", offset, offset + length).split("\0", 1)[0] ?? "";
  const octal = (offset: number, length: number) => {
    const value = text(offset, length).trim();
    if (!/^[0-7]*$/.test(value)) badArchive();
    return Number.parseInt(value || "0", 8);
  };
  let longPath: string | undefined;
  let longLink: string | undefined;
  const global = new Map<string, string>();
  const local = new Map<string, string>();
  let offset = 0;
  let records = 0;
  while (offset + 512 <= bytes.length) {
    if (bytes.subarray(offset, offset + 512).every((byte) => byte === 0)) break;
    if (++records > entryLimit * 2 || members.length >= entryLimit) badArchive();
    let checksum = 0;
    for (let index = 0; index < 512; index++) {
      checksum += index >= 148 && index < 156 ? 32 : bytes[offset + index]!;
    }
    if (checksum !== octal(offset + 148, 8)) badArchive();
    const type = text(offset + 156, 1);
    const metadata = type === "L" || type === "K" || type === "x" || type === "g";
    const attribute = (name: string) => metadata ? undefined : local.get(name) ?? global.get(name);
    const sizeAttribute = attribute("size");
    const size = sizeAttribute ? Number(sizeAttribute) : octal(offset + 124, 12);
    const begin = offset + 512;
    if ((sizeAttribute && !/^\d+$/.test(sizeAttribute)) || !Number.isSafeInteger(size) ||
        size < 0 || size > bytes.length - begin) badArchive();
    const content = bytes.subarray(begin, begin + size);
    const prefix = text(offset + 257, 6) === "ustar" && text(offset + 263, 2) === "00" ? text(offset + 345, 155) : "";
    const name = text(offset, 100);
    const path = attribute("path") || longPath || (prefix ? `${prefix}/${name}` : name);
    const link = attribute("linkpath") ?? longLink ?? text(offset + 157, 100);
    const mtime = attribute("mtime");
    offset = begin + Math.ceil(size / 512) * 512;
    if (offset > bytes.length) badArchive();

    if (metadata) {
      if (content.length > 65_536) badArchive();
      if (type === "L") longPath = content.toString("utf8").split("\0", 1)[0];
      else if (type === "K") longLink = content.toString("utf8").split("\0", 1)[0];
      else {
        for (let cursor = 0; cursor < content.length;) {
          const separator = content.indexOf(32, cursor);
          if (separator <= cursor || separator - cursor > 10) badArchive();
          const length = content.toString("ascii", cursor, separator);
          const end = cursor + Number(length);
          if (!/^[1-9]\d*$/.test(length) || end <= separator + 1 || end > content.length || content[end - 1] !== 10) badArchive();
          const record = content.toString("utf8", separator + 1, end - 1);
          const equals = record.indexOf("=");
          if (equals < 1) badArchive();
          const key = record.slice(0, equals);
          const value = record.slice(equals + 1);
          if (["path", "linkpath", "size", "mtime"].includes(key)) {
            if (type === "x") local.set(key, value);
            else if (value || key === "linkpath") global.set(key, value);
            else global.delete(key);
          }
          cursor = end;
        }
      }
      continue;
    }

    longPath = undefined;
    longLink = undefined;
    local.clear();
    boundedPath(path);
    if (mtime && !/^[+-]?\d+(?:\.\d+)?$/.test(mtime)) badArchive();
    const linked = type === "1" ? files.get(link) : undefined;
    if (type !== "" && type !== "0" && type !== "5" && !linked) {
      files.delete(path);
      continue;
    }
    const directory = type === "5";
    const member: Member = { path, size: linked?.size ?? size, kind: directory ? "directory" : "file", index: members.length };
    if (!directory) {
      member.bytes = linked ? linked.bytes : size <= archiveEntryByteLimit ? content : undefined;
      files.set(path, member);
    } else {
      files.delete(path);
      files.delete(path.replace(/\/+$/, ""));
    }
    members.push(member);
  }
  if (!members.length) badArchive();
  return members;
}

export function archiveMembers(name: string, bytes: Buffer): Member[] {
  if (bytes.length > byteLimit) throw new FileError("previewTooLarge");
  try {
    if (/\.(zip|jar)$/i.test(name) || (bytes.length >= 4 && [0x04034b50, 0x06054b50].includes(bytes.readUInt32LE(0)))) {
      return zipMembers(bytes);
    }
    if (/\.(gz|tgz)$/i.test(name) || bytes[0] === 0x1f) {
      const expanded = gunzipSync(bytes, { maxOutputLength: Math.max(1, expansionLimit(bytes.length)) });
      if (/(?:\.tar\.gz|\.tgz|\.tar)$/i.test(name)) return tarMembers(expanded);
      return [{ path: name.replace(/\.gz$/i, "") || "contents", size: expanded.length, kind: "file", index: 0,
        ...(expanded.length <= archiveEntryByteLimit ? { bytes: expanded } : {}) }];
    }
    return tarMembers(bytes);
  } catch (error) {
    if (error instanceof FileError) throw error;
    return badArchive();
  }
}
