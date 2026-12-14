import { execFile } from "node:child_process";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { fileManagerID, type EditorChoice } from "./editors";

const run = promisify(execFile);
const macEditors = [
  ["cursor", "Cursor", "Cursor"], ["trae", "Trae", "Trae"], ["kiro", "Kiro", "Kiro"],
  ["vscode", "VS Code", "Visual Studio Code"], ["vscode-insiders", "VS Code Insiders", "Visual Studio Code - Insiders"],
  ["vscodium", "VSCodium", "VSCodium"], ["zed", "Zed", "Zed"], ["antigravity", "Antigravity", "Antigravity"],
  ["idea", "IntelliJ IDEA", "IntelliJ IDEA", "IntelliJ IDEA Ultimate", "IntelliJ IDEA CE"],
  ["aqua", "Aqua", "Aqua"], ["clion", "CLion", "CLion"], ["datagrip", "DataGrip", "DataGrip"],
  ["dataspell", "DataSpell", "DataSpell"], ["goland", "GoLand", "GoLand"], ["phpstorm", "PhpStorm", "PhpStorm"],
  ["pycharm", "PyCharm", "PyCharm", "PyCharm Professional Edition", "PyCharm CE", "PyCharm Community Edition"],
  ["rider", "Rider", "Rider"], ["rubymine", "RubyMine", "RubyMine"], ["rustrover", "RustRover", "RustRover"],
  ["webstorm", "WebStorm", "WebStorm"],
] as const;

interface EditorHostOptions {
  platform?: NodeJS.Platform;
  applicationDirectories?: readonly string[];
  launch?: (application: string, folder: string) => Promise<void>;
}

async function application(names: readonly string[], options: EditorHostOptions) {
  const roots = options.applicationDirectories ?? ["/Applications", join(homedir(), "Applications")];
  for (const root of roots) {
    for (const name of names) {
      const candidate = join(root, `${name}.app`);
      const info = await stat(candidate).catch(() => undefined);
      if (info?.isDirectory()) return candidate;
    }
  }
}

export async function installedEditors(options: EditorHostOptions = {}): Promise<EditorChoice[]> {
  const mac = (options.platform ?? process.platform) === "darwin";
  const editors = mac ? await Promise.all(macEditors.map(async ([id, label, ...names]) =>
    await application(names, options) ? { id, label } : undefined)) : [];
  return [...editors.filter(editor => editor !== undefined), { id: fileManagerID, label: mac ? "Finder" : "File manager" }];
}

export async function openEditorFolder(folder: string, editorID: string | undefined, options: EditorHostOptions = {}): Promise<boolean> {
  if (!editorID || editorID === fileManagerID) return false;
  const editor = macEditors.find(([id]) => id === editorID);
  if (!editor || (options.platform ?? process.platform) !== "darwin") throw new Error("Unknown editor.");
  if (!isAbsolute(folder) || folder.includes("\0")) throw new Error("The workspace folder is invalid.");
  const [, label, ...names] = editor;
  const app = await application(names, options);
  if (!app) throw new Error(`${label} is no longer installed.`);
  if (options.launch) await options.launch(app, folder);
  else await run("/usr/bin/open", ["-a", app, folder], { timeout: 10_000 });
  return true;
}
