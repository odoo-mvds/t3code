import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";

/** Counts requests for the latest thread rows; the row hold in `threads.ts` reads it. */
export const latestThreadRowsRequestsAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-latest-thread-rows-requests"),
);

/**
 * Shows every environment's latest rows in thread lists now, for a user who asks for them.
 * Kept apart from `threads.ts` so tab bars and menus can call it without loading thread state.
 */
export function showLatestThreadRows() {
  appAtomRegistry.update(latestThreadRowsRequestsAtom, (count) => count + 1);
}
