import { z } from "zod";
import { versionPattern } from "../update/release";

// The phone can only name the release the Mac offered. No asset URLs or install paths cross the wire.
const version = z.string().regex(versionPattern);
export const updateRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("check") }),
  z.strictObject({ action: z.literal("download"), version }),
  z.strictObject({ action: z.literal("install"), version, confirmRestart: z.literal(true) }),
]);

export type UpdateRequest = z.infer<typeof updateRequest>;
