import { execFile } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import type { RemoteProblem } from "./contract";

const execute = promisify(execFile);
const httpsPorts = [443, 8443, 10000];
const locations = ["/usr/local/bin/tailscale", "/opt/homebrew/bin/tailscale", "/Applications/Tailscale.app/Contents/MacOS/Tailscale"];
const target = (port: number) => `http://127.0.0.1:${port}`;

export interface Served {
  httpsPort: number;
  localPort: number;
}

type RecordValue = Record<string, unknown>;

function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : undefined;
}

export function tailscaleStatus(output: string) {
  const data = object(JSON.parse(output));
  if (!data) throw new Error("Tailscale’s status could not be read.");
  const rawName = object(data.Self)?.DNSName;
  const candidate = typeof rawName === "string" ? rawName.replace(/^\.+|\.+$/g, "").toLowerCase() : "";
  const dnsName = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(candidate)
    ? candidate : undefined;
  return {
    running: data.BackendState === "Running",
    dnsName,
    hasCertificate: dnsName !== undefined && Array.isArray(data.CertDomains)
      && data.CertDomains.some((entry) => typeof entry === "string" && entry.toLowerCase() === dnsName),
  };
}

function readPort(key: string): number | undefined {
  const value = key.slice(key.lastIndexOf(":") + 1);
  if (!/^\d+$/.test(value)) return undefined;
  const port = Number(value);
  return port > 0 && port <= 65535 ? port : undefined;
}

export function tailscaleServeConfig(output: string) {
  const parsed: unknown = JSON.parse(output);
  const data = parsed === null ? {} : object(parsed);
  if (!data) throw new Error("Tailscale’s Serve configuration could not be read.");
  const usedPorts = new Set<number>();
  const publicPorts = new Set<number>();
  const mounts = new Map<number, (string | undefined)[]>();
  function read(config: RecordValue, background: boolean) {
    for (const key of Object.keys(object(config.TCP) ?? {})) {
      const port = readPort(key);
      if (port !== undefined) usedPorts.add(port);
    }
    for (const [address, allowed] of Object.entries(object(config.AllowFunnel) ?? {})) {
      const port = readPort(address);
      if (allowed === true && port !== undefined) {
        publicPorts.add(port);
        usedPorts.add(port);
      }
    }
    for (const [address, web] of Object.entries(object(config.Web) ?? {})) {
      const port = readPort(address);
      if (port === undefined) continue;
      usedPorts.add(port);
      const handlers = object(object(web)?.Handlers) ?? {};
      const proxy = background && Object.keys(handlers).length === 1 ? object(handlers["/"])?.Proxy : undefined;
      const targets = mounts.get(port) ?? [];
      targets.push(typeof proxy === "string" ? proxy : undefined);
      mounts.set(port, targets);
    }
  }

  read(data, true);
  for (const value of Object.values(object(data.Foreground) ?? {})) {
    const foreground = object(value);
    if (foreground) read(foreground, false);
  }
  const proxies = new Map<number, string>();
  for (const [port, mounted] of mounts) {
    if (mounted.length === 1 && mounted[0] && !publicPorts.has(port)) proxies.set(port, mounted[0]);
  }
  return { usedPorts, proxies };
}

function detail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type TailnetAddress =
  | { address: string; hosts: string[]; served: Served }
  | { problem: RemoteProblem };

export class RemoteTailscale {
  constructor(private readonly run: (args: string[]) => Promise<string>) {}

  static find(env: NodeJS.ProcessEnv): RemoteTailscale | undefined {
    const onPath = (env.PATH ?? "").split(delimiter).filter(isAbsolute).map((directory) => join(directory, "tailscale"));
    const executable = [...onPath, ...locations].find((file) => {
      try {
        accessSync(file, constants.X_OK);
        return statSync(file).isFile();
      } catch {
        return false;
      }
    });
    if (!executable) return undefined;
    return new RemoteTailscale(async (args) => {
      try {
        const { stdout } = await execute(executable, args, {
          env, timeout: 20_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true,
        });
        return stdout;
      } catch (error) {
        const stderr = object(error)?.stderr;
        throw new Error((typeof stderr === "string" ? stderr.trim().split(/\r?\n/)[0] : undefined)
          || `tailscale ${args[0]} failed.`);
      }
    });
  }

  private async config() {
    return tailscaleServeConfig(await this.run(["serve", "status", "--json"]));
  }

  async serve(localPort: number, stale?: Served): Promise<TailnetAddress> {
    try {
      const status = tailscaleStatus(await this.run(["status", "--json"]));
      if (!status.running || !status.dnsName) return { problem: { kind: "tailscaleStopped" } };
      if (!status.hasCertificate) return { problem: { kind: "httpsDisabled" } };
      let config = await this.config();
      if (stale && stale.localPort !== localPort && config.proxies.get(stale.httpsPort) === target(stale.localPort)) {
        await this.turnOff(stale.httpsPort);
        config = await this.config();
      }
      const localTarget = target(localPort);
      const httpsPort = httpsPorts.find((port) => config.proxies.get(port) === localTarget)
        ?? httpsPorts.find((port) => !config.usedPorts.has(port));
      if (httpsPort === undefined) return { problem: { kind: "portsTaken" } };
      if (config.proxies.get(httpsPort) !== localTarget) {
        await this.run(["serve", "--bg", "--yes", `--https=${httpsPort}`, localTarget]);
      }
      const host = `${status.dnsName}:${httpsPort}`;
      const hosts = httpsPort === 443 ? [status.dnsName, host] : [host];
      return { address: `https://${hosts[0]}`, hosts, served: { httpsPort, localPort } };
    } catch (error) {
      return { problem: { kind: "tailscaleFailed", detail: detail(error) } };
    }
  }

  async remove(entry: Served): Promise<void> {
    const config = await this.config();
    if (config.proxies.get(entry.httpsPort) === target(entry.localPort)) await this.turnOff(entry.httpsPort);
  }

  private async turnOff(port: number) {
    await this.run(["serve", "--yes", `--https=${port}`, "off"]);
  }
}
