import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, unlink, writeFile } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import { storedFilePath } from "../../../Server/attachment-files";
import { maxStoredFileBytes, type StoredFile } from "../../../Server/attachment-reference";
import { t } from "../i18n";

export async function storeAttachment(root: string, name: string, source: string | Uint8Array): Promise<StoredFile> {
  const directory = join(root, "attachments");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new Error("Invalid attachment directory.");
  const suffix = extname(name);
  const key = randomUUID() + (/^\.[a-z0-9]{1,16}$/i.test(suffix) ? suffix : "");
  const path = join(directory, ".draft-" + key);
  const invalid = new Error(t("Choose a nonempty file up to 2 GB.", "空でない2 GB以下のファイルを選んでください。"));
  if (typeof source === "string" && !isAbsolute(source)) throw invalid;
  const input = typeof source === "string"
    ? await open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) : undefined;
  try {
    const before = await input?.stat();
    const sizeBytes = typeof source === "string" ? before!.size : source.byteLength;
    if ((before && !before.isFile()) || !sizeBytes || sizeBytes > maxStoredFileBytes) throw invalid;
    const output = await open(path, "wx", 0o600);
    try {
      if (typeof source === "string") {
        await output.writeFile(input!.createReadStream({ autoClose: false, end: sizeBytes - 1 }));
        const after = await input!.stat();
        if (before!.size !== after.size || before!.mtimeMs !== after.mtimeMs || (await output.stat()).size !== sizeBytes) {
          throw new Error(t("The file changed while attaching it.", "添付中にファイルが変更されました。"));
        }
      } else await output.writeFile(source);
    } catch (error) {
      await unlink(path).catch(() => {});
      throw error;
    } finally { await output.close(); }
    return { key, sizeBytes };
  } finally { await input?.close(); }
}

export async function exportAttachment(root: string, file: StoredFile, destination: string) {
  const path = storedFilePath(join(root, "attachments"), file);
  const input = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await input.stat();
    const target = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (target && stat.dev === target.dev && stat.ino === target.ino) return;
    if (!stat.isFile() || stat.size !== file.sizeBytes || (target && !target.isFile())) throw new Error("Invalid file.");
    await writeFile(destination, input.createReadStream({ autoClose: false }), { mode: 0o600 });
  } finally { await input.close(); }
}
