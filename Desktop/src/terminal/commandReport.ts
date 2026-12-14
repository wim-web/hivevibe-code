export type Translate = (english: string, japanese: string) => string;

export type CommandResult = { exitCode: number | undefined; output: string };

const outputLimit = 30_000;

export function reportOutput(text: string): string {
  const safe = text
    .replace(/[\p{Cc}\p{Cf}]/gu, (character) => character === '\n' ? '\n' : '')
    .replace(/[ \t]+$/gm, '')
    .replace(/^\n+|\n+$/g, '');
  if (safe.length <= outputLimit) return safe;
  const tail = safe.slice(-outputLimit).replace(/^[\udc00-\udfff]/u, '');
  return '…\n' + tail;
}

function fenced(text: string, language = ''): string {
  let length = 3;
  for (const run of text.matchAll(/`+/g)) length = Math.max(length, run[0].length + 1);
  const fence = '`'.repeat(length);
  return `${fence}${language}\n${text}\n${fence}`;
}

export function formatCommandReport(command: string, { exitCode, output }: CommandResult, t: Translate): string {
  const intro = t("I ran this command in the thread's terminal:", 'このコマンドをスレッドのターミナルで実行しました:');
  const ending = exitCode === undefined
    ? t('It finished.', '実行が終わりました。')
    : t(`It exited with code ${exitCode}.`, `終了コードは ${exitCode} でした。`);
  const content = output
    ? [`${ending} ${t('Its output:', '出力:')}`, fenced(output)]
    : [`${ending} ${t('It printed nothing.', '出力はありませんでした。')}`];
  return [intro, fenced(command, 'sh'), ...content].join('\n\n');
}
