import { actionError } from "../ui/actionError";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { Button } from "../ui/button";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { CircleDot, GitMerge, GitPullRequest, GitPullRequestDraft, XCircle } from "lucide-react";
import { t } from "../i18n";
import { type GithubInvoke, type GithubKind, type GithubLocation, type GithubRequest, type GithubResponse, type GithubScope, type GithubState } from "./contract";

export type GithubNavigation = {
  openExternal: (url: string) => void | Promise<void>;
  openLocation: (location: GithubLocation) => void;
};

export function scopeKey(scope: GithubScope) {
  return "threadId" in scope ? "thread:" + scope.threadId : "project:" + scope.projectId;
}

type Resource<T> = { value?: T; error?: string; loading: boolean };
export function useResource<T>(key: string | undefined, load: () => Promise<T>): Resource<T> {
  const latest = useRef(load);
  latest.current = load;
  const [state, setState] = useState<{ key: string; value?: T; error?: string; loading: boolean }>();
  useEffect(() => {
    if (key === undefined) return;
    let active = true;
    setState({ key, loading: true });
    latest.current().then(
      (value) => { if (active) setState({ key, value, loading: false }); },
      (error: unknown) => { if (active) setState({ key, error: actionError(error), loading: false }); },
    );
    return () => { active = false; };
  }, [key]);
  return state && key === state.key ? state : { loading: key !== undefined };
}

export function useAction(refresh?: () => void) {
  const latest = useRef(refresh);
  latest.current = refresh;
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (action: () => Promise<void>, reload = true) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await action();
      if (reload) latest.current?.();
    } catch (error) {
      setError(actionError(error));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };
  return { busy, error, run, setError };
}

export async function githubResult<T extends GithubResponse["type"]>(
  invoke: GithubInvoke, request: GithubRequest, type: T,
): Promise<Extract<GithubResponse, { type: T }>> {
  const result = await invoke(request);
  if (result.type !== type) throw new Error(t("GitHub returned an unexpected response.", "GitHub の応答が予期した形式ではありません。"));
  return result as Extract<GithubResponse, { type: T }>;
}

export function useStored<T>(key: string, initial: T, parse: (value: unknown) => T) {
  const [value, setValue] = useState(() => {
    try {
      const data = localStorage.getItem(key);
      return data === null ? initial : parse(JSON.parse(data));
    } catch { return initial; }
  });
  return [value, (next: T) => {
    setValue(next);
    try {
      if (next === undefined) localStorage.removeItem(key);
      else localStorage.setItem(key, JSON.stringify(next));
    }
    catch { /* Private browsing and full storage still allow editing in this session. */ }
  }] as const;
}

export function GithubIconButton({children, title, ...props}: React.ComponentProps<typeof Button>) {
  const label = title ?? props["aria-label"];
  return <Tooltip>
    <TooltipTrigger render={<Button size="icon-xs" variant="ghost-muted" {...props} />}>{children}</TooltipTrigger>
    {label && <TooltipPopup>{label}</TooltipPopup>}
  </Tooltip>;
}

export function StateIcon({ kind, state, draft }: { kind: GithubKind; state: GithubState; draft?: boolean }) {
  const Glyph = kind === "issue" ? state === "open" ? CircleDot : XCircle
    : state === "merged" ? GitMerge : draft && state === "open" ? GitPullRequestDraft : GitPullRequest;
  return <Glyph className={`gh-state-icon gh-state-${draft && state === "open" ? "draft" : state}`} size={16} aria-hidden />;
}

export function stateName(state: GithubState | "all" | "draft", draft?: boolean) {
  if (draft && state === "open") return t("Draft", "下書き");
  switch (state) {
    case "open": return t("Open", "オープン");
    case "closed": return t("Closed", "クローズ済み");
    case "merged": return t("Merged", "マージ済み");
    case "draft": return t("Draft", "下書き");
    case "all": return t("All", "すべて");
  }
}

export function Notice({ children, error, retry }: { children?: ReactNode; error?: string; retry?: () => void }) {
  return <div className={`gh-notice${error ? " gh-error" : ""}`} role={error ? "alert" : "status"}>
    <span>{error ?? children}</span>
    {retry && <Button size="xs" variant="outline" type="button" onClick={retry}>{t("Retry", "再試行")}</Button>}
  </div>;
}

export function LabelChips({ labels }: { labels: string[] }) {
  return labels.length > 0 ? <span className="gh-labels">{labels.map((label, index) =>
    <span className="gh-chip" key={label + index}>{label}</span>)}</span> : null;
}

export { GithubMarkdown } from "./GithubMarkdown";

export function formatDate(value: string | undefined) {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? null : <time dateTime={value} title={date.toLocaleString()}>{date.toLocaleDateString()}</time>;
}

const relativeUnits: [Intl.RelativeTimeFormatUnit, number][] = [
  ["year", 31_536_000_000], ["month", 2_592_000_000], ["week", 604_800_000], ["day", 86_400_000], ["hour", 3_600_000], ["minute", 60_000],
];
export function relativeTime(value: string | undefined, now = Date.now()) {
  const time = value ? Date.parse(value) : Number.NaN;
  if (Number.isNaN(time)) return;
  const elapsed = time - now;
  const [unit, size] = relativeUnits.find(([, size]) => Math.abs(elapsed) >= size) ?? ["minute", 60_000];
  if (Math.abs(elapsed) < 60_000) return t("now", "たった今");
  return new Intl.RelativeTimeFormat(t("en", "ja"), { numeric: "always", style: "short" }).format(Math.trunc(elapsed / size), unit);
}

export function RelativeTime({ value, className }: { value: string | undefined; className?: string }) {
  const text = relativeTime(value);
  return text && value ? <time className={className} dateTime={value} title={new Date(value).toLocaleString(t("en", "ja"))}>{text}</time> : null;
}

export async function findGithubPullRequests(invoke: GithubInvoke, scope: GithubScope, query: string) {
  const text = query.trim();
  if (/^#?[1-9][0-9]*$/.test(text)) {
    const number = Number(text.replace(/^#/, ""));
    if (!Number.isSafeInteger(number) || number > 2_147_483_647) return [];
    const result = await githubResult(invoke, { op: "detail", scope, target: number, kind: "pullRequest" }, "detail");
    const { detail } = result;
    return [{ number: detail.ref.number, title: detail.title, url: detail.ref.url, state: stateName(detail.state), isDraft: detail.draft }];
  }
  const result = await githubResult(invoke, { op: "list", scope, state: text ? "all" : "open", kind: "pullRequest", order: "updated", query: text.slice(0, 200), limit: 14 }, "list");
  return result.items.map((item) => ({
    number: item.ref.number, title: item.title, url: item.ref.url, state: stateName(item.state), isDraft: item.draft,
  }));
}
