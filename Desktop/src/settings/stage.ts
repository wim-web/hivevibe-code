import type { DeviceSettings } from "./contract";
import devArtwork from "./stage-dev.svg?raw";
import nightlyArtwork from "./stage-nightly.svg?raw";
import { stageColors } from "./stageColors";
import { isDeviceDark } from "./theme";

export function appStage(version: string) {
  return /(?:^|[-.])dev(?:[.-]|$)/i.test(version) ? "dev" : "release";
}

export function stageAppearance(device: DeviceSettings, version: string, systemDark?: boolean): { artwork?: string; label?: string } {
  const isDev = appStage(version) === "dev";
  const choice = device.environmentIdentification;
  if (choice === "pill") return isDev ? { label: "Dev" } : {};
  const art = choice === "dev-artwork" || (choice === "artwork" && isDev) ? devArtwork
    : choice === "nightly-artwork" ? nightlyArtwork : undefined;
  if (!art) return {};

  const dark = isDeviceDark(device, systemDark);
  const theme = dark ? device.darkTheme : device.lightTheme;
  const [base, darkBase] = stageColors["t3-code"];
  const [lightTheme, darkTheme] = stageColors[theme];
  const colors: Record<string, string> = { ...base, ...(dark ? darkBase : {}), ...lightTheme, ...(dark ? darkTheme : {}) };
  const svg = art.replace(/var\(--stage-([^\)]+)\)/g, (_, role: string) => {
    const value = colors[role] ?? "";
    const alias = /^var\(--stage-(.+)\)$/.exec(value);
    return alias ? colors[alias[1] ?? ""] ?? "" : value;
  });
  return { artwork: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}` };
}
