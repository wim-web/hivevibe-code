import { nativePackages } from "./runtime-packages.mjs";
import { cp } from "node:fs/promises";
import { build as bundle } from "esbuild";
import { build as buildUI } from "vite";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));

await bundle({
  entryPoints: {
    main: "src/main/index.ts",
    "rtc-preload": "src/remote/rtcPreload.ts",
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

await buildUI({
  plugins: [tailwindcss()],
  configFile: false,
  base: "./",
  build: { outDir: "dist/ui", target: "chrome140", emptyOutDir: true },
  worker: { format: "es" },
});

for (const folder of ["cmaps", "standard_fonts", "wasm"]) {
  await cp("node_modules/pdfjs-dist/" + folder, "dist/ui/pdfjs/" + folder, { recursive: true });
}
