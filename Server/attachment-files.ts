import { lstatSync, renameSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { attachmentKeyPattern, maxStoredFileBytes, type StoredFile } from "./attachment-reference.ts";

export function storedFilePath(directory: string | undefined, file: StoredFile, commit = false) {
  const unavailable = new Error("This attachment is unavailable. Attach the file again.");
  if (!directory || !isAbsolute(directory) || typeof file?.key !== "string" || !attachmentKeyPattern.test(file.key) ||
      !Number.isSafeInteger(file.sizeBytes) || file.sizeBytes <= 0 || file.sizeBytes > maxStoredFileBytes) throw unavailable;
  const path = join(directory, file.key);
  const draft = join(directory, ".draft-" + file.key);
  try {
    if (!lstatSync(directory).isDirectory()) throw unavailable;
    const saved = lstatSync(path, { throwIfNoEntry: false });
    const stat = saved ?? lstatSync(draft);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== file.sizeBytes) throw unavailable;
    if (saved) return path;
    if (!commit) return draft;
    // Sent files outlive the draft. Forks and retries can use the same copy.
    renameSync(draft, path);
    return path;
  } catch {
    throw unavailable;
  }
}

export function prepareStoredFile(directory: string | undefined, id: string, name: string, file: StoredFile) {
  const path = storedFilePath(directory, file, true);
  return {
    prompt: `Attached file ${JSON.stringify(name)} at local path ${JSON.stringify(path)}`,
    metadata: { id, name, mimeType: "application/octet-stream", storedFile: { key: file.key, sizeBytes: file.sizeBytes } },
  };
}
