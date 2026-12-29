import { phone } from "./connection";

// Read the gate's named SSE records over the same channel as the API calls.
// A failed stream lets Live re-open the watched thread on a fresh connection.
export class PeerEvents extends EventTarget {
  private controller = new AbortController();
  readyState: number = EventSource.CONNECTING;
  onopen?: () => void;
  onerror?: () => void;

  constructor(path: string) {
    super();
    void this.read(path).catch(() => {
      if (this.controller.signal.aborted) return;
      this.readyState = EventSource.CLOSED;
      this.onerror?.();
    });
  }

  close() {
    this.controller.abort();
    this.readyState = EventSource.CLOSED;
  }

  private async read(path: string) {
    const response = await phone.request(path, { signal: this.controller.signal });
    if (!response.ok || !response.body) throw new Error("Stream refused");
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    this.readyState = EventSource.OPEN;
    this.onopen?.();
    let buffer = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) throw new Error("Disconnected");
      buffer += value;
      let end: number;
      while ((end = buffer.indexOf("\n\n")) >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const name = /^event: (.*)$/m.exec(block)?.[1];
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (name && !this.controller.signal.aborted) this.dispatchEvent(new MessageEvent(name, { data }));
      }
    }
  }
}
