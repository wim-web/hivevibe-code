import { spawn } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";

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

/**
 * What the user's login shell prints for its environment, or what it printed before `timeout`. The read cannot
 * outlast `timeout`: a prompt in the shell's config gets no input to wait for, a program the config left running does
 * not hold the read open by keeping the shell's output, and a shell that never ends is killed with what it started.
 */
function readLoginShell(shell: string, inherited: NodeJS.ProcessEnv, timeout: number) {
  return new Promise<string>(done => {
    const child = spawn(shell, ["-l", "-i", "-c", "printf '%s' " + marker + "; /usr/bin/env -0; printf '%s' " + marker], {
      cwd: inherited.HOME, env: inherited, stdio: ["ignore", "pipe", "ignore"], detached: true,
    });
    let output = "";
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout.destroy();
      done(output);
    };
    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
      settle();
    }, timeout);
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
      if (output.length > 1024 * 1024) settle();
    });
    child.on("error", settle);
    child.on("close", settle);
    child.on("exit", () => setTimeout(settle, 200));
  });
}

export async function loginEnvironment(inherited: NodeJS.ProcessEnv, timeout = 10_000) {
  const shell = inherited.SHELL;
  if (!shell || !isAbsolute(shell)) return mergeLoginEnvironment(inherited);
  return mergeLoginEnvironment(inherited, await readLoginShell(shell, inherited, timeout));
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
