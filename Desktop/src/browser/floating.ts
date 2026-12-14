import { t } from "../i18n";
import { browserTabAction, type BrowserTab } from "./contract";

const controlOrigin = "https://hvc.invalid";

function escapeHTML(value: string): string {
  return value.replace(/[&<>"']/g, character => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!);
}

export function floatingControl(raw: string) {
  const url = URL.parse(raw);
  if (url?.origin !== controlOrigin || url.username || url.password) return;
  if (url.pathname === "/menu") return { type: "menu" as const };
  if (url.pathname === "/address") return { type: "address" as const, value: (url.searchParams.get("value") ?? "").slice(0, 8192) };
  if (url.pathname === "/find") {
    const step = url.searchParams.get("direction");
    const direction: "previous" | "next" | "start" = step === "previous" || step === "next" ? step : "start";
    return { type: "find" as const, query: (url.searchParams.get("value") ?? "").slice(0, 256), direction };
  }
  if (url.pathname === "/action") {
    const action = browserTabAction.safeParse(url.searchParams.get("value"));
    if (action.success) return { type: "action" as const, action: action.data };
  }
}

export function floatingChromeHeight(tab: BrowserTab): number {
  return tab.find ? 79 : 42;
}

export function floatingDocument(tab: BrowserTab): string {
  const action = (name: string, label: string, icon: string, enabled = true) => enabled
    ? `<a href="${controlOrigin}/action?value=${name}" aria-label="${escapeHTML(label)}" title="${escapeHTML(label)}">${icon}</a>`
    : `<span class="disabled" aria-hidden="true">${icon}</span>`;
  const content = `<!doctype html><html><head><meta charset="utf-8"><meta name="color-scheme" content="light dark">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; form-action ${controlOrigin}; base-uri 'none'">
<style>
  :root { color-scheme: light dark; font: 13px -apple-system, BlinkMacSystemFont, sans-serif; }
  * { box-sizing: border-box; }
  body { margin: 0; background: Canvas; }
  header, .find { display: flex; gap: 4px; align-items: center; min-height: 42px; padding: 4px 8px; border-bottom: 1px solid color-mix(in srgb, CanvasText 18%, transparent); }
  .find { min-height: 37px; }
  form, input { min-width: 0; flex: 1; }
  form { display: flex; gap: 4px; }
  input { font: inherit; padding: 4px 6px; border: 1px solid color-mix(in srgb, CanvasText 20%, transparent); border-radius: 5px; background: Canvas; }
  a, button, .disabled { display: inline-grid; min-width: 24px; height: 28px; align-items: center; justify-items: center; border: 0; border-radius: 4px; color: inherit; font: inherit; text-decoration: none; background: transparent; }
  a:hover, button:hover { background: color-mix(in srgb, CanvasText 12%, transparent); }
  .disabled { opacity: .35; }
  main { padding: 30px 16px; text-align: center; overflow-wrap: anywhere; }
</style></head><body>
<header>
 ${action("back", t("Back", "戻る"), "←", tab.canGoBack)}
 ${action("forward", t("Forward", "進む"), "→", tab.canGoForward)}
 ${action("reload", tab.loading ? t("Stop", "停止") : t("Reload", "再読み込み"), tab.loading ? "×" : "↻", !!tab.address)}
 <form action="${controlOrigin}/address"><input name="value" aria-label="${t("Address or search", "アドレスまたは検索")}" value="${escapeHTML(tab.address)}" placeholder="${t("Address or search", "アドレスまたは検索")}" maxlength="8192" spellcheck="false"></form>
 ${action("openFind", t("Find on page", "ページ内を検索"), "⌕")}
 ${action("dock", t("Open in Browser Panel", "ブラウザパネルで開く"), "▣")}
 <a href="${controlOrigin}/menu" aria-label="${t("Preview menu", "プレビューメニュー")}" title="${t("Preview menu", "プレビューメニュー")}">⋮</a>
</header>
${tab.find ? `<div class="find"><form action="${controlOrigin}/find">
 <input id="find" name="value" autofocus aria-label="${t("Find on page", "ページ内を検索")}" value="${escapeHTML(tab.find.query)}" maxlength="256" spellcheck="false">
 <button name="direction" value="next" aria-label="${t("Next match", "次の一致")}" title="${t("Next match", "次の一致")}">↓</button>
 <button name="direction" value="previous" aria-label="${t("Previous match", "前の一致")}" title="${t("Previous match", "前の一致")}">↑</button>
 </form>
 <span aria-live="polite">${tab.find.query ? tab.find.searching ? "…" : `${tab.find.active}/${tab.find.matches}` : ""}</span>
 ${action("closeFind", t("Close find", "検索を閉じる"), "×")}
</div>` : ""}
<main>${escapeHTML(tab.notice ?? tab.error ?? (!tab.address ? t("Enter a URL or search term to browse.", "URL または検索語を入力してください。") : ""))}</main>
</body></html>`;
  return `data:text/html;charset=utf-8,${encodeURIComponent(content.toWellFormed())}`;
}
