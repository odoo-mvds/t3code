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
const steadyShells = createSteadyShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  snapshotAtom: threadEnvironment.snapshotAtom,
  shellStateAtom: environmentShell.stateValueAtom,
  rowActionsAtom: threadEnvironment.rowActionsAtom,
  connectionStateAtom: environmentCatalog.stateAtom,
  foregroundAtom: foregroundReturnsAtom,
  requestsAtom: latestThreadRowsRequestsAtom,
  onScreenAtom: Atom.make((get) => get(threadListsOnScreenAtom) > 0),
});
/**
 * The threads that lists arrange. After the app returns or an environment reconnects, rows
 * wait so that a list changes once, not once per environment.
 */
export const steadyShellsHoldingAtom = steadyShells.holdingAtom;

/**
 * Marks a thread list on screen. While none is, rows show as they come, so a list the user
 * returns to shows the latest rows.
 */
export function useThreadListOnScreen(visible: boolean) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tells the row hold, which lives outside React, whether a list shows the rows
  useEffect(() => {
    if (!visible) return;
    appAtomRegistry.update(threadListsOnScreenAtom, (count) => count + 1);
    return () => appAtomRegistry.update(threadListsOnScreenAtom, (count) => count - 1);
  }, [visible]);
}
const steadyNavigationShells = createEnvironmentThreadShellAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  connectionPhaseAtom: environmentPresentations.connectionPhaseAtom,
  snapshotAtom: steadyShells.snapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
});
export const steadyNavigationThreadShellsAtom = steadyNavigationShells.navigationThreadShellsAtom;
export const steadyLiveNavigationThreadShellsAtom =
  steadyNavigationShells.liveNavigationThreadShellsAtom;
/** Environments that caught up after a list's update and keep the rows that changed. */
export const lateThreadEnvironmentsAtom = steadyShells.lateAtom;

const NO_THREADS: ReadonlyArray<EnvironmentThreadShell> = [];
let previousLateThreads = NO_THREADS;
/** Threads a late environment added that lists keep out until the user asks for them. */
export const lateNewThreadShellsAtom = Atom.make((get) => {
  const late = get(steadyShells.lateAtom);
  let next = NO_THREADS;
  if (late.size > 0) {
    const listed = new Set(
      get(steadyLiveNavigationThreadShellsAtom).map((thread) =>
        scopedThreadKey(thread.environmentId, thread.id),
      ),
    );
    next = get(environmentThreadShells.liveNavigationThreadShellsAtom).filter(
      (thread) =>
        late.has(thread.environmentId) &&
        !listed.has(scopedThreadKey(thread.environmentId, thread.id)),
    );
  }
  if (
    next.length !== previousLateThreads.length ||
    next.some((thread, index) => thread !== previousLateThreads[index])
  ) {
    previousLateThreads = next;
  }
  return previousLateThreads;
}).pipe(Atom.withLabel("mobile-late-new-thread-shells"));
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
