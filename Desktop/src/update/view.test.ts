import { expect, it } from "vitest";
import { updateControl, updateFailure } from "./view";

const version = "2026.12.12-ccccccc";
const now = new Date(2026, 11, 15, 9).valueOf();
const published = new Date(2026, 11, 12, 23).valueOf();

it("shows the changes of an update with its age and a link to the rest", () => {
  const view = updateControl({status: "available", version, changes: ["a", "b"], omitted: 2, published}, now);
  expect(view).toMatchObject({action: "download", icon: "available", filled: true, disabled: false, tooltip: "Update " + version + " ready to download"});
  expect(view.notes).toEqual({
    title: "Update ready to download", subtitle: version + " · 3d ago", changes: ["a", "b"],
    link: "2 more changes on GitHub", url: "https://github.com/wim-web/hivevibe-code/releases",
  });
  expect(updateControl({status: "available", version, changes: ["a"], omitted: 0, published: now}, now).notes).toMatchObject({
    subtitle: version + " · today", link: "View release on GitHub", url: "https://github.com/wim-web/hivevibe-code/releases/tag/v" + version,
  });
  expect(updateControl({status: "available", version, changes: []}, now).notes).toBeUndefined();
});

it("follows a download through to the restart and retries a failed one", () => {
  expect(updateControl({status: "downloading", version, changes: ["a"], percent: 37})).toMatchObject({
    icon: "downloading", filled: true, disabled: true, tooltip: "Downloading update (37%)", notes: {title: "Downloading update (37%)"},
    about: {label: "Downloading…"},
  });
  expect(updateControl({status: "ready", version})).toMatchObject({
    action: "install", icon: "downloaded", filled: true, disabled: false, about: {label: "Install", description: "Update available."},
    confirm: "Install update " + version + " and restart HiveVibe Code?",
  });
  expect(updateControl({status: "error", version, error: "GitHub HTTP 500"})).toMatchObject({
    action: "download", icon: "available", tooltip: "Download failed for " + version + ". Click to retry.",
    about: {label: "Download", description: "GitHub HTTP 500"},
  });
});

it("only offers a check while there is no update", () => {
  expect(updateControl({status: "idle"})).toMatchObject({action: "check", icon: "idle", filled: false, disabled: false, about: {label: "Check for Updates"}});
  expect(updateControl({status: "checking", version, changes: ["a"]})).toMatchObject({icon: "checking", filled: false, disabled: true, notes: undefined});
  expect(updateControl({status: "current"})).toMatchObject({detail: "Up to date", about: {label: "Up to Date", description: undefined}});
  expect(updateControl({status: "error", error: "GitHub HTTP 403"})).toMatchObject({action: "check", detail: undefined, about: {description: "GitHub HTTP 403"}});
});

it("names the step that failed and reports each failure once", () => {
  const failed = {status: "error", version, error: "TypeError: fetch failed"} as const;
  expect(updateFailure("checking", {status: "error", error: "Error: GitHub HTTP 403"})).toBe("Could not check for updates: GitHub HTTP 403");
  expect(updateFailure("downloading", failed)).toBe("Could not download update: fetch failed");
  expect(updateFailure("ready", failed)).toBe("Could not install update: fetch failed");
  expect(updateFailure("error", failed)).toBeUndefined();
  expect(updateFailure("checking", {status: "current"})).toBeUndefined();
});
