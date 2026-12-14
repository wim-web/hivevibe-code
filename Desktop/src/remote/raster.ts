import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

export async function rasterSVG(bytes: Uint8Array, maximumEdge: number): Promise<Uint8Array | undefined> {
  // Workspace media inspection rejects external references. Reject CSS escapes too before the XML reaches the renderer.
  const svg = Buffer.from(bytes);
  if (svg.includes(0x5c)) return;
  const { Resvg, renderAsync } = await import("@resvg/resvg-js");
  const inspection = new Resvg(svg, { font: { loadSystemFonts: false } });
  if (inspection.imagesToResolve().length) return;
  const { width, height } = inspection;
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) return;
  const fitTo = Math.max(width, height) > maximumEdge
    ? { mode: width > height ? "width" as const : "height" as const, value: maximumEdge }
    : undefined;
  const hasText = /<(?:[\w.-]+:)?text(?:\s|>)/i.test(svg.toString("utf8"));
  const png = await renderAsync(svg, { fitTo, font: { loadSystemFonts: hasText } });
  if (png.width > maximumEdge || png.height > maximumEdge) return;
  return png.asPng();
}

export async function rasterDarwin(bytes: Uint8Array, maximumEdge: number): Promise<Uint8Array | undefined> {
  if (process.platform !== "darwin") return;
  const directory = await mkdtemp(join(tmpdir(), "hvc-remote-image-"));
  try {
    const source = join(directory, "image");
    const output = join(directory, "image.png");
    await writeFile(source, bytes, { mode: 0o600, flag: "wx" });
    await execute("/usr/bin/sips", ["-s", "format", "png", "-Z", String(maximumEdge), source, "--out", output],
      { timeout: 5000, maxBuffer: 16 * 1024 });
    if ((await stat(output)).size > 68 * 1024 * 1024) return;
    return await readFile(output);
  } catch {
    return undefined;
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
