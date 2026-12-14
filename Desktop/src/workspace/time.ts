// Workspace timestamps count seconds from 2001-01-01 UTC, including fractions.
export const workspaceEpochMs = Date.UTC(2001, 0, 1);
export const fromUnixMillis = (milliseconds: number) => (milliseconds - workspaceEpochMs) / 1000;
export const workspaceTime = (value: Date) => fromUnixMillis(value.getTime());
export const workspaceDate = (seconds: number) => new Date(workspaceEpochMs + seconds * 1000);
