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

export default defineConfig({
  plugins: [tanstackStart(), viteReact(), tailwindcss(), portableRoutes],
  // The app ships the built server without node_modules.
  ssr: { noExternal: true },
});
