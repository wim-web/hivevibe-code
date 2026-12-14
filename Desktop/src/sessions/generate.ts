import type { GenerateTextInput, GeneratedText } from "./protocol";
import { WorkerTransport, type WorkerOptions } from "./transport";

const resultTypes = {
  generateCommitMessage: "commitMessage",
  generateReviewGuide: "reviewGuide",
  generatePullRequestContent: "pullRequestContent",
  generateThreadTitle: "threadTitle",
} as const;

export interface GenerateTextOptions extends WorkerOptions {
  cwd: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

type GeneratedFor<Kind extends GenerateTextInput["type"]> =
  Extract<GeneratedText, { type: (typeof resultTypes)[Kind] }>;

export function generateSessionText<Input extends GenerateTextInput>(
  options: GenerateTextOptions, command: Input,
): Promise<GeneratedFor<Input["type"]>>;
export async function generateSessionText(options: GenerateTextOptions, command: GenerateTextInput): Promise<GeneratedText> {
  options.signal?.throwIfAborted();
  let worker: WorkerTransport | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;
  try {
    return await new Promise<GeneratedText>((resolve, reject) => {
      abort = () => reject(options.signal?.reason ?? new Error("Text generation was cancelled."));
      options.signal?.addEventListener("abort", abort, { once: true });
      timer = setTimeout(() => reject(new Error("Text generation took too long.")), options.timeoutMs ?? 185_000);
      timer.unref();
      const wanted = resultTypes[command.type];
      worker = new WorkerTransport(options, options.cwd, command.config, undefined, (event) => {
        if (event.type === "fatal") reject(new Error(event.error));
        else if (event.type === wanted) resolve(event);
      }, reject);
      worker.send(command);
    });
  } finally {
    if (abort) options.signal?.removeEventListener("abort", abort);
    clearTimeout(timer);
    await worker?.close();
  }
}
