import { accessSync, constants, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { randomBytes } from 'node:crypto';

export const terminalOscCode = 6973;

const zshenv = `typeset -g __hvc_mark_token="$HVC_MARK_TOKEN"
unset HVC_MARK_TOKEN
if [[ -n "\${HVC_USER_ZDOTDIR+x}" ]]; then
  export ZDOTDIR="$HVC_USER_ZDOTDIR"
else
  unset ZDOTDIR
fi
unset HVC_USER_ZDOTDIR
[[ -r "\${ZDOTDIR:-$HOME}/.zshenv" ]] && source "\${ZDOTDIR:-$HOME}/.zshenv"
if [[ -o interactive ]]; then
  autoload -Uz add-zsh-hook
  __hvc_precmd() {
    builtin printf '\\e]${terminalOscCode};%s;D;%s\\a\\e]${terminalOscCode};%s;P\\a' "$__hvc_mark_token" "$?" "$__hvc_mark_token"
  }
  __hvc_preexec() { builtin printf '\\e]${terminalOscCode};%s;C\\a' "$__hvc_mark_token" }
  add-zsh-hook precmd __hvc_precmd
  add-zsh-hook preexec __hvc_preexec
fi
`;

function executable(shell: string | undefined): shell is string {
  if (!shell || !isAbsolute(shell)) return false;
  try {
    accessSync(shell, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultEnvironment(): NodeJS.ProcessEnv {
  const user = userInfo();
  return {
    HOME: user.homedir,
    USER: user.username,
    LOGNAME: user.username,
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin',
    LANG: process.env.LANG,
    SHELL: process.env.SHELL ?? user.shell ?? undefined,
    ZDOTDIR: process.env.ZDOTDIR,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  };
}

export type ShellLaunch = { shell: string; args: string[]; env: NodeJS.ProcessEnv; token: string };

export class ShellIntegration {
  private support: string | undefined;

  launch(threadID: string, provided?: NodeJS.ProcessEnv): ShellLaunch {
    const environment = provided ?? defaultEnvironment();
    const shell = executable(environment.SHELL) ? environment.SHELL :
      executable('/bin/zsh') ? '/bin/zsh' : '/bin/sh';
    const env: NodeJS.ProcessEnv = {
      ...environment, LANG: environment.LANG || 'en_US.UTF-8',
      SHELL: shell, TERM: 'xterm-256color', COLORTERM: 'truecolor', T3CODE_THREAD_ID: threadID,
    };
    const token = randomBytes(16).toString('hex');
    const args = ['-l'];
    switch (basename(shell)) {
      case 'zsh':
        env.HVC_USER_ZDOTDIR = env.ZDOTDIR;
        env.ZDOTDIR = this.zshSupport();
        env.HVC_MARK_TOKEN = token;
        break;
      case 'fish': {
        const mark = `\\e]${terminalOscCode};${token}`;
        args.push('-C', [
          `function __hvc_prompt --on-event fish_prompt; builtin printf '${mark};P\\a'; end`,
          `function __hvc_preexec --on-event fish_preexec; builtin printf '${mark};C\\a'; end`,
          `function __hvc_postexec --on-event fish_postexec; builtin printf '${mark};D;%s\\a' $status; end`,
        ].join('; '));
        break;
      }
    }
    const definedEnv = Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined));
    return { shell, args, env: definedEnv, token };
  }

  private zshSupport(): string {
    if (this.support) return this.support;
    const folder = mkdtempSync(join(tmpdir(), 'hvc-shell-'));
    try {
      writeFileSync(join(folder, '.zshenv'), zshenv, { mode: 0o600 });
      this.support = folder;
      return folder;
    } catch (error) {
      rmSync(folder, { recursive: true, force: true });
      throw error;
    }
  }

  dispose(): void {
    if (!this.support) return;
    rmSync(this.support, { recursive: true, force: true });
    this.support = undefined;
  }
}
