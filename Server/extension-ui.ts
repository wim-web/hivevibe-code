import { randomUUID } from "node:crypto";
import type { ExtensionUIContext, ExtensionUIDialogOptions } from "@earendil-works/pi-coding-agent";
import type { AnswerReply, QuestionScope, Redact } from "./agent-questions.ts";
import type { WorkerEvent } from "./worker-output.ts";

type DialogMethod = "select" | "confirm" | "input" | "editor";

interface DialogRequest {
  title?: unknown;
  message?: unknown;
  placeholder?: unknown;
  options?: unknown[];
  prefill?: unknown;
}

interface ExtensionChoice {
  label: string;
  description: string;
  value: string;
}

export interface ExtensionQuestion {
  header: string;
  prompt: string;
  options: ExtensionChoice[];
}

interface DialogResponse {
  status?: string;
  confirmed?: boolean;
  value?: string;
}

interface PendingDialog {
  method: DialogMethod;
  scope: QuestionScope;
  resolve(value: unknown): void;
  signal?: AbortSignal;
  parse(response?: DialogResponse): unknown;
  abort(): void;
  question?: ExtensionQuestion;
  timer?: ReturnType<typeof setTimeout>;
}

// The strings the app translates when it shows an extension's question (T3 Code's piQuestion).
export const extensionText = {
  question: "Question",
  emptyValue: "Empty value",
  submitEmpty: "Submit empty value",
  submitEmptyDetail: "Send an empty string to the extension.",
};

const maxField = 4000;
const field = (redact: Redact, value: unknown) => typeof value === "string" ? redact(value).slice(0, maxField) : undefined;
const filled = (value: string | undefined) => value !== undefined && value.trim().length > 0;

/** T3 Code's piQuestion: Pi's select and editor dialogs carry only a title, so it becomes the question. */
export function extensionQuestion(
  method: string,
  { title, message, placeholder, options }: DialogRequest,
  redact: Redact
): ExtensionQuestion {
  const detail = [field(redact, message), field(redact, placeholder)].find(filled);
  const heading = filled(field(redact, title)) ? field(redact, title)! : extensionText.question;
  const choices = method === "select"
    ? (Array.isArray(options) ? options : []).filter((option) => typeof option === "string").slice(0, 50)
      .map((option) => {
        const label = field(redact, option) || extensionText.emptyValue;
        return { label: label.slice(0, 160), description: label.slice(0, 500), value: option };
      })
    : method === "editor" ? [] : [{
      label: extensionText.submitEmpty, description: extensionText.submitEmptyDetail, value: "",
    }];
  return {
    header: (detail === undefined ? extensionText.question : heading).slice(0, 120),
    prompt: detail ?? heading,
    options: choices,
  };
}

/**
 * The ui context Pi hands extensions. Like Pi's RPC mode, dialogs go to the host: a confirm is an approval card
 * and select, input and editor are question cards. Notices and status text are fire and forget.
 */
export function createExtensionUI(
  { threadID, currentTurn, emit, redact }: {
    threadID: string;
    currentTurn: () => string | undefined;
    emit: (event: WorkerEvent) => void;
    redact: Redact;
  }
) {
  const pending = new Map<string, PendingDialog>();

  function settle(requestID: string, response?: DialogResponse) {
    const request = pending.get(requestID);
    if (!request) return;
    pending.delete(requestID);
    clearTimeout(request.timer);
    request.signal?.removeEventListener("abort", request.abort);
    if (request.method === "confirm") {
      emit({ type: "toolApprovalEnded", requestID });
    } else {
      emit({ type: "agentQuestionEnded", scope: request.scope, status: response?.status ?? "cancelled" });
    }
    request.resolve(request.parse(response));
  }

  function dialog<T>(
    method: DialogMethod,
    request: DialogRequest,
    fallback: T,
    parse: (response: DialogResponse) => T,
    opts?: ExtensionUIDialogOptions
  ): Promise<T> {
    const turnID = currentTurn();
    // The app shows dialogs only in a running turn, where it can also stop the turn.
    if (!turnID || opts?.signal?.aborted) return Promise.resolve(fallback);
    const requestID = randomUUID().toUpperCase();
    const scope = { threadID, turnID, requestID };
    return new Promise<T>((resolve) => {
      const entry: PendingDialog = {
        method, scope, resolve, signal: opts?.signal,
        parse: (response?: DialogResponse) => response === undefined ? fallback : parse(response),
        abort: () => settle(requestID),
      };
      if (method !== "confirm") entry.question = extensionQuestion(method, request, redact);
      pending.set(requestID, entry);
      opts?.signal?.addEventListener("abort", entry.abort, { once: true });
      // Pi treats zero as no timeout.
      if (typeof opts?.timeout === "number" && opts.timeout > 0) {
        entry.timer = setTimeout(() => settle(requestID), opts.timeout);
      }
      if (method === "confirm") {
        emit({
          type: "toolApproval", threadID, turnID, requestID, tool: "extension",
          title: field(redact, request.title) ?? "", details: field(redact, request.message) ?? "",
        });
      } else {
        const { header, prompt, options } = entry.question!;
        emit({
          type: "agentQuestion", scope, source: "extension",
          questions: [{
            id: "1", header, prompt, multiSelect: false,
            options: options.map(({ label, description }) => ({ label, description })),
          }],
        });
      }
    });
  }

  const value = (response: DialogResponse) => response.value;

  const uiContext = {
    select: (title: string, options: string[], opts?: ExtensionUIDialogOptions) => dialog("select", { title, options }, undefined, value, opts),
    confirm: (title: string, message: string, opts?: ExtensionUIDialogOptions) => dialog("confirm", { title, message }, false, (r: DialogResponse) => r.confirmed === true, opts),
    input: (title: string, placeholder?: string, opts?: ExtensionUIDialogOptions) => dialog("input", { title, placeholder }, undefined, value, opts),
    editor: (title, prefill) => dialog("editor", { title, prefill }, undefined, value),
    notify(message, type) {
      const text = field(redact, message);
      if (!currentTurn() || !filled(text)) return;
      emit({ type: "notice", level: type === "warning" || type === "error" ? type : "info", text });
    },
    setStatus(key, text) {
      if (typeof key !== "string") return;
      emit({ type: "extensionStatus", key, text: filled(field(redact, text)) ? field(redact, text) : null });
    },
    onTerminalInput: () => () => {},
    setWorkingMessage() {},
    setWorkingVisible() {},
    setWorkingIndicator() {},
    setHiddenThinkingLabel() {},
    setWidget() {},
    setFooter() {},
    setHeader() {},
    setTitle() {},
    custom: async <T>() => undefined as T,
    pasteToEditor() {},
    setEditorText() {},
    getEditorText: () => "",
    addAutocompleteProvider() {},
    setEditorComponent() {},
    getEditorComponent: () => undefined,
    getAllThemes: () => [],
    getTheme: () => undefined,
    setTheme: () => ({ success: false, error: "Themes are not available in HiveVibe Code." }),
    getToolsExpanded: () => false,
    setToolsExpanded() {},
  } satisfies Omit<ExtensionUIContext, "theme">;

  return {
    uiContext,

    /** Answers an extension's confirm. Returns false for a request that is not an extension's. */
    respondApproval(
      { threadID: thread, turnID, requestID, decision }:
        { threadID?: string; turnID?: string; requestID: string; decision?: string }
    ) {
      const request = pending.get(requestID);
      if (request?.method !== "confirm") return false;
      if (thread === threadID && turnID === request.scope.turnID && currentTurn() === turnID &&
          (decision === "approve" || decision === "decline")) {
        settle(requestID, { confirmed: decision === "approve", status: "answered" });
      }
      return true;
    },

    /** Answers an extension's question. Returns false for a request that is not an extension's. */
    respondQuestion({ scope, decision, answers }: { scope: QuestionScope; decision?: string; answers?: AnswerReply[] }) {
      const request = pending.get(scope?.requestID);
      if (!request || request.method === "confirm") return false;
      if (scope.threadID !== threadID || scope.turnID !== request.scope.turnID || currentTurn() !== scope.turnID) return true;
      if (decision === "decline") {
        settle(scope.requestID, { status: "declined" });
        return true;
      }
      const answer = decision === "answer" && Array.isArray(answers) && answers.length === 1 ? answers[0] : undefined;
      let chosen: string | undefined;
      if (answer?.questionID === "1" && answer.kind === "text" && typeof answer.text === "string" &&
          answer.text.trim() && answer.text.length <= maxField) {
        chosen = answer.text.trim();
      } else if (answer?.questionID === "1" && answer.kind === "options" && Array.isArray(answer.selected) &&
                 answer.selected.length === 1 && Number.isInteger(answer.selected[0])) {
        chosen = request.question!.options[answer.selected[0]]?.value;
      }
      if (chosen === undefined) {
        emit({ type: "agentQuestionRejected", scope: request.scope });
      } else {
        settle(scope.requestID, { value: chosen, status: "answered" });
      }
      return true;
    },

    cancel() {
      for (const requestID of [...pending.keys()]) settle(requestID);
    },
  };
}
