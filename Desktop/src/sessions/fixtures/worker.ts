import { randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { createInterface } from "node:readline";

/** What the app sends: every field any command of this fake reads. */
interface Command {
  type: string; threadID: string; turnID: string; requestID: string; text: string; queuedID?: string; submissionID?: string;
  skipCompaction?: boolean; config: { model: string }; exists?: boolean; key?: string; decision: string; scope: Scope;
  files: string[]; answers?: { text: string }[]; error?: string; resultJSON: string; messages: string[];
}
interface Scope { threadID: string | undefined; turnID: string; requestID: string }
interface Message { id: string; role: string; text: string; queuedID?: string; submissionID?: string }

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const emit = (event: object) => process.stdout.write(JSON.stringify(event) + "\n");
const commands = [
  { name: "compact", source: "builtin" },
  { name: "unrecognized", source: "future-kind" },
];
let threadID: string | undefined;
let active: Command | undefined;
let messages: Message[] = [];
let scope: Scope | undefined;
let toolScope: Scope | undefined;

function ready() {
  emit({ type: "ready", messages, commands, supportsImages: true });
}

function finish(text: string, metadata: object = {}) {
  messages = [...messages, { id: randomUUID(), role: "assistant", text, ...metadata }];
  emit({ type: "finished", turnID: active!.turnID, messages });
  active = undefined;
}

input.on("line", (line) => {
  const command: Command = JSON.parse(line);
  switch (command.type) {
    case "open":
      threadID = command.threadID;
      if (threadID !== process.env.T3CODE_THREAD_ID) {
        emit({ type: "fatal", error: "Incorrect worker thread environment" });
      } else if (command.config.model === "credentials") {
        emit({ type: "credential", requestID: "1", operation: "exists" });
      } else {
        ready();
      }
      break;
    case "credentialResult":
      if (command.requestID === "1" && command.exists === true) {
        emit({ type: "credential", requestID: "2", operation: "read" });
      } else if (command.requestID === "2" && command.key === "fixture-key") {
        ready();
      } else {
        emit({ type: "fatal", error: "Credential unavailable" });
      }
      break;
    case "prompt": {
      active = command;
      const { turnID, text } = command;
      const user = { id: randomUUID(), role: "user", text, queuedID: command.queuedID, submissionID: command.submissionID };
      messages = [...messages, user];
      emit({ type: "history", messages });
      emit({ type: "inputMode", turnID: randomUUID(), mode: "compacting" });
      emit({ type: "finished", turnID: randomUUID(), messages: [] });
      emit({ type: "inputMode", turnID, mode: text === "compact-wait" ? "compacting" : "steer" });
      scope = { threadID, turnID, requestID: randomUUID() };
      if (text === "crash") return process.exit(9);
      if (text === "compact-wait" || text === "reject-steer") return;
      if (text === "serve") {
        emit({ type: "activity", text: "starting server" });
        messages.push({ id: randomUUID(), role: "assistant", text: "Server started." });
        emit({ type: "history", messages });
        emit({ type: "inputMode", turnID, mode: "background" });
        return;
      }
      if (text === "reading") {
        emit({ type: "contextWindow", model: command.text, tokens: 100000 });
        emit({ type: "contextUsage", usage: { usedTokens: 2410, maxTokens: 100000 } });
      }
      if (text === "inspect" && command.skipCompaction) return finish("skipped");
      if (text === "approvals") {
        emit({ type: "toolApproval", ...scope, threadID: randomUUID(), tool: "write", details: "wrong thread" });
        emit({ type: "toolApproval", ...scope, requestID: "fixture-approval", tool: "write", details: "actual tool" });
      } else if (text === "questions") {
        const questions = [{ id: "1", header: "Color", prompt: "Pick a color", options: [], multiSelect: false }];
        emit({ type: "agentQuestion", scope: { ...scope, turnID: randomUUID() }, questions });
        emit({ type: "agentQuestion", scope, questions });
      } else if (text === "secret") {
        emit({ type: "agentQuestion", scope, secret: {
          label: "Sign in", reason: "Fixture sign-in", url: "https://example.test/setup",
          fields: [{ name: "user", label: "User", secret: false }, { name: "token", label: "Token" }],
        } });
      } else if (text === "tool" || text === "cancel-tool") {
        toolScope = { ...scope, requestID: randomUUID() };
        emit({ type: "pullRequestTool", ...toolScope, turnID: randomUUID(), name: "pull_request_read", argumentsJSON: "{}" });
        emit({ type: "pullRequestTool", ...toolScope, name: "pull_request_read", argumentsJSON: '{"number":42}' });
        if (text === "cancel-tool") {
          setTimeout(() => {
            if (!active || active.turnID !== turnID) return;
            emit({ type: "pullRequestToolCancelled", ...toolScope });
            finish("tool cancelled");
          }, 50);
        }
      } else if (text === "wait" || text === "ignore stop") {
        const partial = Buffer.from(JSON.stringify({ type: "partial", text: "🐈 cumulative" }) + "\n");
        process.stdout.write("unrelated child diagnostic\n");
        process.stdout.write(partial.subarray(0, partial.indexOf(0xf0) + 2));
        process.stdout.write(partial.subarray(partial.indexOf(0xf0) + 2));
        emit({ type: "activity", text: "waiting" });
      } else {
        finish("reply " + text);
      }
      break;
    }
    case "toolApprovalResult":
      if (command.requestID === "fixture-approval" && command.threadID === threadID && command.turnID === active!.turnID) {
        finish(command.decision);
      }
      break;
    case "agentQuestionResult":
      if (command.scope.requestID !== scope!.requestID || command.scope.threadID !== threadID || command.scope.turnID !== active!.turnID) return;
      if (command.decision === "save") {
        const contentsAreCorrect = command.files.length === 2 &&
          command.files.every((path, index) =>
            statSync(path).mode % 0o1000 === 0o600 &&
            readFileSync(path, "utf8") === ["fixture-user", "fixture-secret"][index]);
        emit({ type: "agentQuestionEnded", scope, status: "answered" });
        finish(contentsAreCorrect ? "the two files were available" : "invalid secret files");
      } else if (command.answers?.[0]?.text === "invalid") {
        emit({ type: "agentQuestionRejected", scope });
      } else {
        emit({ type: "agentQuestionEnded", scope, status: command.decision === "decline" ? "declined" : "answered" });
        finish(command.answers?.[0]?.text ?? "declined");
      }
      break;
    case "pullRequestToolResult":
      if (command.requestID === toolScope!.requestID && active?.text === "tool") {
        finish(command.error ?? JSON.parse(command.resultJSON).title);
      }
      break;
    case "skipCompaction":
      if (command.turnID === active?.turnID && active.text === "compact-wait") {
        emit({ type: "compactionSkipped", queuedID: command.queuedID, turnID: command.turnID });
        finish("compaction ended");
      }
      break;
    case "steer":
      if (command.turnID !== active?.turnID) return;
      if (command.text === "hold until stopped") {
        emit({ type: "steerAccepted", queuedID: command.queuedID, turnID: command.turnID });
        return;
      }
      if (command.text === "reject only this") {
        emit({ type: "queueRejected", queuedID: command.queuedID, turnID: command.turnID });
        return;
      }
      if (active.text === "reject-steer") {
        emit({ type: "queueRejected", queuedID: command.queuedID, turnID: command.turnID, error: "The phase changed" });
        return finish("first done");
      }
      messages = [...messages, { id: randomUUID(), role: "user", text: command.text, queuedID: command.queuedID }];
      emit({ type: "history", messages });
      if (active.text === "serve") {
        emit({ type: "inputMode", turnID: active.turnID, mode: "steer" });
        if (command.text === "stop") return finish("Server stopped.");
        messages.push({ id: randomUUID(), role: "assistant", text: "reply " + command.text });
        emit({ type: "history", messages });
        emit({ type: "inputMode", turnID: active.turnID, mode: "background" });
      }
      break;
    case "cancel":
      if (command.turnID === active?.turnID && active.text !== "ignore stop") {
        finish("🐈 cumulative", { incompleteReply: "interrupted" });
      }
      break;
    case "generateThreadTitle":
      if (command.messages[0] !== "wait") emit({ type: "threadTitle", text: "Fixture title" });
      break;
  }
});
