import { z } from "zod";

const rawPath = z.string().trim().min(1).max(4096).refine((value) => !value.includes("\0"));
const identifier = z.string().min(1).max(4096).refine((value) => !value.includes("\0"));

export const projectRequest = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("catalog") }),
  z.strictObject({ op: z.literal("browse") }),
  z.strictObject({ op: z.literal("addFolder"), path: rawPath }),
  z.strictObject({ op: z.literal("openRepository"), repositoryID: identifier }),
  z.strictObject({ op: z.literal("clone"), remote: rawPath }),
  z.strictObject({ op: z.literal("cancelClone") }),
  z.strictObject({ op: z.literal("scanPi") }),
  z.strictObject({ op: z.literal("registerPi"), candidateIDs: z.array(identifier).min(1).max(4096) }),
  z.strictObject({ op: z.literal("openPiProject"), candidateID: identifier }),
  z.strictObject({ op: z.literal("openPiSession"), candidateID: identifier, sessionID: identifier }),
]);

export type ProjectRequest = z.infer<typeof projectRequest>;

export interface GhqRepository {
  id: string;
  path: string;
  relativePath: string;
  name: string;
  location: string;
  registered: boolean;
}

export interface GhqCatalog {
  root: string;
  repositories: GhqRepository[];
}

export interface PiSession {
  id: string;
  title: string;
  firstMessage?: string;
  modified: number;
}

export interface PiProject {
  id: string;
  title: string;
  path: string;
  sessions: PiSession[];
  registered: boolean;
}

export type ProjectResponse =
  | { type: "catalog"; catalog?: GhqCatalog }
  | { type: "pi"; projects: PiProject[]; skipped: number; limited: boolean }
  | { type: "done"; threadID?: string }
  | { type: "cancelled" };

export type ProjectInvoke = (request: ProjectRequest) => Promise<ProjectResponse>;
