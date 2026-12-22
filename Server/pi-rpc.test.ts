import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as pause } from "node:timers/promises";
import { startPiRpc } from "./pi-rpc.ts";
import type { PiEvent, PiRpc } from "./pi-rpc.ts";

const fixture = String.raw`#!/usr/bin/env node
import { spawn } from "node:child_process";
import { Socket } from "node:net";

const bridge = new Socket({ fd: 3 });
const reply = (command, data) => process.stdout.write(JSON.stringify({
  id: command.id, type: "response", command: command.type, success: true, data,
}) + "\n");
function read(stream, receive) {
  let buffer = "";
  stream.setEncoding("utf8").on("data", text => {
    buffer += text;
    const messages = buffer.split("\n");
    buffer = messages.pop();
    for (const message of messages) receive(JSON.parse(message));
  });
}

read(bridge, data => bridge.write(JSON.stringify({ type: "bridge_reply", data }) + "\n"));
read(process.stdin, command => {
  switch (command.type) {
    case "state":
      reply(command, {
        args: process.argv.slice(2),
        cwd: process.cwd(),
        home: process.env.PI_CODING_AGENT_DIR,
        offline: process.env.PI_OFFLINE,
        telemetry: process.env.PI_TELEMETRY,
        privateEnv: Object.keys(process.env).filter(key =>
          /^HVC_|^TNCODE_|^(NODE_OPTIONS|ELECTRON_RUN_AS_NODE)$/.test(key)),
      });
      break;
    case "framing": {
      const event = Buffer.from(JSON.stringify({ type: "update", text: "one\u2028two\u2029three\rfour\n🎉" }) + "\r\n");
      process.stdout.write(event.subarray(0, event.length - 4));
      setTimeout(() => {
        process.stdout.write(event.subarray(event.length - 4));
        reply(command, command.text);
      }, 20);
      break;
    }
    case "ui":
      process.stdout.write('{"type":"extension_ui_request","id":"question","method":"confirm"}\n');
      reply(command);
      break;
    case "extension_ui_response":
      process.stdout.write(JSON.stringify({ type: "ui_reply", response: command }) + "\n");
      break;
    case "reject":
      process.stderr.write("POTENTIALLY SENSITIVE STDERR");
      process.stdout.write(JSON.stringify({
        id: command.id, type: "response", command: command.type, success: false, error: "Model unavailable.",
      }) + "\n");
      break;
    case "delay":
      setTimeout(() => reply(command, command.value), command.ms);
      break;
    case "invalid":
      process.stdout.write("{POTENTIALLY SENSITIVE STDOUT}\n");
      break;
    case "incomplete":
      process.stdout.write('{"type":"update"}', () => process.exit(1));
      break;
    case "child": {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      reply(command, child.pid);
      break;
    }
    case "exit":
      process.stderr.write("POTENTIALLY SENSITIVE STDERR", () => process.exit(2));
      break;
  }
});
process.stdin.on("end", () => bridge.destroy());
`;

function fakePi(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hvc-pi-rpc-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace");
  mkdirSync(cwd);
  const binary = join(root, "pi.mjs");
  writeFileSync(binary, fixture, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    HOME: root, PATH: cwd, MISE_DATA_DIR: join(root, "mise"),
    HVC_PI_BINARY: binary, HVC_PI_HOME: "private", HVC_LOGIN_DIR: "private", TNCODE_PRIVATE: "private",
    NODE_OPTIONS: "--require=hvc-must-not-run-this-file", ELECTRON_RUN_AS_NODE: "1",
    PI_CODING_AGENT_DIR: join(root, "agent"), PI_OFFLINE: "1", PI_TELEMETRY: "0",
  };
  // An untrusted workspace executable cannot supply the npm CLI's Node interpreter.
  writeFileSync(join(cwd, "node"), "#!/bin/sh\nexit 93\n", { mode: 0o700 });
  return { env, root, cwd, binary };
}

function connect(t: TestContext) {
  const { env, cwd } = fakePi(t);
  const events: PiEvent[] = [];
  const exits: Error[] = [];
  const bridges: PiEvent[] = [];
  let uiReply!: (event: PiEvent) => void;
  let bridgeReply!: (event: PiEvent) => void;
  const ui = new Promise<PiEvent>((resolve) => { uiReply = resolve; });
  const extension = new Promise<PiEvent>((resolve) => { bridgeReply = resolve; });
  const rpc: PiRpc = startPiRpc({
    cwd, env, args: ["--model", "test"],
    onExit: (error) => exits.push(error),
    onEvent(event) {
      events.push(event);
      if (event.type === "extension_ui_request") rpc.extensionResponse(event.id, { confirmed: true, type: "wrong", id: "wrong" });
      if (event.type === "ui_reply") uiReply(event);
    },
    onBridge(event) {
      bridges.push(event);
      bridgeReply(event);
    },
  });
  t.after(() => rpc.close());
  return { rpc, env, cwd, events, exits, bridges, ui, extension };
}

test("Pi RPC uses LF records and keeps extension messages on the correct channel", async (t) => {
  const { rpc, env, cwd, events, exits, bridges, ui, extension } = connect(t);
  assert.deepEqual(await rpc.request({ type: "state" }), {
    args: ["--mode", "rpc", "--model", "test"], cwd,
    home: env.PI_CODING_AGENT_DIR, offline: "1", telemetry: "0", privateEnv: [],
  });
  const text = "one\u2028two\u2029three\rfour\n🎉";
  assert.equal(await rpc.request({ type: "framing", text }), text);
  await rpc.request({ type: "ui" });
  assert.deepEqual(await ui, {
    type: "ui_reply", response: { type: "extension_ui_response", id: "question", confirmed: true },
  });
  rpc.bridge({ type: "ping", text });
  assert.deepEqual(await extension, { type: "bridge_reply", data: { type: "ping", text } });
  assert.deepEqual(events.map((event) => event.type), ["update", "extension_ui_request", "ui_reply"]);
  assert.equal(events[0].text, text);
  assert.equal(bridges.length, 1);
  await Promise.all([rpc.close(), rpc.close()]);
  assert.deepEqual(exits, []);
});

test("Pi RPC correlates replies, rejects failed requests, and drops late replies", async (t) => {
  const { rpc, events } = connect(t);
  const first = rpc.request({ type: "delay", value: "first", ms: 65 }, 0);
  const second = rpc.request({ type: "delay", value: "second", ms: 5 });
  assert.equal(await second, "second");
  await assert.rejects(rpc.request({ type: "reject" }), { code: "rpc_error", message: "Model unavailable." });
  await assert.rejects(rpc.request({ type: "delay", value: "late", ms: 40 }, 5), { code: "timeout" });
  assert.equal(await first, "first");
  assert.equal(await rpc.request({ type: "delay", value: "next", ms: 50 }), "next");
  assert.deepEqual(events, []);
});

test("Pi RPC rejects pending requests when closed by its caller", async (t) => {
  const { rpc, exits } = connect(t);
  await rpc.request({ type: "state" });
  const pending = assert.rejects(rpc.request({ type: "never" }, 0), { code: "closed" });
  await rpc.close();
  await pending;
  await assert.rejects(rpc.request({ type: "state" }), { code: "closed" });
  assert.deepEqual(exits, []);
});

test("Pi RPC refuses invalid executable overrides", (t) => {
  const { env, root, cwd, binary } = fakePi(t);
  const options = { cwd, env, args: [], onEvent() {}, onExit() {} };
  assert.throws(() => startPiRpc({ ...options, env: { ...env, HVC_PI_BINARY: "pi" } }),
    { code: "invalid_executable", message: "HVC_PI_BINARY must be an absolute path to the Pi CLI." });
  assert.throws(() => startPiRpc({ ...options, env: { ...env, HVC_PI_BINARY: join(root, "missing") } }),
    { code: "invalid_executable", message: "The configured Pi CLI executable is unavailable." });
  const insideWorkspace = join(cwd, "pi");
  copyFileSync(binary, insideWorkspace);
  assert.throws(() => startPiRpc({ ...options, env: { ...env, HVC_PI_BINARY: insideWorkspace } }),
    { code: "invalid_executable" });
});

test("Pi RPC reports an asynchronous launch failure", async (t) => {
  const { env, root } = fakePi(t);
  const exits: Error[] = [];
  const rpc = startPiRpc({
    env, cwd: join(root, "missing"), args: [],
    onEvent() {},
    onExit: (error) => exits.push(error),
  });
  t.after(() => rpc.close());
  await assert.rejects(rpc.request({ type: "state" }), { code: "unavailable", message: "Could not start Pi CLI." });
  await rpc.close();
  assert.equal(exits.length, 1);
});

test("Pi RPC rejects pending requests after malformed or incomplete frames without including their text", async (t) => {
  for (const type of ["invalid", "incomplete"]) {
    await t.test(type, async (t) => {
      const { rpc, events, exits } = connect(t);
      await assert.rejects(rpc.request({ type }, 0), { code: "protocol_error", message: "Pi CLI sent invalid JSONL." });
      await rpc.close();
      assert.equal(exits.length, 1);
      assert.deepEqual(events, []);
    });
  }
});

test("Pi RPC ends its process group when the CLI dies", async (t) => {
  const { rpc, exits } = connect(t);
  const pid = await rpc.request<number>({ type: "child" });
  assert.ok(pid > 0);
  assert.doesNotThrow(() => process.kill(pid, 0));
  await assert.rejects(rpc.request({ type: "exit" }, 0), { code: "unavailable", message: "Pi CLI disconnected." });
  await rpc.close();
  assert.equal(exits.length, 1);
  for (let i = 0; i < 100; i++) {
    try { process.kill(pid, 0); }
    catch (error) {
      assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
      return;
    }
    await pause(20);
  }
  assert.fail("Pi left a process running after it exited.");
});
