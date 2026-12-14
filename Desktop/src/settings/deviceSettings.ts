import { searchTemplateIssue } from "../browser/address";
import { defaultDeviceSettings, deviceSettingsSchema, type DeviceSettings } from "./contract";

function fields<T extends Record<string, unknown>>(
  input: unknown, defaults: T, shape: { [K in keyof T]: { safeParse: (value: unknown) =>
    { success: true; data: T[K] } | { success: false } } },
): T {
  const values = input && typeof input === "object" ? input as Record<string, unknown> : {};
  const result = { ...defaults };
  for (const key of Object.keys(defaults) as (keyof T & string)[]) {
    const parsed = shape[key].safeParse(values[key]);
    if (parsed.success) result[key] = parsed.data;
  }
  return result;
}

export function decodeDeviceSettings(data: unknown): DeviceSettings {
  const input = data && typeof data === "object" ? data as Record<string, unknown> : {};
  const defaults = defaultDeviceSettings;
  const schema = deviceSettingsSchema.shape;
  const browserSearch = fields(input.browserSearch, defaults.browserSearch, schema.browserSearch.shape);
  if (searchTemplateIssue(browserSearch.customURL) === "credentials") browserSearch.customURL = "";
  return {
    ...fields(input, defaults, schema),
    typography: fields(input.typography, defaults.typography, schema.typography.shape),
    browserSearch,
  };
}
