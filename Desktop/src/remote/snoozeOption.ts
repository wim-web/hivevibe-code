import { z } from "zod";

export const maximumSnoozeMinutes = 30 * 24 * 60;
export const snoozeWeekdays = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;
export const snoozeDay = z.enum(["today", "tomorrow", ...snoozeWeekdays]);
export const snoozeOptionSchema = z.union([
  z.strictObject({ after: z.strictObject({ minutes: z.number().int().min(1).max(maximumSnoozeMinutes) }) }),
  z.strictObject({ at: z.strictObject({ day: snoozeDay, time: z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/) }) }),
]);

export type SavedSnoozeOption = z.infer<typeof snoozeOptionSchema>;
export const defaultSnoozeOptions = [
  { after: { minutes: 60 } }, { after: { minutes: 180 } }, { at: { day: "today", time: "18:00" } },
  { at: { day: "tomorrow", time: "09:00" } }, { at: { day: "monday", time: "09:00" } },
] satisfies SavedSnoozeOption[];
