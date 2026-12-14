import { notFound, type Reply, type Request } from "./protocol";

// The system JavaScriptCore context exposes just these Security.framework calls.
export interface Security {
  copyMatching(service: string, account: string): Reply;
  update(service: string, account: string, value: string): number;
  add(service: string, account: string, value: string): number;
  remove(service: string, account: string): number;
}

export function perform(api: Security, request: Request): Reply {
  const { service, account } = request;
  switch (request.op) {
    case "get": return api.copyMatching(service, account);
    case "set": {
      const status = api.update(service, account, request.value);
      return { status: status === notFound ? api.add(service, account, request.value) : status };
    }
    case "remove": {
      const status = api.remove(service, account);
      return { status: status === notFound ? 0 : status };
    }
  }
}
