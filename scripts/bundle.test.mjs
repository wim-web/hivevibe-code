import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { previewReport } from "../Desktop/scripts/package-mac.mjs";
import { publishBundle } from "../Desktop/scripts/publish-bundle.mjs";
import { appIdentity } from "../Desktop/src/update/release.ts";

const bundle = appIdentity(false);

function folder(t) {
  const root = mkdtempSync(join(tmpdir(), "hvc-bundle-"));
  t.after(() => rmSync(root, {recursive: true, force: true}));
  return root;
}

function stubApp(work, id = bundle.bundleID) {
  const app = join(work, bundle.name + ".app");
  mkdirSync(join(app, "Contents"), {recursive: true});
  writeFileSync(join(app, "Contents/Info.plist"),
    `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string></dict></plist>`);
  return app;
}

test("refuses links, unrelated bundles, live processes and failed process lookups before replacing a preview", async t => {
  const root = folder(t);
  const publish = () => publishBundle(root, bundle, stubApp);
  const link = join(root, bundle.name + ".app");
  symlinkSync(join(root, "missing"), link);
  await assert.rejects(publish, /different bundle/);
  rmSync(link);
  stubApp(root, "other.id");
  await assert.rejects(publish, /different bundle/);
  stubApp(root);
  const probe = t.mock.method(childProcess, "spawnSync", () => ({status: 0}));
  await assert.rejects(publish, /Ask the user to quit .*then retry/);
  assert.equal(probe.mock.calls[0].arguments[0], "/usr/bin/pgrep");
  probe.mock.mockImplementation(() => ({status: 3}));
  await assert.rejects(publish, /Cannot determine/);
});

test("restores the previous preview if moving the new bundle fails", async t => {
  const root = folder(t);
  t.mock.method(childProcess, "spawnSync", () => ({status: 1}));
  const target = stubApp(root);
  const marker = join(target, "previous");
  writeFileSync(marker, "old");
  await assert.rejects(publishBundle(root, bundle, work => join(work, "missing")), /ENOENT/);
  assert.equal(readFileSync(marker, "utf8"), "old");
  assert.deepEqual(readdirSync(root), [bundle.name + ".app"]);
  assert.equal(await publishBundle(root, bundle, stubApp), target);
  assert(!existsSync(marker));
  assert.deepEqual(readdirSync(root), [bundle.name + ".app"]);
});

test("keeps and reports the backup if restoring the previous preview fails", async t => {
  const root = folder(t);
  t.mock.method(childProcess, "spawnSync", () => ({status: 1}));
  writeFileSync(join(stubApp(root), "previous"), "old");
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (from, to) => {
    if (from.endsWith("/previous.app")) throw new Error("restore failed");
    rename(from, to);
  });
  await assert.rejects(publishBundle(root, bundle, work => join(work, "missing")), /Previous bundle kept at/);
  const work = readdirSync(root).find(name => name.startsWith(".hivevibe-"));
  assert.equal(readFileSync(join(root, work, "previous.app/previous"), "utf8"), "old");
});

test("preview report links the built app and distinguishes clean and uncommitted work", t => {
  const root = folder(t);
  const git = (...args) => execFileSync("/usr/bin/git", args, {cwd: root, encoding: "utf8"}).trim();
  git("init", "-q", "-b", "topic");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-qm", "fixture");
  const path = join(root, "My Preview.app");
  const prefix = `[My Preview.app](<${path}>)\ntopic · ${git("rev-parse", "HEAD")} · `;
  assert.equal(previewReport(path, root), prefix + "clean");
  writeFileSync(join(root, "change"), "");
  assert.equal(previewReport(path, root), prefix + "modified");
});
