import { vi } from "vitest";
import type { AppUpdate, Outcome, UpdateRequest } from "../src/shared/protocol";
import { ThreadListView } from "../src/ui/ThreadList";
import { LanguageProvider } from "../src/ui/text";

const { send } = vi.hoisted(() => ({
  send: vi.fn<(input: { data: UpdateRequest }) => Promise<Outcome>>(),
}));
export { send };
vi.mock("@tanstack/react-router", () => ({ Link: () => null, useRouter: () => ({}) }));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (call: unknown) => call }));
vi.mock("../src/api", () => ({ updateApp: send, unpairDevice: vi.fn(), pushSettings: vi.fn() }));

export function Phone({ update, online }: { update?: AppUpdate; online: boolean }) {
  const session = { appName: "HiveVibe Code", paired: true, device: "iPhone", dev: false, japanese: true };
  return <LanguageProvider value={true}>
    <ThreadListView session={session} list={null} online={online} now={null} appUpdate={update} open="settings" />
  </LanguageProvider>;
}
