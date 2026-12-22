interface PiLaunchTools {
  noTools?: "all" | "builtin";
  tools?: string[];
  excludeTools?: string[];
}

function toolNamePattern(pattern: string) {
  return new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);
}

function piToolSearchAllowed({ tools, excludeTools, noTools }: PiLaunchTools) {
  const matches = (pattern: string) => toolNamePattern(pattern).test("tool_search");
  if (excludeTools?.some(matches)) return false;
  if (tools && !tools.some((name: string) => /^[+-]/.test(name))) return tools.some(matches);
  const modifier = tools?.findLast((name: string) => name === "+tool_search" || name === "-tool_search");
  return modifier ? modifier === "+tool_search" : noTools !== "all";
}

const reserved = /^(?:--(?:agent-dir|mode|session(?:-id|-dir)?|no-session|continue|resume|fork|print|export|help|version|list-models|model|models|provider|api-key|thinking|name)|-[crphvn])(?:=|$)/;

export function launchFlags(raw: unknown) {
  const args = raw ?? [];
  if (!Array.isArray(args) || args.some(value => typeof value !== "string" || value === "--" ||
      value.startsWith("@") || value.includes("\0") || reserved.test(value))) {
    throw new Error("Invalid or reserved Pi launch argument.");
  }
  const tools: PiLaunchTools = {};
  for (let i = 0; i < args.length; ++i) {
    const flag = args[i];
    if (flag === "--tools" || flag === "-t") tools.tools = args[++i]?.split(",");
    if (flag === "--exclude-tools" || flag === "-xt") tools.excludeTools = args[++i]?.split(",");
    if (flag === "--no-tools" || flag === "-nt") tools.noTools = "all";
  }
  return { args: args as string[], canDefer: piToolSearchAllowed(tools) };
}
