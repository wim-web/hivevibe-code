import type { LoadSkillsFromDirOptions, LoadSkillsResult } from "@earendil-works/pi-coding-agent";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/** Where Claude Code and Codex keep skills. Pi on its own reads only `.pi`, `~/.pi/agent` and `.agents`. */
const skillFolders = [[".claude", "skills"], [".codex", "skills"]];

/** The folder and its parents up to the Git root, or to `/` outside a repository, as Pi looks for `.agents/skills`. */
function projectFolders(cwd: string) {
  const folders: string[] = [];
  for (let dir = resolve(cwd); ; dir = dirname(dir)) {
    folders.push(dir);
    if (dirname(dir) === dir) break;
  }
  const root = folders.findIndex((dir) => existsSync(join(dir, ".git")));
  return root === -1 ? folders : folders.slice(0, root + 1);
}

/** Claude Code's and Codex's skill folders: the project's, then the user's in the home folder. */
export function otherAgentSkillDirs(cwd: string, home = homedir()) {
  const user = skillFolders.map((parts) => join(home, ...parts));
  const project = projectFolders(cwd)
    .flatMap((dir) => skillFolders.map((parts) => join(dir, ...parts)))
    .filter((dir) => !user.includes(dir));
  return { project, user };
}

/** A project skill folder is a project resource, so the folder needs trust before Pi reads it. */
export function hasOtherAgentProjectSkills(cwd: string, home?: string) {
  return otherAgentSkillDirs(cwd, home).project.some((dir) => existsSync(dir));
}

function fileKey(path: string) {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export interface OtherAgentSkillsOptions {
  cwd: string;
  home?: string;
  projectTrusted?: boolean;
  loadSkillsFromDir: (options: LoadSkillsFromDirOptions) => LoadSkillsResult;
}

/**
 * Pi's skills, then Claude Code's and Codex's: the project's in a trusted folder, then the user's. A file Pi already
 * loaded through a link and a name Pi already has keep Pi's skill, as Pi keeps the first of two skills with one name.
 */
export function withOtherAgentSkills(result: LoadSkillsResult, { cwd, home, projectTrusted, loadSkillsFromDir }: OtherAgentSkillsOptions) {
  const dirs = otherAgentSkillDirs(cwd, home);
  const skills = [...result.skills];
  const diagnostics = [...result.diagnostics];
  const names = new Set(skills.map(({ name }) => name));
  const files = new Set(skills.map(({ filePath }) => fileKey(filePath)));
  const add = (dir: string, source: string) => {
    const loaded = loadSkillsFromDir({ dir, source });
    diagnostics.push(...loaded.diagnostics);
    for (const skill of loaded.skills) {
      const file = fileKey(skill.filePath);
      if (names.has(skill.name) || files.has(file)) continue;
      names.add(skill.name);
      files.add(file);
      skills.push(skill);
    }
  };
  if (projectTrusted) for (const dir of dirs.project) add(dir, "project");
  for (const dir of dirs.user) add(dir, "user");
  return { skills, diagnostics };
}
