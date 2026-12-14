import { nativePackages, writeNotices } from "./notices.mjs";
import { cp } from "node:fs/promises";
import { build as bundle } from "esbuild";
import { build as buildUI } from "vite";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));

const { metafile } = await bundle({
  metafile: true,
  entryPoints: {
    main: "src/main/index.ts",
    preload: "src/preload.ts",
    "file-analysis-worker": "src/files/analysis-worker.ts",
    "history-worker": "src/sessions/history-worker.ts",
  },
  outdir: "dist",
  outExtension: { ".js": ".cjs" },
  format: "cjs",
  target: "node22",
  platform: "node",
  bundle: true,
  external: ["electron", ...nativePackages],
});

const desktopPackages = new Set(Object.keys(metafile.inputs));
await buildUI({
  plugins: [tailwindcss(), { name: "hvc-notices", moduleParsed(module) { desktopPackages.add(module.id); } }],
  configFile: false,
  base: "./",
  build: { outDir: "dist/ui", target: "chrome140", emptyOutDir: true },
  worker: { format: "es" },
});

for (const folder of ["cmaps", "standard_fonts", "wasm"]) {
  await cp("node_modules/pdfjs-dist/" + folder, "dist/ui/pdfjs/" + folder, { recursive: true });
}
writeNotices({ desktopPackages });
