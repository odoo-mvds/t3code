import { createChildThreadApprovalsAtom } from "@t3tools/client-runtime/state/thread-requests";
import { useAtomValue } from "@effect/atom-react";
import {
  createEnvironmentThreadDetailAtoms,
  createEnvironmentThreadShellAtoms,
  createEnvironmentThreadStateAtoms,
  EMPTY_ENVIRONMENT_THREAD_STATE,
  type EnvironmentThreadState,
  createOlderSettledThreadAtoms,
  createThreadEnvironmentAtoms,
  createThreadFamilyAtoms,
} from "@t3tools/client-runtime/state/threads";
import {
  createSteadyShellAtoms,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import { latestThreadRowsRequestsAtom } from "./latest-thread-rows";
import {
  pendingThreadCreationOutcomesAtom,
  selectThreadCreationDetail,
} from "./pending-thread-creation";
import { serverEnvironment } from "./server";
import { environmentShell } from "./shell";
import { environmentPresentations } from "./presentation";
import { threadOutboxManager } from "./thread-outbox";

export const threadFamilies = createThreadFamilyAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
export const olderSettledThreads = createOlderSettledThreadAtoms(
  connectionAtomRuntime,
  environmentShell.stateAtom,
);
export const threadEnvironment = createThreadEnvironmentAtoms(
  connectionAtomRuntime,
  threadFamilies.snapshotAtom,
  environmentShell.statusAtom,
  environmentShell.commandHistoryAtom,
);
export const environmentThreads = createEnvironmentThreadStateAtoms(connectionAtomRuntime);
export const environmentThreadDetails = createEnvironmentThreadDetailAtoms(
  environmentThreads.stateAtom,
);
export const environmentThreadShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
});
/** Counts the app's returns from the background; `App.tsx` adds them. */
export const foregroundReturnsAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-foreground-returns"),
);
const threadListsOnScreenAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-thread-lists-on-screen"),
);
const liveThreadRowViewsAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-live-thread-row-views"),
);
const steadyShells = createSteadyShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  shellStateAtom: environmentShell.stateValueAtom,
  rowActionsAtom: threadEnvironment.rowActionsAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
  foregroundAtom: foregroundReturnsAtom,
  requestsAtom: latestThreadRowsRequestsAtom,
  onScreenAtom: Atom.make(
    (get) => get(threadListsOnScreenAtom) > 0 && get(liveThreadRowViewsAtom) === 0,
  ),
});
/**
 * The threads that lists arrange. After the app returns or an environment reconnects, rows
 * wait so that a list changes once, not once per environment.
 */
export const steadyShellsHoldingAtom = steadyShells.holdingAtom;

function useCountWhile(atom: Atom.Writable<number>, active: boolean) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the row hold, which lives outside React, what is on screen
  useEffect(() => {
    if (!active) return;
    appAtomRegistry.update(atom, (count) => count + 1);
    return () => appAtomRegistry.update(atom, (count) => count - 1);
  }, [atom, active]);
}

/**
 * Marks a thread list on screen. While none is, rows show as they come, so a list the user
 * returns to shows the latest rows.
 */
export function useThreadListOnScreen(visible: boolean) {
  useCountWhile(threadListsOnScreenAtom, visible);
}

/**
 * For a view that plans from the server's rows (Arrange): while it is mounted, rows show as they
 * come, as with no list on screen. A replay still waits until its environment is live.
 */
export function useLiveThreadRows() {
  useCountWhile(liveThreadRowViewsAtom, true);
}
const steadyNavigationShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  snapshotAtom: steadyShells.snapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
});
export const steadyNavigationThreadShellsAtom = steadyNavigationShells.navigationThreadShellsAtom;
/** Search lists read the live rows, so a match that arrives while searching shows. */
export const searchThreadShellsAtom = environmentThreadShells.liveNavigationThreadShellsAtom;
/** A row a late environment holds back. `added`: lists do not show it yet. */
export interface LateThread {
  readonly thread: EnvironmentThreadShell;
  readonly added: boolean;
}
const NO_LATE_THREADS: ReadonlyArray<LateThread> = [];
let previousLateThreads = NO_LATE_THREADS;
/**
 * The rows late environments hold back, as lists show them now or after the user asks. Rows no
 * list shows (archived, under a parent, hidden by a tag) are left out.
 */
export const lateThreadsAtom = Atom.make((get) => {
  const late = get(steadyShells.lateAtom);
  let next = NO_LATE_THREADS;
  if (late.size > 0) {
    const held = (thread: EnvironmentThreadShell) =>
      late.get(thread.environmentId)?.has(thread.id) === true;
    const rows: Array<LateThread> = [];
    const listed = new Set<string>();
    for (const thread of get(steadyNavigationThreadShellsAtom)) {
      if (!held(thread)) continue;
      listed.add(scopedThreadKey(thread.environmentId, thread.id));
      rows.push({ thread, added: false });
    }
    for (const thread of get(environmentThreadShells.navigationThreadShellsAtom)) {
      if (held(thread) && !listed.has(scopedThreadKey(thread.environmentId, thread.id))) {
        rows.push({ thread, added: true });
      }
    }
    next = rows;
  }
  if (
    next.length !== previousLateThreads.length ||
    next.some(
      (row, index) =>
        row.thread !== previousLateThreads[index]?.thread ||
        row.added !== previousLateThreads[index]?.added,
    )
  ) {
    previousLateThreads = next;
  }
  return previousLateThreads;
}).pipe(Atom.withLabel("mobile-late-threads"));
export const childThreadApprovalsAtom = createChildThreadApprovalsAtom({
  childThreadInputsAtom: environmentThreadShells.childThreadInputsAtom,
  pendingRequestsAtom: environmentThreadDetails.pendingRequestsAtom,
});

// Long enough for the opened screen to subscribe; its subscription keeps the thread after this.
const OPENING_THREAD_HOLD_MS = 3_000;

/**
 * Starts loading a thread being opened before its screen renders and subscribes, which
 * otherwise waits for navigation to commit.
 */
export function startOpeningEnvironmentThread(environmentId: EnvironmentId, threadId: ThreadId) {
  // A thread whose creation is still queued would load as not found and stay deleted;
  // the opened screen loads it once creation is delivered.
  const { detailRef } = selectThreadCreationDetail({
    threadRef: { environmentId, threadId },
    threadKey: scopedThreadKey(environmentId, threadId),
    queuedMessagesByThreadKey: appAtomRegistry.get(
      threadOutboxManager.queuedMessagesByThreadKeyAtom,
    ),
    outcomes: appAtomRegistry.get(pendingThreadCreationOutcomesAtom),
  });
  if (detailRef === null) return;
  const release = appAtomRegistry.mount(environmentThreads.stateAtom(environmentId, threadId));
  setTimeout(release, OPENING_THREAD_HOLD_MS);
}

const EMPTY_THREAD_STATE_ATOM = Atom.make(AsyncResult.success(EMPTY_ENVIRONMENT_THREAD_STATE)).pipe(
  Atom.withLabel("mobile-environment-thread:empty"),
);

export function useEnvironmentThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): EnvironmentThreadState {
  const result = useAtomValue(
    environmentId !== null && threadId !== null
      ? environmentThreads.stateAtom(environmentId, threadId)
      : EMPTY_THREAD_STATE_ATOM,
  );
  const state = AsyncResult.getOrElse(
    result,
    () => EMPTY_ENVIRONMENT_THREAD_STATE,
  ) as EnvironmentThreadState;
  return state;
}
