import { type Reply, validRequest } from "./protocol";
import { perform, type Security } from "./security";

// The XPC host verifies each sender before delivering a message to this session.
export function connect(api: Security) {
  let greeted = false;
  return (input: string): Reply => {
    if (input === "hello") {
      greeted = true;
      return { status: 0 };
    }
    if (greeted) {
      try {
        const request: unknown = JSON.parse(input);
        if (validRequest(request)) return perform(api, request);
      } catch { /* Reject malformed requests without logging their contents. */ }
    }
    return { status: -50 };
  };
}
