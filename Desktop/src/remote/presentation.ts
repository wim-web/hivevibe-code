import type { ModelName, PermissionName, ProviderLogoName } from "../../../Remote/src/shared/protocol";
import { isCodexCloud, permission, type Conversation, type ModelSettings, type Project, type Workspace } from "../domain";
import { t } from "../i18n";
import { permissionLabel } from "../providers/model";

export function providerLogo(provider: string): ProviderLogoName | undefined {
  if (/^(?:codex(?::|$)|openai$|pi(?:-key)?:openai(?:-codex)?$)/.test(provider)) return "openai";
  if (/^(?:claude(?::|$)|pi:anthropic$)/.test(provider)) return "claude";
  if (provider === "anthropic" || provider === "pi-key:anthropic") return "anthropic";
  if (/^(?:copilot|pi(?:-key)?:github-copilot)$/.test(provider)) return "github";
  if (provider === "opencode") return "opencode";
}

export function effortTitle(level: string): string {
  if (level === "xhigh") return t("Extra high", "最高");
  if (level === "off") return t("Off", "オフ");
  if (level === "minimal") return t("Minimal", "最小");
  if (level === "low") return t("Low", "低");
  if (level === "medium") return t("Medium", "中");
  if (level === "high") return t("High", "高");
  return level.charAt(0).toUpperCase() + level.slice(1);
}

const variants = new Set([
  "pro", "flash", "mini", "max", "lite", "nano", "ultra", "plus", "fast", "turbo", "preview", "latest", "thinking",
  "reasoning", "build", "code", "image", "vision", "audio", "live", "custom", "tools", "exp", "experimental", "chat",
  "tts", "stt", "non", "transcribe",
]);
const modelWords = (name: string) => name.replace(/\([^)]*\)/g, " ").toLowerCase()
  .split(/[\s-]+/).filter((word) => word && !/^v?\d+(?:\.\d+)*[a-z]?$/.test(word));

function nativeFamily(provider: string): string | undefined {
  const logo = providerLogo(provider);
  if (logo === "openai") return "gpt";
  if (logo === "claude" || logo === "anthropic") return "claude";
  const base = provider.replace(/^pi(?:-key)?:/, "");
  if (["google", "google-vertex", "google-gemini-cli", "google-antigravity"].includes(base)) return "gemini";
  if (base === "xai") return "grok";
  if (base === "muse") return "muse";
}

export function shortModelName(name: string, provider: string): string {
  const end = name.indexOf(" · ");
  const model = end < 0 ? name : name.slice(0, end);
  const suffix = end < 0 ? "" : name.slice(end);
  const base = model.replace(/^[A-Z][\w.& -]{0,24}: (?=\S)/, "");
  const prefix = /^(Claude|GPT|Gemini|Muse|Grok)[ -]/i.exec(base);
  if (prefix) {
    const family = prefix[1]?.toLowerCase();
    const rest = base.slice(prefix[0].length).trim();
    const words = modelWords(rest);
    if (words.some((word) => !variants.has(word)) || (words.length > 0 && family === nativeFamily(provider))) {
      const words = /^claude-/i.test(base) || /\s/.test(rest) ? rest : rest.replaceAll("-", " ");
      return words + suffix;
    }
  }
  return base !== model && modelWords(base).some((word) => !variants.has(word)) ? base + suffix : name;
}

export function modelChip(settings: ModelSettings, name = settings.model): ModelName {
  const options = settings.options;
  const speed = options?.speed === "fast" || options?.speed === "ultrafast" ? options.speed
    : options?.fastMode === true ? "fast" : undefined;
  return {
    provider: settings.provider, name: shortModelName(name, settings.provider), logo: providerLogo(settings.provider),
    effort: settings.thinkingLevel ? effortTitle(settings.thinkingLevel) : undefined,
    speed, ultracode: options?.ultracode === true ? true : undefined,
    context: typeof options?.contextWindow === "string" ? options.contextWindow : undefined,
  };
}

export function permissionChip(workspace: Workspace, project: Project | undefined, thread: Conversation | undefined,
  model: ModelSettings): PermissionName | undefined {
  if ((model.provider === "local" && model.localTools !== true) || thread?.providerSubagent || isCodexCloud(thread)) return;
  const mode = permission(workspace, project, thread, model);
  const source = thread?.automationRun?.context ? t("Scheduled task", "スケジュール済みタスク")
    : thread?.delegatedPermission ? t("Delegated thread", "委任されたスレッド")
    : project?.kind !== "scratch" && project?.toolPermissions?.[model.provider] ? t("Project settings", "プロジェクト設定")
    : t("Provider settings", "プロバイダー設定");
  return { mode, label: `${permissionLabel(mode)} · ${source}` };
}
