import type { Args, LoadExtensionsResult } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";

export interface PiLaunchResources {
  additionalExtensionPaths?: string[];
  additionalSkillPaths?: string[];
  additionalPromptTemplatePaths?: string[];
  additionalThemePaths?: string[];
  noExtensions?: boolean;
  disabledBuiltinExtensions?: string[];
  noSkills?: boolean;
  noPromptTemplates?: boolean;
  noThemes?: boolean;
  noContextFiles?: boolean;
  systemPrompt?: string;
  appendSystemPrompt?: string[];
}

export interface PiLaunchTools {
  noTools?: "all" | "builtin";
  tools?: string[];
  excludeTools?: string[];
}

export interface PiLaunchOptions {
  projectTrustOverride: boolean | undefined;
  resources: PiLaunchResources;
  tools: PiLaunchTools;
  extensionFlags: Map<string, boolean | string>;
}

const packageSources = ["npm:", "git:", "github:", "http:", "https:", "ssh:", "builtin:"];

/** The pi command's resolveCliPaths: a package source stays as it is, and a path is read from the thread's folder. */
function cliPath(value: string, cwd: string) {
  if (packageSources.some((prefix) => value.trim().startsWith(prefix))) return value;
  const path = value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

function defined<T extends object>(object: T): Partial<T> {
  return Object.fromEntries(Object.entries(object).filter(([, value]) => value !== undefined)) as Partial<T>;
}

/**
 * Settings → Providers → Launch arguments, read by Pi's own parser and turned into the options the pi command gives
 * its session. The app has already refused the ones HiveVibe Code decides: the model, its effort and the session.
 */
export function piLaunchOptions(args: unknown, cwd: string, parseArgs: (args: string[]) => Args): PiLaunchOptions {
  if (!Array.isArray(args) || args.length === 0) {
    return { projectTrustOverride: undefined, resources: {}, tools: {}, extensionFlags: new Map() };
  }
  const parsed = parseArgs(args as string[]);
  const error = parsed.diagnostics.find(({ type }) => type === "error");
  if (error) throw new Error(`Pi launch arguments: ${error.message}`);
  if (parsed.messages.length > 0 || parsed.fileArgs.length > 0) {
    throw new Error("Pi launch arguments cannot include positional prompts.");
  }
  const paths = (values?: string[]) => values?.map((value) => cliPath(value, cwd));
  return {
    projectTrustOverride: parsed.projectTrustOverride,
    resources: defined({
      additionalExtensionPaths: paths(parsed.extensions),
      additionalSkillPaths: paths(parsed.skills),
      additionalPromptTemplatePaths: paths(parsed.promptTemplates),
      additionalThemePaths: paths(parsed.themes),
      noExtensions: parsed.noExtensions,
      disabledBuiltinExtensions: parsed.noMcp ? ["mcp"] : undefined,
      noSkills: parsed.noSkills,
      noPromptTemplates: parsed.noPromptTemplates,
      noThemes: parsed.noThemes,
      noContextFiles: parsed.noContextFiles,
      systemPrompt: parsed.systemPrompt,
      appendSystemPrompt: parsed.appendSystemPrompt,
    }),
    tools: defined({
      noTools: parsed.noTools ? "all" : parsed.noBuiltinTools ? "builtin" : undefined,
      tools: parsed.tools,
      excludeTools: parsed.excludeTools,
    }),
    extensionFlags: parsed.unknownFlags,
  };
}

function toolNamePattern(pattern: string) {
  return new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);
}

export function piToolSearchAllowed({ tools, excludeTools, noTools }: PiLaunchTools) {
  const matches = (pattern: string) => toolNamePattern(pattern).test("tool_search");
  if (excludeTools?.some(matches)) return false;
  if (tools && !tools.some((name: string) => /^[+-]/.test(name))) return tools.some(matches);
  const modifier = tools?.findLast((name: string) => name === "+tool_search" || name === "-tool_search");
  return modifier ? modifier === "+tool_search" : noTools !== "all";
}

/** The pi command's applyExtensionFlagValues: each flag goes to the extension that registered it. */
export function applyExtensionFlags(extensionsResult: LoadExtensionsResult, flags?: Map<string, boolean | string>) {
  if (!flags?.size) return;
  const registered = new Map<string, "boolean" | "string">();
  for (const extension of extensionsResult.extensions) {
    for (const [name, flag] of extension.flags) registered.set(name, flag.type);
  }
  const unknown: string[] = [];
  for (const [name, value] of flags) {
    const type = registered.get(name);
    if (!type) unknown.push(`--${name}`);
    else if (type === "boolean") extensionsResult.runtime.flagValues.set(name, true);
    else if (typeof value === "string") extensionsResult.runtime.flagValues.set(name, value);
    else throw new Error(`Pi launch arguments: Extension flag "--${name}" requires a value`);
  }
  if (unknown.length > 0) {
    throw new Error(`Pi launch arguments: Unknown option${unknown.length === 1 ? "" : "s"}: ${unknown.join(", ")}`);
  }
}
