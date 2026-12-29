import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

export const nativePackages = ["koffi", "node-pty", "@napi-rs/keyring", "@resvg/resvg-js"];
const serverOmissions = new Set(["effect", "@opencode/protocol", "@opencode/schema"]);
const readJSON = path => JSON.parse(readFileSync(path, "utf8"));

function supports(values, value) {
  if (!values) return true;
  const allowed = values.filter(item => !item.startsWith("!"));
  return !values.includes(`!${value}`) && (!allowed.length || allowed.includes("any") || allowed.includes(value));
}

// Keep npm's installed paths, including nested versions. Flattening them can change what a package loads.
function dependencyPaths(root, names, { optional = false, omit = new Set() } = {}) {
  const { packages } = readJSON(join(root, "package-lock.json"));
  const paths = new Set();

  function visit(name, from = "", mayBeMissing = false) {
    if (omit.has(name)) return;
    for (let parent = from; ; parent = posix.dirname(parent).replace(/^\.$/, "")) {
      if (posix.basename(parent) !== "node_modules") {
        const path = posix.join(parent, "node_modules", name);
        const pinned = packages[path];
        if (pinned) {
          if (!supports(pinned.os, process.platform) || !supports(pinned.cpu, process.arch)) return;
          const manifest = join(root, path, "package.json");
          if (mayBeMissing && !existsSync(manifest)) return;
          if (!existsSync(manifest) || readJSON(manifest).version !== pinned.version) {
            throw new Error(`Expected ${path}@${pinned.version} in ${root}. Install its locked dependencies first.`);
          }
          if (paths.has(path)) return;
          paths.add(path);
          const optionalDependencies = pinned.optionalDependencies ?? {};
          for (const dependency of Object.keys(pinned.dependencies ?? {})) {
            if (!(dependency in optionalDependencies)) visit(dependency, path);
          }
          if (optional) {
            for (const dependency of Object.keys(optionalDependencies)) visit(dependency, path, true);
          }
          return;
        }
      }
      if (parent === "") break;
    }
    if (!mayBeMissing) throw new Error(`Missing ${name} required by ${from || root} in package-lock.json.`);
  }

  for (const name of names) visit(name);
  return [...paths].sort();
}

export function desktopRuntimePackages(root) {
  return dependencyPaths(root, nativePackages, { optional: true });
}

export function serverRuntimePackages(root) {
  // Claude uses the user's CLI, and OpenCode's bundled promise client does not use its Effect API.
  const paths = dependencyPaths(root, Object.keys(readJSON(join(root, "package.json")).dependencies), { omit: serverOmissions });
  if (paths.some(path => /(?:^|\/)node_modules\/@(?:earendil-works|mariozechner)\/pi-/.test(path))) {
    throw new Error("Pi packages must stay outside the app. Use the external Pi CLI.");
  }
  return paths;
}

export function remoteRuntimePackages(root) {
  // Account setup and prebuilt Worker deployment don't use the local Workers runtime or type generation.
  return dependencyPaths(root, ["cf"], { omit: new Set(["@cloudflare/runtime-types", "miniflare"]) });
}
