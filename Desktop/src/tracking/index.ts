import { existsSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { effectiveModel, isCodexCloud, locate, newID, now, selected, workingDirectory, type Conversation, type Project, type Snapshot } from "../domain";
import { parseGithubLocation, type GithubDetail, type GithubItemRef, type GithubObservation as Observation, type GithubLink, type GithubLinks, type GithubLinkSnapshot } from "../github/contract";
import { pullRequestSnapshot } from "../github/checks";
import { GithubCLI } from "../github/cli";
import { readDetail } from "../github/read";
import type { GithubService, GithubServiceOptions } from "../github/service";
import { readStack, stackLayers } from "../github/write";
import type { WorkspaceState } from "../main/state";
import type { Turns } from "../main/turns";
import { setShelf } from "../remote/threadRows";
import { readBranchPullRequest } from "./branch";
import { createGuideStore, generateGuide, type GuideWriter } from "./guide";
import { automaticSettlement, canSettle, isTerminal, ownsBranchPullRequest, sameStatus, shouldSettle } from "./status";
import { advanceWatch, makeWatchCursor, readWatchSnapshot, wakePrompt } from "./watch";

const refreshInterval = 45_000;
type TrackedThread = { project: Project; thread: Conversation };
type Github = Pick<GithubService, "context" | "trackPullRequest">;
type ReadStatus = { checkedAt: number; snapshot?: GithubLinkSnapshot; failed: boolean };

function linksOf(thread: Conversation): GithubLinks {
  return {
    pullRequests: thread.linkedPullRequests ?? [], issues: thread.linkedIssues ?? [],
    watches: thread.pullRequestWatches, dismissed: thread.dismissedPullRequests, wakes: thread.pullRequestWakes,
  };
}

function sameRegistration(a: GithubLink, b: GithubLink) {
  return a.reference === b.reference && a.registrationID === b.registrationID;
}

function checkout({ project, thread }: TrackedThread) {
  return JSON.stringify([project.id, workingDirectory(project, thread), thread.location]);
}

function checkoutReady(thread: Conversation) {
  return !isCodexCloud(thread) && !thread.worktreeLaunch && !(thread.location && "newWorktree" in thread.location);
}

function sameLinkStatus(a: GithubLink[], b: GithubLink[]) {
  return a.length === b.length && a.every((link, i) => {
    const candidate = b[i]!;
    return candidate.reference === link.reference && candidate.title === link.title
      && isDeepStrictEqual(link.stackPosition, candidate.stackPosition)
      && (candidate.snapshot ? sameStatus(link.snapshot, candidate.snapshot) : !link.snapshot);
  });
}

export function createTracking(
  state: WorkspaceState,
  turns: Pick<Turns, "history" | "send" | "canNavigateLinks">,
  { writeGuide, clock = now }: { writeGuide: GuideWriter; clock?: () => number },
) {
  const abort = new AbortController();
  const { signal } = abort;
  const guideStore = createGuideStore(state.store.root);
  let github: Github | undefined;
  let unsubscribe: (() => void) | undefined;
  let timer: NodeJS.Timeout | undefined;
  let polling: Promise<void> | undefined;
  let requested = false;
  let chosen: { id: string; checkout: string } | undefined;
  let inferred: { id: string; checkout: string; links: GithubLink[] } | undefined;
  let visibleLinksKey = "";
  let observedWorkspace: Snapshot["workspace"] | undefined;
  let observedThreads: Snapshot["threads"] | undefined;
  const discoveries = new Map<string, boolean>();
  const lookups = new Map<string, Promise<GithubDetail | undefined>>();
  const deliveries = new Set<string>();
  const checkedStacks = new Set<string>();
  const previousBusy = new Set<string>();
  const statuses = new Map<string, ReadStatus>();
  const pendingReads = new Map<string, Promise<Observation>>();
  let pollReads: Map<string, Observation> | undefined;
  let viewed: { id: string; ref: GithubItemRef } | undefined;

  // Polls and panel requests share one read. Individual agent requests keep their own cancellation.
  function observe(cli: GithubCLI, ref: GithubItemRef) {
    const url = ref.url;
    let pending = pendingReads.get(url);
    if (!pending) {
      const shared = new GithubCLI(cli.cwd, cli.env, cli.run, signal);
      pending = readDetail(shared, ref).then(detail => {
        signal.throwIfAborted();
        const snapshot = pullRequestSnapshot(detail, clock());
        const observation = { detail, snapshot };
        pollReads?.set(url, observation);
        statuses.set(url, { checkedAt: snapshot.readAt, snapshot, failed: false });
        if (viewed?.ref.url === url && !isDeepStrictEqual(state.snapshot().githubPullRequest?.detail, detail)) {
          state.publish({ githubPullRequest: observation });
        }
        return observation;
      }).finally(() => pendingReads.delete(url));
      pendingReads.set(url, pending);
    }
    return pending;
  }

  function* matchingLinks(workspace: Snapshot["workspace"], url: string) {
    for (const project of workspace.projects) {
      if (project.detached) continue;
      for (const thread of project.conversations) {
        if (thread.archived) continue;
        for (const link of thread.linkedPullRequests ?? []) {
          if (link.reference === url) yield link;
        }
      }
    }
  }

  async function readPullRequest(cli: GithubCLI, ref: GithubItemRef) {
    const { detail, snapshot } = await observe(cli, ref);
    // Keep the last known badge when the panel closes, including links in other threads.
    if (statuses.get(ref.url)?.snapshot !== snapshot) return detail;
    const outdated = (link: GithubLink) => !link.snapshot ||
      (link.snapshot.readAt <= snapshot.readAt && !sameStatus(link.snapshot, snapshot));
    if ([...matchingLinks(state.workspace(), ref.url)].some(outdated)) {
      state.edit(workspace => {
        for (const link of matchingLinks(workspace, ref.url)) {
          if (outdated(link)) {
            link.title = detail.title;
            link.snapshot = snapshot;
          }
        }
      });
    }
    publishVisibleLinks();
    return detail;
  }

  function viewPullRequest(id: string, ref: GithubItemRef, visible: boolean) {
    if (!visible && (viewed?.id !== id || viewed.ref.url !== ref.url)) return;
    viewed = visible ? { id, ref } : undefined;
    if (state.snapshot().githubPullRequest?.detail.ref.url !== viewed?.ref.url) {
      state.publish({ githubPullRequest: undefined });
    }
    if (visible) schedule(refreshInterval);
  }

  function live(id: string): TrackedThread | undefined {
    const project = state.workspace().projects.find(project => !project.detached
      && project.conversations.some(thread => thread.id === id));
    const thread = project?.conversations.find(thread => thread.id === id);
    if (project && thread && !thread.archived) return { project, thread };
  }

  function canSendWake(item: TrackedThread) {
    const { thread, project } = item;
    const model = effectiveModel(state.workspace(), project, thread);
    return !thread.importedPiSessionID && !thread.providerSubagent && !thread.automationRun?.context
      && model.model.trim() !== "" && (model.provider !== "local" || model.localTools === true)
      && existsSync(workingDirectory(project, thread));
  }

  function canWatch(item: TrackedThread) {
    return item.thread.shelf !== "settled" && canSendWake(item);
  }

  function saveLinks(id: string, update: (current: GithubLinks) => GithubLinks) {
    const { thread } = locate(state.workspace(), id);
    const before = linksOf(thread);
    const after = update(structuredClone(before));
    if (isDeepStrictEqual(before, after)) return;
    state.editThread(id, current => {
      current.linkedPullRequests = after.pullRequests.length ? after.pullRequests : undefined;
      current.linkedIssues = after.issues.length ? after.issues : undefined;
      current.pullRequestWatches = after.watches?.length ? after.watches : undefined;
      current.dismissedPullRequests = after.dismissed?.length ? after.dismissed : undefined;
      current.pullRequestWakes = after.wakes?.length ? after.wakes : undefined;
    });
  }

  function readLinks(id: string): GithubLinks {
    const links = linksOf(locate(state.workspace(), id).thread);
    const current = live(id);
    if (current && inferred?.id === id && inferred.checkout === checkout(current)) {
      const known = new Set([...links.pullRequests.map(link => link.reference), ...links.dismissed ?? []]);
      links.pullRequests = [...links.pullRequests, ...inferred.links.filter(link => !known.has(link.reference))];
    }
    return structuredClone({
      ...links,
      pullRequests: links.pullRequests.map(link => {
        const read = statuses.get(link.reference);
        const earlier = !read || link.snapshot && link.snapshot.readAt > read.checkedAt;
        const snapshot = earlier ? link.snapshot : read.snapshot ?? link.snapshot;
        const expired = snapshot && clock() - snapshot.readAt > (earlier ? refreshInterval : 2 * refreshInterval) / 1000;
        const status = snapshot ? (!earlier && read.failed || expired ? "stale" : "current") : read?.failed ? "unavailable" : "pending";
        return { ...link, snapshot, status };
      }),
    });
  }

  function setInferred(id: string, stamp: string, links: GithubLink[]) {
    if (chosen?.id !== id || chosen.checkout !== stamp) return;
    if (inferred?.id === id && inferred.checkout === stamp && sameLinkStatus(inferred.links, links)) return;
    inferred = { id, checkout: stamp, links };
    publishVisibleLinks();
  }

  function publishVisibleLinks() {
    const id = chosen?.id;
    const links = id && live(id) && readLinks(id);
    const key = links ? JSON.stringify([
      id, links.pullRequests.map(link => ({
        ...link, snapshot: link.snapshot && { ...link.snapshot, readAt: undefined },
      })), links.issues, links.watches?.map(watch => [watch.reference, watch.until]),
    ]) : "";
    if (key === visibleLinksKey) return;
    visibleLinksKey = key;
    state.publish({ githubLinkRevision: (state.snapshot().githubLinkRevision ?? 0) + 1 });
  }

  async function discover(id: string, afterTurn: boolean, requestSignal?: AbortSignal): Promise<GithubLink | undefined> {
    const item = live(id);
    if (!github || !item || item.project.kind === "scratch" || !checkoutReady(item.thread)) return;
    const stamp = checkout(item);
    const key = id + "/" + stamp;
    const selection = chosen;
    const currentSignal = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
    const exact = Boolean(item.thread.location && "worktree" in item.thread.location);
    let lookup = lookups.get(key);
    if (!lookup) {
      lookup = readBranchPullRequest(github.context({ threadId: id }, signal).cli, exact, async (cli, ref) => {
        const observation = pollReads?.get(ref.url) ?? await observe(cli, ref);
        return observation.detail;
      }).finally(() => { lookups.delete(key); });
      lookups.set(key, lookup);
    }
    const detail = await lookup;
    currentSignal.throwIfAborted();
    const current = live(id);
    if (!current || checkout(current) !== stamp || !checkoutReady(current.thread)
      || !afterTurn && (selection?.id !== id || chosen !== selection)) return;
    if (!detail) { setInferred(id, stamp, []); return; }
    const snapshot = pullRequestSnapshot(detail, clock());
    if (!ownsBranchPullRequest(current.thread, snapshot) || current.thread.dismissedPullRequests?.includes(detail.ref.url)) {
      setInferred(id, stamp, []);
      return;
    }
    const old = current.thread.linkedPullRequests?.find(link => link.reference === detail.ref.url);
    if (old) {
      setInferred(id, stamp, []);
      return old;
    }
    if (!current.thread.isDraft && !current.thread.importedPiSessionID && !current.thread.providerSubagent && (afterTurn || exact)) {
      const link = await github.trackPullRequest(id, detail, "branch", currentSignal);
      setInferred(id, stamp, []);
      return link;
    }
    const link: GithubLink = { reference: detail.ref.url, title: detail.title, source: "branch", snapshot };
    setInferred(id, stamp, [link]);
    return link;
  }

  async function readObservation(
    id: string, ref: GithubItemRef, failed: Set<string>,
  ) {
    if (!github) return;
    const { cli } = github.context({ threadId: id }, signal);
    const failedKey = cli.cwd + "\0" + ref.url;
    let observation = pollReads?.get(ref.url);
    if (!observation && !failed.has(failedKey)) {
      try {
        observation = await observe(cli, ref);
      } catch {
        signal.throwIfAborted();
        failed.add(failedKey);
        statuses.set(ref.url, { checkedAt: clock(), snapshot: statuses.get(ref.url)?.snapshot, failed: true });
      }
    }
    return { cli, observation };
  }

  async function discoverStacks(id: string) {
    const item = live(id);
    if (!github || !item || chosen?.id !== id || !checkoutReady(item.thread)) return;
    const stamp = checkout(item);
    const selection = chosen;
    const { cli } = github.context({ threadId: id }, signal);
    const { pullRequests, dismissed } = linksOf(item.thread);
    const inferredBranch = inferred?.id === id && inferred.checkout === stamp ? inferred.links.find(link => link.source === "branch") : undefined;
    const anchors = [...pullRequests, ...(inferredBranch ? [inferredBranch] : [])];
    for (const anchor of anchors) {
      const ref = parseGithubLocation(anchor.reference)?.ref;
      if (ref?.kind !== "pullRequest" || dismissed?.includes(ref.url) || checkedStacks.has(ref.url)) continue;
      let stack: Awaited<ReturnType<typeof readStack>>;
      try { stack = await readStack(cli, ref); }
      catch { continue; }
      signal.throwIfAborted();
      const current = live(id);
      if (!current || chosen !== selection || checkout(current) !== stamp) return;
      const persisted = current.thread.linkedPullRequests?.some(link => sameRegistration(link, anchor));
      if (!persisted && inferredBranch !== anchor) continue;
      checkedStacks.add(ref.url);
      const layers = stack && stackLayers(stack, ref);
      const links: GithubLink[] = layers ? layers.layers.map((layer, index) => ({
        reference: layer.ref.url, title: layer.title, source: "stack",
        stackPosition: { number: layers.number, layer: index + 1, count: layers.layers.length },
      })) : [];
      for (const link of links) checkedStacks.add(link.reference);
      const positions = new Map(links.map(link => [link.reference, link.stackPosition]));
      if (persisted) saveLinks(id, current => {
        if (!current.pullRequests.some(link => sameRegistration(link, anchor))) return current;
        const pullRequests = current.pullRequests.map(link => positions.has(link.reference) || link.reference === ref.url
          ? { ...link, stackPosition: positions.get(link.reference) } : link);
        const liveItem = live(id);
        if (liveItem && liveItem.thread.shelf !== "settled") {
          const known = new Set([...pullRequests.map(link => link.reference), ...current.dismissed ?? []]);
          const watch = state.workspace().threadPullRequestPreferences?.watchNewLinksEnabled === true && canWatch(liveItem);
          pullRequests.push(...links.filter(link => !known.has(link.reference)).map(link => ({
            ...link, registrationID: newID(), linkedAt: clock(), pendingAutomaticWatch: watch ? {} : undefined,
          })));
        }
        return { ...current, pullRequests };
      });
      else if (inferredBranch) {
        const branch = { ...inferredBranch, stackPosition: positions.get(ref.url) };
        setInferred(id, stamp, [branch, ...links.filter(link => link.reference !== ref.url)]);
      }
    }
  }

  async function refreshThread(
    item: TrackedThread, failed: Set<string>, watches: Map<string, Awaited<ReturnType<typeof readWatchSnapshot>>>,
  ) {
    if (!github) return;
    const { thread } = item;
    const id = thread.id;
    const stamp = checkout(item);
    const links = linksOf(thread);
    const selected = id === chosen?.id;
    const preferences = state.workspace().threadPullRequestPreferences;
    const settle = automaticSettlement(preferences) && canSettle(thread, state.snapshot(), clock());
    const sidebar = !thread.isDraft && thread.shelf !== "settled";
    const current = () => {
      const item = live(id);
      return item && checkout(item) === stamp ? item : undefined;
    };
    const observed = new Map<string, GithubLinkSnapshot>();

    for (const link of links.pullRequests) {
      const watch = !thread.importedPiSessionID && !thread.providerSubagent && checkoutReady(thread)
        ? links.watches?.find(watch => watch.reference === link.reference && (!watch.automatic || !thread.isDraft))
        : undefined;
      const pending = link.pendingAutomaticWatch && link.registrationID && checkoutReady(thread) && canWatch(item);
      if (!selected && !settle && !watch && !pending && !(sidebar && !isTerminal(link.snapshot))) continue;
      const ref = parseGithubLocation(link.reference)?.ref;
      if (ref?.kind !== "pullRequest") continue;
      const result = await readObservation(id, ref, failed);
      if (!result) return;
      const { cli, observation } = result;
      if (!observation || !current()?.thread.linkedPullRequests?.some(candidate => sameRegistration(candidate, link))) continue;
      observed.set(link.reference, observation.snapshot);
      if (!watch && !pending) continue;
      const watchKey = ref.url + "@" + observation.detail.headSha + (pending ? "/register" : "");
      try {
        let read = watches.get(watchKey);
        if (!read) {
          read = await readWatchSnapshot(cli, observation.detail, Boolean(pending));
          watches.set(watchKey, read);
        }
        signal.throwIfAborted();
        if (!current()) return;
        if (observation.snapshot !== statuses.get(ref.url)?.snapshot) continue;
        saveLinks(id, latest => {
          const registration = latest.pullRequests.find(candidate => sameRegistration(candidate, link));
          if (!registration) return latest;
          if (watch) {
            if (!latest.watches?.some(candidate => isDeepStrictEqual(candidate, watch))) return latest;
            const advanced = advanceWatch(watch, read, clock(), state.workspace().threadPullRequestPreferences);
            return {
              ...latest,
              watches: latest.watches.flatMap(candidate => candidate.id !== watch.id ? [candidate] : advanced.ended ? [] : [{ ...candidate, cursor: advanced.cursor }]),
              wakes: advanced.wake ? [...latest.wakes ?? [], advanced.wake] : latest.wakes,
            };
          }
          const liveItem = current();
          if (!registration.pendingAutomaticWatch || !liveItem || !canWatch(liveItem)) return latest;
          const pullRequests = latest.pullRequests.map(candidate => candidate === registration
            ? { ...candidate, pendingAutomaticWatch: undefined } : candidate);
          if (read.detail.state !== "open" || latest.watches?.some(watch => watch.reference === ref.url)) return { ...latest, pullRequests };
          const cursor = makeWatchCursor(read, { time: registration.linkedAt ?? clock(), baseline: registration.pendingAutomaticWatch.baseline });
          return { ...latest, pullRequests, watches: [...latest.watches ?? [], {
            id: newID(), reference: ref.url, until: "checks", cursor, automatic: true,
          }] };
        });
      } catch { signal.throwIfAborted(); }
    }

    signal.throwIfAborted();
    const latest = current()?.thread;
    if (!latest) return;
    const saved = latest.linkedPullRequests ?? [];
    const next = saved.map(link => {
      if (!links.pullRequests.some(before => sameRegistration(before, link))) return link;
      const snapshot = observed.get(link.reference);
      if (!snapshot || snapshot !== statuses.get(link.reference)?.snapshot || link.snapshot && link.snapshot.readAt > snapshot.readAt) return link;
      const baseline = link.linkedAt === undefined && (snapshot.state === "open" || snapshot.state === "draft");
      if (!baseline && sameStatus(link.snapshot, snapshot)) return link;
      return {
        ...link, title: snapshot.title, snapshot,
        ...(baseline ? { linkedAt: snapshot.readAt, registrationID: newID() } : {}),
      };
    });
    const currentPreferences = state.workspace().threadPullRequestPreferences;
    const canAutoSettle = automaticSettlement(currentPreferences) && canSettle(latest, state.snapshot(), clock())
      && (id !== chosen?.id || turns.canNavigateLinks())
      && saved.every(link => links.pullRequests.some(before => sameRegistration(before, link) && isDeepStrictEqual(before.snapshot, link.snapshot)))
      && saved.every(link => observed.get(link.reference) === statuses.get(link.reference)?.snapshot)
      && shouldSettle(latest, currentPreferences, observed, clock());
    if (canAutoSettle || next.some((link, i) => link !== saved[i])) {
      state.edit(workspace => {
        locate(workspace, id).thread.linkedPullRequests = next.length ? next : undefined;
        if (canAutoSettle) setShelf(workspace, id, "settled", clock());
      });
    }
    deliverWake(id);
  }

  function deliverWake(id: string) {
    const item = live(id);
    if (!item || !canSendWake(item) || !checkoutReady(item.thread) || state.busy(id)
      || item.thread.composerSubmission || item.thread.queuedMessages?.length || deliveries.has(id)
      || id === chosen?.id && !turns.canNavigateLinks()) return;
    const wake = item.thread.pullRequestWakes?.[0];
    if (!wake || parseGithubLocation(wake.reference)?.ref.kind !== "pullRequest") return;
    const stamp = checkout(item);
    deliveries.add(id);
    const received = () => state.thread(id).messages.some(message => message.queuedID === wake.id);
    const remove = () => state.editThread(id, thread => {
      const remaining = thread.pullRequestWakes?.filter(item => item.id !== wake.id);
      thread.pullRequestWakes = remaining?.length ? remaining : undefined;
    });
    void (async () => {
      if (received() || (await turns.history(id)).some(message => message.queuedID === wake.id)) {
        if (!signal.aborted && live(id)) remove();
        return;
      }
      const current = live(id);
      if (signal.aborted || !current || checkout(current) !== stamp || !canSendWake(current) || state.busy(id)
        || current.thread.queuedMessages?.length || current.thread.composerSubmission
        || current.thread.pullRequestWakes?.[0]?.id !== wake.id) return;
      const time = clock();
      if ((current.thread.snoozedUntil ?? -Infinity) > time) state.editThread(id, thread => { thread.snoozedUntil = time; });
      await turns.send({ threadID: id }, { text: wakePrompt(wake), queuedID: wake.id });
      if (!signal.aborted && live(id) && (received() || !state.thread(id).queuePaused)) remove();
    })().catch(() => {
      if (!signal.aborted && live(id) && received()) {
        try { remove(); } catch {}
      }
    })
      .finally(() => { deliveries.delete(id); });
  }

  function needsPolling() {
    const { projects, threadPullRequestPreferences: preferences } = state.workspace();
    return !!viewed || !!inferred?.links.length || projects.some(project => !project.detached && project.conversations.some(thread => {
      if (thread.archived) return false;
      const links = thread.linkedPullRequests ?? [];
      return thread.id === chosen?.id && !!links.length
        || thread.pullRequestWatches?.some(watch => !watch.automatic || !thread.isDraft) || thread.pullRequestWakes?.length
        || links.some(link => checkoutReady(thread) && thread.shelf !== "settled" && link.pendingAutomaticWatch
          || !thread.isDraft && thread.shelf !== "settled" && !isTerminal(link.snapshot))
        || automaticSettlement(preferences) && !thread.isDraft && (thread.shelf ?? "active") === "active"
          && (preferences?.inactivityDays !== undefined || links.length > 0);
    }));
  }

  function schedule(delay = 0) {
    if (!github || signal.aborted) return;
    if (polling) { if (delay === 0) requested = true; return; }
    if (timer) {
      if (delay > 0) return;
      clearTimeout(timer);
    }
    timer = setTimeout(() => {
      timer = undefined;
      void poll();
    }, delay);
    timer.unref?.();
  }

  function poll() {
    if (polling) return polling;
    if (signal.aborted || !github) return Promise.resolve();
    polling = Promise.resolve().then(async () => {
      pollReads = new Map();
      const failed = new Set<string>();
      const batch = [...discoveries];
      discoveries.clear();
      for (const [id, afterTurn] of batch) {
        try { await discover(id, afterTurn); }
        catch { signal.throwIfAborted(); }
      }
      if (viewed && live(viewed.id)) {
        try { await readObservation(viewed.id, viewed.ref, failed); }
        catch { signal.throwIfAborted(); }
      }
      if (chosen) {
        try { await discoverStacks(chosen.id); }
        catch { signal.throwIfAborted(); }
      }
      const watches = new Map<string, Awaited<ReturnType<typeof readWatchSnapshot>>>();
      for (const project of state.workspace().projects) {
        if (project.detached) continue;
        for (const thread of project.conversations) {
          signal.throwIfAborted();
          const item = live(thread.id);
          if (!item) continue;
          try { await refreshThread(item, failed, watches); }
          catch { signal.throwIfAborted(); }
        }
      }
      const displayed = inferred;
      if (displayed) {
        const links: GithubLink[] = [];
        for (const link of displayed.links) {
          const ref = parseGithubLocation(link.reference)?.ref;
          if (ref?.kind !== "pullRequest") continue;
          const read = await readObservation(displayed.id, ref, failed);
          const snapshot = read?.observation?.snapshot;
          links.push(snapshot ? { ...link, title: snapshot.title, snapshot } : link);
          if (inferred !== displayed) break;
        }
        if (inferred === displayed) setInferred(displayed.id, displayed.checkout, links);
      }
      publishVisibleLinks();
    }).catch(() => {}).finally(() => {
      pollReads = undefined;
      polling = undefined;
      if (requested || discoveries.size) {
        requested = false;
        schedule();
      } else if (needsPolling()) schedule(refreshInterval);
    });
    return polling;
  }

  function update(snapshot: Snapshot) {
    if (observedThreads !== snapshot.threads) {
      observedThreads = snapshot.threads;
      for (const id of previousBusy) {
        if (state.busy(id)) continue;
        previousBusy.delete(id);
        const previous = live(id);
        if (previous && !previous.thread.isDraft) discoveries.set(id, true);
      }
      for (const [id, thread] of Object.entries(snapshot.threads)) {
        if (thread.turnID && state.busy(id)) previousBusy.add(id);
      }
    }
    const workspaceChanged = observedWorkspace !== snapshot.workspace;
    let selectionChanged = false;
    if (workspaceChanged) {
      observedWorkspace = snapshot.workspace;
      if (viewed && !live(viewed.id)) viewPullRequest(viewed.id, viewed.ref, false);
      const { thread, project } = selected(snapshot.workspace);
      const next = thread && project ? { id: thread.id, checkout: checkout({ project, thread }) } : undefined;
      selectionChanged = !isDeepStrictEqual(chosen, next);
      if (selectionChanged) {
        checkedStacks.clear();
        inferred = undefined;
        chosen = next;
        if (next && !discoveries.has(next.id)) discoveries.set(next.id, false);
      }
      publishVisibleLinks();
    }
    if (selectionChanged || discoveries.size) schedule();
    else if (workspaceChanged && !timer && !polling && needsPolling()) schedule(refreshInterval);
  }

  const options = {
    links: id => structuredClone(linksOf(locate(state.workspace(), id).thread)), readLinks, saveLinks,
    now: clock, readPullRequest, viewPullRequest,
    shouldWatch(id) {
      const item = live(id);
      return state.workspace().threadPullRequestPreferences?.watchNewLinksEnabled === true && !!item && canWatch(item);
    },
    canWatch(id) {
      const item = live(id);
      return !!item && canWatch(item);
    },
    async watchCursor(cli, detail, _baseline, time) {
      const snapshot = await readWatchSnapshot(cli, detail, true);
      return makeWatchCursor(snapshot, { time });
    },
    onPullRequestStatus: () => schedule(),
    discoverPullRequest: (id, requestSignal) => discover(id, false, requestSignal),
    guideEnabled: () => state.workspace().pullRequestGuide?.isEnabled === true,
    ...guideStore,
    generateGuide: ({ scope, detail, files, limitedContext, signal: requestSignal }) => generateGuide(
      writeGuide, scope, detail, files, limitedContext, state.workspace().pullRequestGuide?.instructions ?? "", clock,
      requestSignal ? AbortSignal.any([signal, requestSignal]) : signal,
    ),
  } satisfies Omit<GithubServiceOptions, "resolve">;
  return {
    options, poll,
    start(service: Github) {
      if (github || signal.aborted) return;
      github = service;
      unsubscribe = state.subscribe(update);
      update(state.snapshot());
      if (needsPolling()) schedule();
    },
    checkoutChanged(id: string) {
      if (chosen?.id === id) {
        chosen = { ...chosen };
        inferred = undefined;
        checkedStacks.clear();
        publishVisibleLinks();
        discoveries.set(id, false);
        schedule();
      }
    },
    dispose() {
      abort.abort();
      if (timer) clearTimeout(timer);
      unsubscribe?.();
    },
  };
}
