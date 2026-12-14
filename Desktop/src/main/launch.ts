import { execFile } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const marker = "__HVC_ENV__";
const directories = ["/opt/homebrew/bin", "/usr/local/bin", "/opt/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

export function mergeLoginEnvironment(inherited: NodeJS.ProcessEnv, output = ""): NodeJS.ProcessEnv {
  const env = { ...inherited };
  const start = output.indexOf(marker);
  const end = output.lastIndexOf(marker);
  if (start >= 0 && end > start) {
    for (const pair of output.slice(start + marker.length, end).split("\0")) {
      const index = pair.indexOf("=");
      if (index > 0) env[pair.slice(0, index)] = pair.slice(index + 1);
    }
  }
  const paths = [env.PATH, inherited.PATH].flatMap(p => p?.split(":") ?? []).filter(isAbsolute);
  env.PATH = [...new Set([...paths, ...directories])].join(":");
  for (const key of Object.keys(env)) {
    if (/^(HVC_|TNCODE_|T3CODE_THREAD_ID$|ELECTRON_|NODE_OPTIONS$|NODE_PATH$)/.test(key)) delete env[key];
  }
  return env;
}

export async function loginEnvironment(inherited: NodeJS.ProcessEnv) {
  const shell = inherited.SHELL;
  if (!shell || !isAbsolute(shell)) return mergeLoginEnvironment(inherited);
  try {
    const { stdout } = await run(shell, ["-l", "-i", "-c",
      "printf '%s' " + marker + "; /usr/bin/env -0; printf '%s' " + marker], {
      timeout: 10_000, maxBuffer: 1024 * 1024, cwd: inherited.HOME, env: inherited, encoding: "utf8",
    });
    return mergeLoginEnvironment(inherited, stdout);
  } catch {
    return mergeLoginEnvironment(inherited);
  }
}

export function launchOptions(args: string[], home: string, release = false) {
  function option(key: string) {
    const at = args.indexOf(key);
    if (at < 0) return;
    const value = args[at + 1];
    if (!value || value.startsWith("-") || value.includes("\0")) throw new Error("Missing value for " + key);
    return value;
  }
  const custom = option("--workspace");
  const project = option("--project");
  return {
    root: custom ? resolve(custom) : join(home, release ? ".hvc" : ".hvc-preview"),
    project: project ? resolve(project) : undefined,
    custom: !!custom,
    pair: option("--pair-environment-from-stdin"),
    url: args.find(value => /^hvc(?:-preview)?:\/\//i.test(value)),
  };
}
