// Claude's models as Claude Code reports them (the `models` of its initialization), and what Claude Code is sent for
// a model and the options chosen for it. Claude Code lists the models its account, version and provider can run, so
// the app keeps no list of its own. Threads (claude-agent.ts) and commit messages (agent-text.ts) use them.
import type { ModelInfo } from "@anthropic-ai/claude-agent-sdk";

/** A model as Claude Code reports it. Newer Claude Code adds `supportsThinkingOff` and `overflow`. */
export type ReportedModel = Partial<ModelInfo> & { supportsThinkingOff?: unknown; overflow?: unknown };

type ProfileOption =
  | { id: string; label: string; type: "boolean"; currentValue?: boolean }
  | { id: string; label: string; type: "select"; options: { id: string; label: string }[]; currentValue?: string };

export interface ClaudeModelEntry {
  id: string;
  name: string;
  efforts?: string[];
  options?: ProfileOption[];
  isLegacy?: boolean;
  isDefault?: boolean;
}

const claudeEfforts = ["low", "medium", "high", "xhigh", "max"];

const text = (value: unknown) => typeof value === "string" ? value.trim() : "";

/**
 * The models Claude Code reports, each under the model id it runs: an alias such as "opus" is listed under the model it
 * resolves to, so a thread keeps that model when a later Claude Code moves the alias. `default` is not a model; it
 * marks the model Claude Code starts with. Ultracode is offered with the efforts, since Claude Code does not say
 * which models take it and turns it off itself where it cannot run. Claude Code starts a model at its own effort, so
 * no default effort is listed.
 */
export function modelList(reported: ReportedModel[] = []) {
  const models: ClaudeModelEntry[] = [];
  const listed = new Set<string>();
  let defaultID: string | undefined;
  for (const info of Array.isArray(reported) ? reported : []) {
    const value = text(info?.value);
    const id = text(info?.resolvedModel) || value;
    if (value === "default") {
      defaultID ||= id === value ? undefined : id;
      continue;
    }
    if (!id || listed.has(id.toLowerCase())) continue;
    listed.add(id.toLowerCase());
    const efforts = info.supportsEffort && Array.isArray(info.supportedEffortLevels)
      ? info.supportedEffortLevels.filter((level) => claudeEfforts.includes(level)) : [];
    const options: ProfileOption[] = [
      ...(efforts.length ? [{ id: "ultracode", label: "Ultracode", type: "boolean" as const }] : []),
      ...(info.supportsFastMode === true ? [{ id: "fastMode", label: "Fast Mode", type: "boolean" as const }] : []),
      ...(info.supportsThinkingOff === true
        ? [{ id: "thinking", label: "Thinking", type: "boolean" as const, currentValue: true }] : []),
    ];
    models.push({
      id, name: text(info.displayName) || id, ...(efforts.length && { efforts }), ...(options.length && { options }),
      ...(info.overflow === true && { isLegacy: true }),
    });
  }
  const preferred = models.find(({ id }) => id === defaultID) ?? models[0];
  if (preferred) preferred.isDefault = true;
  return models;
}

/** Claude Code's aliases such as "opus" and the model ids they run, from the models it reports. */
export function claudeModelAliases(reported: ReportedModel[] = []) {
  const aliases = new Map<string, string>();
  for (const info of Array.isArray(reported) ? reported : []) {
    const value = text(info?.value);
    const resolved = text(info?.resolvedModel);
    if (value && resolved && value !== "default" && value !== resolved) aliases.set(value, resolved);
  }
  return aliases;
}

/**
 * What Claude Code is sent for a model, its effort and the options chosen for it, as T3 Code's
 * compileClaudeModelSelection sends them: the model id, the effort when one was chosen (else Claude Code starts the
 * model at its own), and the settings for Fast Mode, Ultracode and Thinking. The app chose them from the options the
 * model's status listed; Fast Mode stays off unless chosen.
 */
export function compileClaudeSelection(
  { model, effort, modelOptions = {} }: { model: string; effort?: string; modelOptions?: Record<string, unknown> }
) {
  const { thinking, ultracode, fastMode } = modelOptions;
  return {
    model,
    ...(claudeEfforts.includes(effort!) && { effort }),
    settings: {
      ...(typeof thinking === "boolean" && { alwaysThinkingEnabled: thinking }),
      fastMode: fastMode === true,
      ...(typeof ultracode === "boolean" && { ultracode }),
    },
  };
}
