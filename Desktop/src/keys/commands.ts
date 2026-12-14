import { t } from "../i18n";

// Shortcut defaults and command IDs adapted from T3 Code v0.1.12, packages/shared/src/keybindings.ts.
const titles = {
  "sidebar.toggle": ["Sidebar: Toggle", "サイドバー: 切り替え"],
  "navigation.back": ["Navigation: Back", "ナビゲーション: 戻る"],
  "navigation.forward": ["Navigation: Forward", "ナビゲーション: 進む"],
  "terminal.toggle": ["Terminal: Toggle", "ターミナル: 切り替え"],
  "terminal.split": ["Terminal: Split", "ターミナル: 分割"],
  "terminal.splitVertical": ["Terminal: Split Vertical", "ターミナル: 縦に分割"],
  "terminal.new": ["Terminal: New", "ターミナル: 新規"],
  "terminal.previous": ["Terminal: Previous", "ターミナル: 前へ"],
  "terminal.next": ["Terminal: Next", "ターミナル: 次へ"],
  "rightPanel.toggle": ["Right Panel: Toggle", "右パネル: 切り替え"],
  "rightPanel.new": ["Right Panel: New", "右パネル: 新規"],
  "threadPanel.toggle": ["Thread Panel: Toggle", "スレッドパネル: 切り替え"],
  "rightPanel.close": ["Right Panel: Close", "右パネル: 閉じる"],
  "pullRequest.copyNumber": ["Pull request: Copy number", "PR の番号をコピー"],
  "thread.copyReference": ["Copy thread or pull request link", "スレッドまたは PR のリンクをコピー"],
  "diff.toggle": ["Diff: Toggle", "差分: 切り替え"],
  "preview.find": ["Preview: Find on Page", "プレビュー: ページ内を検索"],
  "commandPalette.toggle": ["Command Palette: Toggle", "コマンドパレット: 切り替え"],
  "filePicker.toggle": ["File Picker: Toggle", "ファイル選択: 切り替え"],
  "projectSearch.toggle": ["Project Search: Toggle", "プロジェクト検索: 切り替え"],
  "usage.open": ["Usage: Toggle", "使用状況: 切り替え"],
  "composer.stash": ["Composer: Stash", "入力欄: 退避"],
  "composer.sendAlternate": ["Composer: Opposite Queue or Steer Action", "入力欄: キュー/軌道修正の逆の操作"],
  "chat.new": ["Chat: New", "チャット: 新規"],
  "chat.newLocal": ["Chat: New Local", "チャット: ローカルで新規"],
  "chat.newWithoutProject": ["Chat: New Without Project", "チャット: プロジェクトなしで新規"],
  "chat.find": ["Chat: Find", "チャット: 検索"],
  "composer.workspace": ["Composer: Workspace", "入力欄: ワークスペース"],
  "composer.branch": ["Composer: Branch", "入力欄: ブランチ"],
  "modelPicker.previousProvider": ["Model Picker: Previous Provider", "モデルピッカー: 前のプロバイダー"],
  "modelPicker.nextProvider": ["Model Picker: Next Provider", "モデルピッカー: 次のプロバイダー"],
  "thread.previous": ["Thread: Previous", "スレッド: 前へ"],
  "thread.next": ["Thread: Next", "スレッド: 次へ"],
  "thread.pin": ["Thread: Pin", "スレッド: ピン留め"],
  "usage.cost": ["Usage: Cost", "使用量: コスト"],
  "usage.tokens": ["Usage: Tokens", "使用量: トークン"],
  "usage.limits": ["Usage: Limits", "使用量: 上限"],
  "usage.period.day": ["Usage: Period: Past 24h", "使用量: 期間: 過去 24 時間"],
  "usage.period.week": ["Usage: Period: 7 days", "使用量: 期間: 7 日間"],
  "usage.period.month": ["Usage: Period: 30 days", "使用量: 期間: 30 日間"],
  "usage.period.quarter": ["Usage: Period: 90 days", "使用量: 期間: 90 日間"],
} as const;

const jumpNumbers = [1, 2, 3, 4, 5, 6, 7, 8, 9] as const;
export const threadJumps = jumpNumbers.map(index => `thread.jump.${index}` as const);
export const modelPickerJumps = jumpNumbers.map(index => `modelPicker.jump.${index}` as const);
export type KeyCommand = keyof typeof titles | typeof threadJumps[number] | typeof modelPickerJumps[number];
export const keyCommands = [...Object.keys(titles) as Array<keyof typeof titles>, ...threadJumps, ...modelPickerJumps];

export interface KeyRule {
  key: string;
  command: KeyCommand;
  when?: string;
}

export const defaultRules: readonly KeyRule[] = [
  { key: "mod+b", command: "sidebar.toggle" },
  { key: "mod+[", command: "navigation.back", when: "!terminalFocus" },
  { key: "mod+]", command: "navigation.forward", when: "!terminalFocus" },
  { key: "mod+j", command: "terminal.toggle" },
  { key: "mod+alt+b", command: "rightPanel.toggle" },
  { key: "mod+shift+b", command: "threadPanel.toggle", when: "!terminalFocus" },
  { key: "mod+t", command: "rightPanel.new", when: "rightPanelOpen && !terminalFocus" },
  { key: "mod+d", command: "terminal.split", when: "terminalFocus" },
  { key: "mod+shift+d", command: "terminal.splitVertical", when: "terminalFocus" },
  { key: "mod+n", command: "terminal.new", when: "terminalFocus" },
  { key: "mod+w", command: "terminal.toggle", when: "terminalFocus" },
  { key: "ctrl+alt+[", command: "terminal.previous", when: "terminalFocus && !isMac" },
  { key: "ctrl+alt+]", command: "terminal.next", when: "terminalFocus && !isMac" },
  { key: "mod+w", command: "rightPanel.close", when: "!terminalFocus" },
  { key: "mod+shift+k", command: "pullRequest.copyNumber", when: "!terminalFocus" },
  { key: "mod+shift+c", command: "thread.copyReference", when: "!terminalFocus" },
  { key: "mod+d", command: "diff.toggle", when: "!terminalFocus" },
  { key: "mod+f", command: "preview.find", when: "previewFocus" },
  { key: "mod+k", command: "commandPalette.toggle", when: "!terminalFocus" },
  { key: "mod+p", command: "filePicker.toggle", when: "!terminalFocus" },
  { key: "mod+shift+f", command: "projectSearch.toggle", when: "!terminalFocus" },
  { key: "mod+u", command: "usage.open", when: "!terminalFocus" },
  { key: "mod+s", command: "composer.stash", when: "!terminalFocus" },
  { key: "mod+enter", command: "composer.sendAlternate", when: "composerFocus && turnRunning" },
  { key: "mod+n", command: "chat.new", when: "!terminalFocus" },
  { key: "mod+shift+o", command: "chat.new", when: "!terminalFocus" },
  { key: "mod+shift+n", command: "chat.newLocal", when: "!terminalFocus" },
  { key: "mod+alt+n", command: "chat.newWithoutProject", when: "!terminalFocus" },
  { key: "mod+f", command: "chat.find", when: "!terminalFocus && !previewFocus" },
  { key: "mod+shift+x", command: "composer.workspace", when: "!terminalFocus" },
  { key: "mod+shift+g", command: "composer.branch", when: "!terminalFocus" },
  { key: "mod+shift+arrowup", command: "modelPicker.previousProvider", when: "modelPickerOpen" },
  { key: "mod+shift+arrowdown", command: "modelPicker.nextProvider", when: "modelPickerOpen" },
  { key: "mod+shift+[", command: "thread.previous" },
  { key: "mod+shift+]", command: "thread.next" },
  { key: "cmd+shift+[", command: "terminal.previous", when: "terminalFocus && isMac" },
  { key: "cmd+shift+]", command: "terminal.next", when: "terminalFocus && isMac" },
  { key: "mod+shift+p", command: "thread.pin", when: "!terminalFocus" },
  ...threadJumps.map((command, index) => ({ key: `mod+${index + 1}`, command, when: "!modelPickerOpen && isDesktop" })),
  ...modelPickerJumps.map((command, index) => ({ key: `mod+${index + 1}`, command, when: "modelPickerOpen && isDesktop" })),
  { key: "c", command: "usage.cost", when: "usagePageOpen" },
  { key: "t", command: "usage.tokens", when: "usagePageOpen" },
  { key: "l", command: "usage.limits", when: "usagePageOpen" },
  { key: "mod+shift+1", command: "usage.period.day", when: "usagePageOpen" },
  { key: "mod+shift+2", command: "usage.period.week", when: "usagePageOpen" },
  { key: "mod+shift+3", command: "usage.period.month", when: "usagePageOpen" },
  { key: "mod+shift+4", command: "usage.period.quarter", when: "usagePageOpen" },
];

export function commandTitles(command: KeyCommand): readonly [string, string] {
  if (Object.hasOwn(titles, command)) return titles[command as keyof typeof titles];
  const index = command.at(-1);
  return command.startsWith("thread.")
    ? [`Thread: Jump: ${index}`, `スレッド: ジャンプ: ${index}`]
    : [`Model Picker: Jump: ${index}`, `モデルピッカー: ジャンプ: ${index}`];
}

export function commandTitle(command: KeyCommand): string {
  return t(...commandTitles(command));
}

const usageOrder: KeyCommand[] = [
  "usage.open", "usage.cost", "usage.tokens", "usage.limits",
  "usage.period.day", "usage.period.week", "usage.period.month", "usage.period.quarter",
];

export function compareCommands(left: KeyCommand, right: KeyCommand, key: (command: KeyCommand) => string) {
  const leftRank = usageOrder.indexOf(left);
  const rightRank = usageOrder.indexOf(right);
  if (leftRank >= 0 && rightRank >= 0) return leftRank - rightRank;
  return key(leftRank < 0 ? left : "usage.cost").localeCompare(
    key(rightRank < 0 ? right : "usage.cost"), undefined, { numeric: true },
  );
}
