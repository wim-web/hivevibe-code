import { existsSync } from "node:fs";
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
