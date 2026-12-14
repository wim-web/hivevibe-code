import type { DeviceSettings } from "./contract";
import { palettes } from "./palettes";
import { applyThemeColors } from "../ui/colors";

export function deviceLanguage(settings: DeviceSettings, systemLanguage?: string) {
  return settings.language === "system" ? systemLanguage ?? "en" : settings.language;
}

const defaultSans = '-apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif';
const defaultMono = 'ui-monospace, "SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace';
const font = (family: string, fallback: string) => family ? JSON.stringify(family) + ", " + fallback : fallback;
const chatWidths = { comfortable: "736px", wide: "1152px", full: "100%" };

export function isDeviceDark(
  settings: DeviceSettings, systemDark = globalThis.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false,
) {
  return settings.colorScheme === "system" ? systemDark : settings.colorScheme === "dark";
}

export function applyDeviceSettings(
  element: HTMLElement, settings: DeviceSettings, systemDark?: boolean,
) {
  const dark = isDeviceDark(settings, systemDark);
  const theme = dark ? settings.darkTheme : settings.lightTheme;
  const color = palettes[theme][dark ? "dark" : "light"];
  applyThemeColors(element, theme, dark ? "dark" : "light");
  const typography = settings.typography;
  const sans = font(typography.sans, defaultSans);
  const mono = font(typography.code, defaultMono);
  const chatWidth = chatWidths[settings.chatWidth];
  const tokens = {
    "--canvas": color.canvas, "--surface": color.surface, "--overlay": color.overlay,
    "--hover": color.hover, "--active": color.active, "--fg": color.foreground, "--muted": color.muted,
    "--accent": color.accent, "--on-accent": color.onAccent, "--danger": color.danger,
    "--green": dark ? "#00d492" : "#007a55", "--link": color.link,
    "--chat-user-bubble": color.bubble, "--code-background": color.code, "--focus": color.focus,
    "--sans": sans, "--font-sans": sans, "--font-mono": mono, "--mono": mono,
    "--font-size": `${typography.interfaceSize}px`, "--code-size": `${typography.codeSize}px`,
    "--prompt-font": typography.separate ? font(typography.composer, sans) : sans,
    "--prompt-size": `${typography.separate ? typography.promptSize : typography.interfaceSize * (14 / 16)}px`,
    "--terminal-font": typography.separate ? font(typography.terminal, defaultMono) : mono,
    "--terminal-size": `${typography.separate ? typography.terminalSize : typography.codeSize}px`,
    "--terminal-background": color.terminalBackground, "--terminal-foreground": color.terminalForeground,
    "--terminal-cursor": color.terminalCursor, "--terminal-selection": color.terminalSelection,
    "--chat-width": chatWidth, "--chat-content-max-width": chatWidth,
    "-webkit-font-smoothing": settings.fontSmoothing ? "antialiased" : "auto",
  };
  for (const [name, value] of Object.entries(tokens)) element.style.setProperty(name, value);
  element.dataset.theme = dark ? "dark" : "light";
  if (theme === "t3-code") delete element.dataset.themeId;
  else element.dataset.themeId = theme;
  element.style.colorScheme = dark ? "dark" : "light";
  return dark;
}
