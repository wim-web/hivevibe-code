import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
export const nativePackages = ["koffi", "node-pty", "@napi-rs/keyring", "@resvg/resvg-js"];
const noticeName = /^(?:licen[cs]e|copying|copyright(?:notice)?|notice|third[-_ ]party[-_ ](?:licen[cs]es|notices))(?:$|[._ -])/i;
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
  return dependencyPaths(root, Object.keys(readJSON(join(root, "package.json")).dependencies), { omit: serverOmissions });
}

function readNotice(path, file = basename(path)) {
  const text = readFileSync(path, "utf8");
  return text.trim() ? [{ file, text }] : [];
}

function noticeFiles(root, dir = root, noticeFolder = false) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(item => {
    const path = join(dir, item.name);
    const isNotice = noticeFolder || noticeName.test(item.name);
    if (item.isDirectory() && item.name !== "node_modules") return noticeFiles(root, path, isNotice);
    return item.isFile() && isNotice ? readNotice(path, relative(root, path)) : [];
  });
}

function packageEntry(id, path) {
  const { name, version, license: field } = readJSON(join(path, "package.json"));
  const license = typeof field === "string" ? field : field?.type;
  const texts = noticeFiles(path);
  const namedFile = /^SEE LICENSE IN (.+)$/i.exec(license ?? "")?.[1];
  if (namedFile && !texts.some(notice => notice.file === namedFile) && existsSync(join(path, namedFile))) {
    texts.push(...readNotice(join(path, namedFile), namedFile));
  }
  return { id, name, version, license, texts: texts.sort((a, b) => a.file.localeCompare(b.file)) };
}

function desktopPackagePath(desktop, input) {
  const file = resolve(desktop, input.replace(/^\0/, "").split("?")[0]);
  const at = file.lastIndexOf("/node_modules/");
  if (at < 0) return;
  const name = /^(?:@[^/]+\/)?[^/]+/.exec(file.slice(at + "/node_modules/".length))?.[0];
  if (name) return join(file.slice(0, at), "node_modules", name);
}

// The build machine's Node can be a different version with different license text.
export function addNodeNotice(path, license, version) {
  const html = readFileSync(license, "utf8");
  const section = html.split('<span class="title">Node.js</span>')[1]?.split('<div class="product">')[0];
  const text = section?.match(/<pre>([\s\S]*?)<\/pre>/)?.[1]
    .replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&#39;", "'").replaceAll("&amp;", "&");
  if (!text) throw new Error("Missing Node.js license in Electron's notices.");
  const entries = readJSON(path).filter(entry => entry.id !== "node");
  entries.push({id: "node", name: "Node.js", version, texts: [{file: basename(license), text}]});
  entries.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  writeFileSync(path, JSON.stringify(entries) + "\n");
}

export function writeNotices({ desktopPackages = [], repository = repositoryRoot } = {}) {
  const desktop = join(repository, "Desktop");
  const serverDir = join(repository, "Server");
  const remote = join(repository, "Remote");
  const native = desktopRuntimePackages(desktop).map(path => join(desktop, path));
  const bundled = [...desktopPackages].map(input => desktopPackagePath(desktop, input)).filter(Boolean);
  const packages = new Set([...native, ...bundled, join(desktop, "node_modules/pdfjs-dist")]);
  const electron = join(desktop, "node_modules/electron");
  const remotePackages = join(remote, "dist/bundled-packages.json");
  const entries = [
    {
      id: "t3code", name: "T3 Code", version: "0.1.12 / 0.1.16", license: "MIT",
      texts: readNotice(join(repository, "ThirdPartyNotices/T3-Code.txt"), "LICENSE"),
    },
    {
      id: "electron", name: "Electron", version: readJSON(join(electron, "package.json")).version, license: "MIT",
      texts: readNotice(join(electron, "LICENSE")),
    },
    ...[...packages].map(path => packageEntry(`desktop/${relative(desktop, path)}`, path)),
    ...serverRuntimePackages(serverDir).map(path => packageEntry(`server/${path}`, join(serverDir, path))),
    // The remote page shows the composer's own parts, built from this package's sources and packages: those are listed above.
    ...(existsSync(remotePackages) ? readJSON(remotePackages) : []).filter(path => !packages.has(join(remote, path)))
      .map(path => packageEntry(`remote/${path}`, join(remote, path))),
  ];
  entries.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const dist = join(desktop, "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, "ThirdPartyNotices.json"), `${JSON.stringify(entries)}\n`);
}
