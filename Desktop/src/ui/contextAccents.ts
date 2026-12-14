// T3 Code v0.1.16 themePalette.ts (MIT), resolved for HiveVibe Code's six built-in pairs.
import type { ThemeID } from "../settings/contract";

export const contextAccents = {
  light: {
    "t3-code": {"mention": "#006d80", "file": "#006a99", "thread": "#006f6b", "skill": "#92439f", "pull-request": "#5358c0", "image": "#006a99"},
    "t3-chat": {"mention": "#00697c", "file": "#006693", "thread": "#006b67", "skill": "#8e3f9b", "pull-request": "#5054bc", "image": "#006693"},
    "grove": {"mention": "#006375", "file": "#00608b", "thread": "#006561", "skill": "#883994", "pull-request": "#4b4eb6", "image": "#00608b"},
    "ember": {"mention": "#006476", "file": "#00618c", "thread": "#006662", "skill": "#893995", "pull-request": "#4b4eb6", "image": "#00618c"},
    "iris": {"mention": "#006375", "file": "#00608b", "thread": "#006561", "skill": "#883995", "pull-request": "#4b4eb6", "image": "#00608b"},
    "ocean": {"mention": "#006475", "file": "#00608b", "thread": "#006662", "skill": "#883995", "pull-request": "#4b4eb6", "image": "#00608b"},
  },
  dark: {
    "t3-code": {"mention": "#0d9ab4", "file": "#0f96d3", "thread": "#009e97", "skill": "#bf6ecc", "pull-request": "#7983ef", "image": "#0f96d3"},
    "t3-chat": {"mention": "#24a5be", "file": "#24a0dd", "thread": "#00a9a2", "skill": "#ca78d7", "pull-request": "#828dfb", "image": "#24a0dd"},
    "grove": {"mention": "#a0ecff", "file": "#bfe6ff", "thread": "#6cf6ee", "skill": "#fad5ff", "pull-request": "#d9dfff", "image": "#bfe6ff"},
    "ember": {"mention": "#6de0fa", "file": "#9cd9ff", "thread": "#5ae5de", "skill": "#f6beff", "pull-request": "#c6cfff", "image": "#9cd9ff"},
    "iris": {"mention": "#56cbe5", "file": "#64c6ff", "thread": "#3ed0c8", "skill": "#f29dff", "pull-request": "#acb8ff", "image": "#64c6ff"},
    "ocean": {"mention": "#6fe2fc", "file": "#9fdaff", "thread": "#5be7df", "skill": "#f7c0ff", "pull-request": "#c8d1ff", "image": "#9fdaff"},
  },
} as const satisfies Record<"light" | "dark", Record<ThemeID, Record<string, string>>>;
