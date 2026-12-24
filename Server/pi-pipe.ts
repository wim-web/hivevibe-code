import { createReadStream, createWriteStream } from "node:fs";
import { Socket } from "node:net";

// The CLI owns fd 3. Standalone Pi's Bun can report an inherited Socket as closed.
export function piPipe() {
  if (process.versions.bun) {
    const options = { fd: 3, autoClose: false };
    return { input: createReadStream("", options), output: createWriteStream("", options) };
  }
  const socket = new Socket({ fd: 3, readable: true, writable: true });
  return { input: socket, output: socket };
}
