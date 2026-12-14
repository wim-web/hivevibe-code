export function terminalAppearance(node: HTMLElement) {
  const style = getComputedStyle(node);
  const color = (name: string, fallback: string) => style.getPropertyValue(name).trim() || fallback;
  const foreground = color('--terminal-foreground', color('--fg', '#dedede'));
  return {
    theme: {
      background: color('--terminal-background', color('--canvas', '#181818')),
      foreground,
      cursor: color('--terminal-cursor', foreground),
      selectionBackground: color('--terminal-selection', color('--active', '#4a4a4a')),
    },
    fontFamily: color('--terminal-font', 'Menlo, monospace'),
    fontSize: Number.parseFloat(style.getPropertyValue('--terminal-size')) || 12,
  };
}
