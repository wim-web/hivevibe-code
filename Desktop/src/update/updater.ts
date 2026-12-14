import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { asset, repository, versionPattern, type Build } from "./release";
import { launchInstaller, stageArchive, verifyBundle, type Staged } from "./installer";

export interface UpdateState {
  status: "idle" | "checking" | "current" | "available" | "downloading" | "ready" | "error";
  version?: string;
  changes?: string[];
  /** Changes past the eight listed. */
  omitted?: number;
  /** When the newest release came out, in milliseconds. */
  published?: number;
  percent?: number;
  error?: string;
}
export type UpdateAction = "check" | "download" | "install";

const payload = z.array(z.object({
  tag_name: z.string(), draft: z.boolean(), prerelease: z.boolean(),
  published_at: z.string().nullable(), body: z.string().nullish(),
  assets: z.array(z.object({name: z.string()})),
}));

export function offer(build: Build, data: unknown): UpdateState {
  const releases = payload.parse(data).flatMap(row => {
    if (row.draft || row.prerelease || !row.tag_name.startsWith("v") ||
        !row.assets.some(item => item.name === asset)) return [];
    const version = row.tag_name.slice(1);
    const prefix = versionPattern.exec(version)?.[1];
    const date = Date.parse(row.published_at ?? "");
    if (!prefix || !Number.isFinite(date)) return [];
    const lines = (row.body ?? "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const changes = lines.filter(line => line.startsWith("- ")).map(line => line.slice(2));
    return [{version, prefix, date, changes: changes.length ? changes : lines.slice(0, 1)}];
  }).sort((a, b) => b.date - a.date);
  const own = releases.findIndex(row => build.commit.startsWith(row.prefix));
  const newer = own >= 0 ? releases.slice(0, own) : releases.filter(row => row.date > build.time * 1000);
  if (!newer[0]) return {status: "current"};
  const changes = newer.flatMap(item => item.changes);
  return {status: "available", version: newer[0].version, published: newer[0].date,
    changes: changes.slice(0, 8).map(item => item.slice(0, 220)), omitted: Math.max(0, changes.length - 8)};
}

async function github(url: string, timeout: number) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeout), headers: {"User-Agent": "HiveVibe-Code"} });
  if (!response.ok) throw new Error("GitHub HTTP " + response.status);
  return response;
}

async function download(version: string, target: string, progress: (percent: number) => void) {
  const folder = await mkdtemp(join(tmpdir(), "hvc-download-"));
  try {
    const zip = join(folder, asset);
    const response = await github(`https://github.com/${repository}/releases/download/v${version}/${asset}`, 20 * 60_000);
    if (!response.body) throw new Error("Empty release download.");
    const total = Number(response.headers.get("content-length"));
    let bytes = 0;
    const body = response.body;
    await pipeline(async function* () {
      for await (const chunk of body) {
        bytes += chunk.length;
        if (bytes > 1024 ** 3) throw new Error("Release download exceeded 1 GiB.");
        if (total > 0) progress(Math.min(99, Math.floor(bytes * 100 / total)));
        yield chunk;
      }
    }, createWriteStream(zip, {flags: "wx", mode: 0o600}));
    return await stageArchive(zip, target, version);
  } finally { await rm(folder, {recursive: true, force: true}); }
}

const live = {
  releases: async () => (await github(`https://api.github.com/repos/${repository}/releases?per_page=30`, 30_000)).json(),
  download, verify: verifyBundle, launch: launchInstaller,
};

export class Updater {
  state: UpdateState = {status: "idle"};
  private staged?: Staged;
  private pending = false;
  private confirming = false;
  private closed = false;
  private timer?: NodeJS.Timeout;
  constructor(private build: Build, private target: string, private emit: (state: UpdateState) => void,
    private client = live) {}

  private publish(state: UpdateState) {
    this.state = state;
    if (!this.closed) this.emit(state);
  }

  start() {
    const poll = () => {
      if (this.closed) return;
      void this.run("check", true);
      this.timer = setTimeout(poll, 4 * 60 * 60_000);
    };
    this.timer = setTimeout(poll, 15_000);
  }

  async run(action: "check" | "download", quiet = false) {
    const before = this.state;
    if (this.closed || this.staged || ["checking", "downloading"].includes(before.status)) return;
    try {
      if (action === "check") {
        this.publish({...before, status: "checking"});
        this.publish(offer(this.build, await this.client.releases()));
      } else if (before.version) {
        this.publish({...before, status: "downloading", error: undefined, percent: 0});
        const staged = await this.client.download(before.version, this.target, percent => {
          if (percent !== this.state.percent) this.publish({...this.state, percent});
        });
        if (this.closed) { await rm(staged.work, {recursive: true, force: true}); return; }
        this.staged = staged;
        this.publish({...before, error: undefined, status: "ready"});
      }
    } catch (error) {
      this.publish(quiet ? before : {...before, status: "error", error: String(error)});
    }
  }

  async requestInstall(confirm: (version: string) => Promise<boolean>, quit: () => void) {
    if (!this.staged || this.pending || this.confirming || this.closed) return;
    this.confirming = true;
    try {
      if (!await confirm(this.staged.version) || this.closed) { this.pending = false; return; }
      await this.client.verify(this.staged.app, this.staged.version);
      if (!this.closed) { this.pending = true; quit(); }
    } catch (error) {
      this.pending = false;
      await rm(this.staged.work, {recursive: true, force: true});
      this.staged = undefined;
      this.publish({...this.state, status: "error", error: String(error)});
    } finally { this.confirming = false; }
  }

  cancelInstall() { this.pending = false; }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    if (!this.staged) return;
    if (!this.pending) { await rm(this.staged.work, {recursive: true, force: true}); return; }
    const child = this.client.launch(this.staged);
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("spawn", () => { child.unref(); resolve(); });
    });
  }
}
