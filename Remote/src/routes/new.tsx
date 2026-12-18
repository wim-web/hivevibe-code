import { createFileRoute } from "@tanstack/react-router";
import { threadIDPattern } from "../shared/protocol";
import { NewThread } from "../ui/NewThread";

export const Route = createFileRoute("/new")({
  validateSearch: ({ project, draft }: Record<string, unknown>): { project?: string | null; draft?: string } => ({
    ...(project === null || (typeof project === "string" && project.length > 0) ? { project } : {}),
    ...(typeof draft === "string" && threadIDPattern.test(draft) ? { draft } : {}),
  }),
  component: () => <NewThread {...Route.useSearch()} />,
});
