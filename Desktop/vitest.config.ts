import { defineConfig } from "vitest/config";

export default defineConfig({
  // The paired device's page (Remote) installs React too. Its prompt is tested here with this package's copy.
  resolve: { dedupe: ["react", "react-dom"] },
  test: { maxWorkers: 4 },
});
