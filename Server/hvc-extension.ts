import { readFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface SlashCommand {
  name: string;
  description?: string;
  source: "builtin" | "extension" | "prompt" | "skill";
  scope?: string;
}

export interface SkillRef { name: string; filePath: string }

/** T3 Code's PI_COMPACT_SLASH_COMMAND: Pi's RPC command list leaves out its TUI builtins, so the app adds /compact. */
export const compactCommand: SlashCommand = {
  name: "compact",
  description: "Summarize the conversation and reduce context usage",
  source: "builtin",
};

/** T3 Code's parsePiCompactCommand. */
export function parseCompactCommand(text: unknown) {
  if (typeof text !== "string") return null;
  const trimmed = text.trim();
  if (trimmed === "/compact") return {};
  if (!trimmed.startsWith("/compact")) return null;
  const rest = trimmed.slice("/compact".length);
  if (!/^\s/.test(rest)) return null;
  const customInstructions = rest.trim();
  return customInstructions ? { customInstructions } : {};
}

interface RpcCommand extends SlashCommand {
  sourceInfo?: { path?: string; scope?: string };
}

/** Pi reports extension, prompt and skill commands, but omits its TUI builtins. */
export function sessionCommands(raw: RpcCommand[]) {
  const commands: SlashCommand[] = [compactCommand];
  const skills: SkillRef[] = [];
  for (const { name, description, source, sourceInfo } of raw) {
    if (!name || name === "compact") continue;
    commands.push({ name, description, source, ...(sourceInfo?.scope && {scope: sourceInfo.scope}) });
    if (source === "skill" && sourceInfo?.path) {
      skills.push({ name: name.replace(/^skill:/, ""), filePath: sourceInfo.path });
    }
  }
  return { commands, skills };
}

function stripFrontmatter(text: string) {
  if (!text.startsWith("---")) return text;
  const end = text.indexOf("\n---", 3);
  if (end === -1) return text;
  const after = text.indexOf("\n", end + 4);
  return after === -1 ? "" : text.slice(after + 1);
}

/** T3 Code's skill chips: `$name` anywhere in the message, with the skill's instructions appended. */
export async function expandSkillChips<T>(
  text: T,
  skills: readonly SkillRef[]
): Promise<{ text: T | string; failed: SkillRef[] }> {
  if (typeof text !== "string" || !text.includes("$")) return { text, failed: [] };
  const native = /^\/skill:([^ ]+)(?: |$)/.exec(text)?.[1];
  const seen = new Set(native === undefined ? [] : [native]);
  const blocks: string[] = [];
  const failed: SkillRef[] = [];
  for (const match of text.matchAll(/(^|\s)\$([^\s]+)(?=\s|$)/g)) {
    const name = match[2];
    if (seen.has(name)) continue;
    const skill = skills.find((candidate) => candidate.name === name);
    if (!skill) continue;
    seen.add(name);
    try {
      const body = stripFrontmatter(await readFile(skill.filePath, "utf8")).trim();
      blocks.push(`<skill name="${name}" location="${skill.filePath}">\nReferences are relative to ${dirname(skill.filePath)}.\n\n${body}\n</skill>`);
    } catch {
      failed.push(skill);
    }
  }
  return { text: blocks.length ? text + "\n\n" + blocks.join("\n\n") : text, failed };
}
