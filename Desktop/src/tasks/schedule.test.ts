import { workspaceDate, workspaceTime } from "../workspace/time";
import { expect, test } from "vitest";
import type { AutomationTrigger } from "./contract";
import { firstRun, nextRun, toDateTimeLocalValue } from "./schedule";

const time = (date: string) => workspaceTime(new Date(date));
const iso = (value: number | undefined) => value == null ? undefined : workspaceDate(value).toISOString();
test("fixed-time schedules honor weekday and time zone across months", () => {
  const trigger: AutomationTrigger = { fixedTime: { hour: 9, minute: 0, weekdays: [1, 2, 3, 4, 5], timeZone: "Asia/Tokyo" } };
  expect(iso(firstRun(trigger, time("2026-10-30T00:00:00Z")))).toBe("2026-11-02T00:00:00.000Z");
});

test("spring gaps use the first available minute and autumn repeats run once", () => {
  const spring: AutomationTrigger = { fixedTime: { hour: 2, minute: 15, weekdays: [], timeZone: "America/New_York" } };
  expect(iso(firstRun(spring, time("2026-03-08T05:00:00Z")))).toBe("2026-03-08T07:00:00.000Z");
  const autumn: AutomationTrigger = { fixedTime: { hour: 1, minute: 30, weekdays: [], timeZone: "America/New_York" } };
  expect(iso(firstRun(autumn, time("2026-11-01T05:00:00Z")))).toBe("2026-11-01T05:30:00.000Z");
  expect(iso(firstRun(autumn, time("2026-11-01T05:45:00Z")))).toBe("2026-11-02T06:30:00.000Z");
});

test("intervals collapse missed occurrences while preserving the original cadence", () => {
  expect(nextRun({ interval: { seconds: 120 } }, 510, 100)).toBe(580);
  expect(nextRun({ once: { _0: 100 } }, 102, 100)).toBeUndefined();
  expect(toDateTimeLocalValue(new Date(2026, 11, 1, 9, 2))).toBe("2026-12-01T09:02");
});
