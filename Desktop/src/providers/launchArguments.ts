// Adapted from T3 Code v0.1.12 packages/shared/src/cliArgs.ts.
export function tokenizeCliArgs(args?: string): ReadonlyArray<string> {
  const input = args;
  if (!input) return [];

  const tokens: string[] = [];
  let current = "";
  let quote: "'" | '"' | undefined;
  let quoted = false;

  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (char === undefined) continue;

    if (quote) {
      if (char === quote) {
        quote = undefined;
        quoted = true;
      } else if (char === "\\" && quote === '"') {
        const next = input[index + 1];
        if (next !== undefined && ['"', "\\", "$", "`"].includes(next)) {
          current += next;
          index++;
        } else {
          current += char;
        }
      } else {
        current += char;
      }
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      quoted = true;
    } else if (/[ \t\n\r\f\v]/.test(char)) {
      if (current || quoted) {
        tokens.push(current);
        current = "";
        quoted = false;
      }
    } else if (char === "\\") {
      const next = input[index + 1];
      if (next !== undefined && /[\s'"]/.test(next)) {
        current += next;
        index++;
      } else {
        current += char;
      }
    } else {
      current += char;
    }
  }

  if (current || quoted) tokens.push(current);
  return tokens;
}

const controlled = new Set([
  "--continue", "-c", "--export", "--fork", "--help", "-h", "--list-models", "--mode", "--no-session",
  "--print", "-p", "--resume", "-r", "--session", "--session-id", "--version", "-v",
  "--provider", "--model", "--models", "--api-key", "--thinking", "--agent-dir", "--session-dir", "--name", "-n",
]);
const valueFlags = new Set([
  "--append-system-prompt", "--exclude-tools", "-xt", "--extension", "-e", "--prompt-template", "--skill",
  "--system-prompt", "--theme", "--tools", "-t", "--tui-mode", "--use-theme",
]);
const booleanFlags = new Set([
  "--approve", "-a", "--no-approve", "-na", "--no-builtin-tools", "-nbt", "--no-context-files", "-nc",
  "--no-extensions", "-ne", "--no-prompt-templates", "-np", "--no-skills", "-ns", "--no-themes",
  "--no-tools", "-nt", "--offline", "--verbose",
]);

export function piLaunchArguments(input?: string): string[] {
  const tokens = tokenizeCliArgs(input).flatMap((token) => {
    const equals = token.indexOf("=");
    const flag = token.slice(0, equals);
    return equals > 0 && (controlled.has(flag) || valueFlags.has(flag))
      ? [flag, token.slice(equals + 1)] : [token];
  });
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (controlled.has(token)) throw new Error(`Pi launch argument '${token}' is controlled by HiveVibe Code and cannot be overridden.`);
    if (valueFlags.has(token)) {
      if (++i >= tokens.length) throw new Error(`Pi launch argument '${token}' requires a value.`);
    } else if (token === "--") {
      throw new Error("Pi launch arguments cannot include positional prompts.");
    } else if (!booleanFlags.has(token)) {
      if (!token.startsWith("--")) throw new Error(token.startsWith("-")
        ? `Pi launch argument '${token}' is not supported by HiveVibe Code.`
        : `Pi launch arguments cannot include positional prompt '${token}'.`);
      if (!token.includes("=") && tokens[i + 1] && !/^[-@]/.test(tokens[i + 1]!)) i++;
    }
  }
  return tokens;
}
