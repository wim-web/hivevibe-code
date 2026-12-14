import { z } from "zod";

const id = z.string().min(1).max(128);
const text = z.string().max(8192);
const tab = { threadID: id, tabID: id };
const profile = z.enum(["standard", "alternate"]);
const surface = z.enum(["panel", "mini"]);
const bounds = z.strictObject({
  x: z.number().int().min(0).max(65535),
  y: z.number().int().min(0).max(65535),
  width: z.number().int().min(1).max(65535),
  height: z.number().int().min(1).max(65535),
});

export const browserSearchSettings = z.strictObject({
  engine: z.enum(["DuckDuckGo", "Google", "Bing", "Brave Search", "Kagi", "Ecosia", "Custom"]),
  customURL: z.string().max(2048),
});

export const browserTabAction = z.enum([
  "back", "forward", "reload", "hardReload", "zoomIn", "zoomOut", "zoomReset",
  "clearCookies", "clearCache", "external", "floating", "mini", "dock", "dismiss",
  "openFind", "closeFind",
]);

export const browserRequest = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("state"), threadID: id }),
  z.strictObject({ type: z.literal("ensureTab"), threadID: id }),
  z.strictObject({ type: z.literal("newTab"), threadID: id, profile }),
  z.strictObject({ type: z.literal("selectTab"), ...tab }),
  z.strictObject({ type: z.literal("closeTab"), ...tab }),
  z.strictObject({ type: z.literal("navigate"), ...tab, address: text }),
  z.strictObject({ type: z.literal("action"), ...tab, action: browserTabAction }),
  z.strictObject({ type: z.literal("find"), ...tab, query: z.string().max(256), direction: z.enum(["start", "next", "previous"]) }),
  z.strictObject({ type: z.literal("bounds"), ...tab, surface, bounds: bounds.nullable(), covered: z.literal(true).optional() }),
  z.strictObject({ type: z.literal("servers"), threadID: id }),
  z.strictObject({ type: z.literal("openServer"), threadID: id, serverID: id, external: z.boolean() }),
  z.strictObject({ type: z.literal("stopServer"), threadID: id, serverID: id }),
  z.strictObject({ type: z.literal("searchSettings") }),
  z.strictObject({ type: z.literal("setSearchSettings"), settings: browserSearchSettings }),
]);

export type BrowserProfile = z.infer<typeof profile>;
export type BrowserSurface = z.infer<typeof surface>;
export type BrowserBounds = z.infer<typeof bounds>;
export type BrowserTabAction = z.infer<typeof browserTabAction>;
export type BrowserSearchSettings = z.infer<typeof browserSearchSettings>;
export type BrowserRequest = z.infer<typeof browserRequest>;
export type BrowserInvoke = (request: BrowserRequest) => Promise<BrowserResponse>;
export type BrowserSubscribe = (receive: (event: BrowserEvent) => void) => () => void;

export interface ThreadLocalServer {
  id: string;
  threadID: string;
  port: number;
  pid: number;
  owner: "terminal" | "agent";
  processName?: string;
}

export interface BrowserTab {
  id: string;
  profile: BrowserProfile;
  surface: BrowserSurface | "floating";
  address: string;
  title: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  zoom: number;
  miniAspect?: number;
  error?: string;
  notice?: string;
  find?: { query: string; matches: number; active: number; searching: boolean };
}

export interface BrowserState {
  threadID: string;
  revision: number;
  tabs: BrowserTab[];
  selectedTabID?: string;
}

export type BrowserResponse =
  | { type: "underlay"; image: string }
  | { type: "state"; state: BrowserState }
  | { type: "servers"; servers: ThreadLocalServer[] }
  | { type: "searchSettings"; settings: BrowserSearchSettings }
  | { type: "ok" };

export type BrowserEvent =
  | { type: "state"; state: BrowserState }
  | { type: "showPanel"; threadID: string }
  | { type: "focusFind"; threadID: string; tabID: string }
  | { type: "miniControls"; threadID: string; tabID: string };
