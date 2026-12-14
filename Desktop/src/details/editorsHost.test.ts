import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { installedEditors, openEditorFolder } from "./editorsHost";

it("resolves allowlisted installed app names, ignores unknown apps, and passes the folder as an argument", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hvc-editor-test-"));
  const launch = vi.fn(async () => {});
  const host = { platform: "darwin" as const, applicationDirectories: [directory], launch };
  try {
    const app = join(directory, "Visual Studio Code.app");
    await mkdir(app);
    await mkdir(join(directory, "Unlisted.app"));
    expect(await installedEditors(host)).toEqual([{ id: "vscode", label: "VS Code" }, { id: "file-manager", label: "Finder" }]);
    const folder = join(directory, "checkout with spaces");
    await expect(openEditorFolder(folder, "file-manager", host)).resolves.toBe(false);
    await expect(openEditorFolder(folder, "zed", host)).rejects.toThrow("no longer installed");
    await expect(openEditorFolder(folder, "Unlisted.app", host)).rejects.toThrow("Unknown editor");
    await expect(openEditorFolder("relative", "vscode", host)).rejects.toThrow("invalid");
    await expect(openEditorFolder(folder, "vscode", host)).resolves.toBe(true);
    expect(launch.mock.calls).toEqual([[app, folder]]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
