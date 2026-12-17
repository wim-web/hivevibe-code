export { status, readLimits } from "../codex-agent.ts";

export async function readCloudEnvironments() {
  return { environments: [
    { id: "asenvcfg_frontend", name: "frontend-dev", shared: false },
    { id: "ws~asenvcfg_backend", name: "backend-dev", shared: true },
  ] };
}
