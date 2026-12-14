import { stripVTControlCharacters } from "node:util";

// What a failed turn or a program that exited tells the user, in T3 Code's words (provider-core's failure.ts).

/**
 * The longest an agent may go on retrying, or wait for an answer that never starts, before the turn fails (T3 Code's
 * PROVIDER_RETRY_BUDGET_MS). Codex counts the whole retry window; Claude counts silence since the latest attempt.
 */
export const retryBudgetMs = 10 * 60_000;

/** A budget in words: "10 minutes". */
export function minutes(ms: number) {
  const count = Math.max(1, Math.round(ms / 60_000));
  return `${count} ${count === 1 ? "minute" : "minutes"}`;
}

// Gateways answer an oversized body with a 413 page; sending the same history again fails the same way.
const requestTooLargeStatus = /^\s*(?:(?:API Error|Error|HTTP|status)(?:\s*:)?\s*)?413\b/i;
const requestTooLargeReason = /\b(?:Request Entity|Payload|Content) Too Large\b/;
const requestTooLarge = "This thread's request is too large for the provider (HTTP 413), so retrying fails the same " +
  "way. Start a fresh session with /clear, or continue in a new thread.";

// macOS privacy protection (TCC) refuses a program the thread's folder with EPERM.
const permissionDenied = /\bEPERM\b|Operation not permitted/;
const permissionGuidance = "macOS denied it access to a file or folder. Allow HiveVibe Code under System Settings > " +
  "Privacy & Security > Files and Folders, or move the project out of Desktop, Documents or Downloads, then send " +
  "the message again.";

/** A turn's error as the thread shows it: what to do about a 413, which reads the same however often it is sent. */
export function turnFailure<T>(message: T): T | string {
  if (typeof message !== "string") return message;
  return requestTooLargeStatus.test(message) || requestTooLargeReason.test(message) ? requestTooLarge : message;
}

/** What to do when macOS denied the program a file, when its output says so; empty otherwise. */
export function deniedAccessHelp(output: unknown) {
  return typeof output === "string" && permissionDenied.test(output) ? permissionGuidance : "";
}

/**
 * What a program that ended on its own left on stderr, for the message that says it ended: its last line, and what to
 * do when macOS denied it a file. Empty when it said nothing.
 */
export function exitDetail(output: unknown) {
  if (typeof output !== "string") return "";
  const line = stripVTControlCharacters(output).trim().split("\n").at(-1)?.trim().slice(0, 300) ?? "";
  return [line && `Its last output: ${line}`, deniedAccessHelp(output)].filter(Boolean).join(" ");
}

/** Keeps the end of what a program writes to stderr. `read()` is the text so far. */
export function outputTail(limit = 4000) {
  let text = "";
  return {
    add(chunk: string | Buffer) { text = (text + chunk).slice(-limit); },
    read: () => text,
  };
}
