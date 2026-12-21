import { vi } from "vitest";
import type { Outcome, RemoteArrangement, ThreadList } from "../src/shared/protocol";
import { ThreadListView } from "../src/ui/ThreadList";
import { LanguageProvider } from "../src/ui/text";

// The paired page's list in the desktop jsdom suite, on what the Mac sends.
const { arrange } = vi.hoisted(() => ({ arrange: vi.fn<(request: RemoteArrangement) => Promise<Outcome>>() }));
export { arrange };
vi.mock("@tanstack/react-router", () => ({
  Link: ({ children, className, onClick, onContextMenu }: React.ComponentProps<"a">) =>
    <a className={className} onClick={onClick} onContextMenu={onContextMenu}>{children}</a>,
  useRouter: () => ({ navigate: vi.fn() }),
}));
vi.mock("@tanstack/react-start", () => ({ useServerFn: (call: unknown) => call }));
vi.mock("../src/api", () => ({ unpairDevice: vi.fn(), pushSettings: vi.fn() }));

const session = { appName: "HiveVibe Code", paired: true, device: "iPhone", dev: false, japanese: true };

export function Phone({ list }: { list: ThreadList }) {
  return <LanguageProvider value={true}>
    <ThreadListView session={session} list={list} online now={0}
      actions={{ run: vi.fn(), snoozes: vi.fn(), snooze: vi.fn(), arrange }} />
  </LanguageProvider>;
}
