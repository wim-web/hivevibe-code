import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import viteReact from "@vitejs/plugin-react";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { defineConfig, type Plugin } from "vite";

const root = import.meta.dirname;

// The composer's prompt and menu are the Mac app's own parts (src/ui/Prompt.tsx). They are Desktop's sources: they
// load Desktop's packages, and the Tailwind installed there compiles the classes they are styled with.
const desktop = createRequire(join(root, "../Desktop/package.json"));
const { default: tailwindcss }: { default: () => Plugin[] } = await import(pathToFileURL(desktop.resolve("@tailwindcss/vite")).href);

// TanStack includes absolute source paths in the server's route manifest.
// Only ship the paths relative to this package, never the checkout directory.
const portableRoutes: Plugin = {
  name: "hvc-relative-route-paths",
  apply: "build",
  transform(code, id) {
    if (!id.endsWith("tanstack-start-manifest:v")) return;
    return code.replaceAll(root + "/src/routes/", "src/routes/");
  },
};

const phoneEntry: Plugin = {
  name: "hvc-phone-entry",
  apply: "build",
  generateBundle(_options, files) {
    if (this.environment.name !== "client") return;
    const entry = Object.values(files).find(file => file.type === "chunk" && file.isEntry);
    const css = Object.keys(files).find(path => /^assets\/styles-[\w-]+\.css$/.test(path));
    if (!entry || !css) this.error("Missing WebRTC phone assets");
    this.emitFile({ type: "asset", fileName: "index.html", source:
      '<!doctype html><html data-hvc-rtc><head><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<meta name="referrer" content="no-referrer"><title>HiveVibe Code</title>' +
      '<link rel="stylesheet" href="/' + css + '" data-precedence="default">' +
      '<link rel="manifest" href="/manifest.webmanifest">' +
      '<link rel="apple-touch-icon" href="/icon-180.png"></head>' +
      '<body>HiveVibe Code · WebRTC …<script type="module" src="/' + entry.fileName + '"></script></body></html>',
    });
  },
};

export default defineConfig({
  plugins: [tanstackStart(), viteReact(), tailwindcss(), portableRoutes, phoneEntry],
  // The app ships the built server without node_modules.
  ssr: { noExternal: true },
});
