import {
  EnvironmentId,
  type OrchestrationV2ShellSnapshot,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { EnvironmentCatalogState } from "./connections.ts";
import { v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { EMPTY_SHELL_STATE, type EnvironmentShellState } from "./shell.ts";
import {
  createSteadyShellAtoms,
  EMPTY_STEADY_SHELLS_STATE,
  stepSteadyShells,
  type SteadyShellInput,
  type SteadyShellSignals,
  type SteadyShellsState,
} from "./steadyShells.ts";

const A = EnvironmentId.make("a");
const B = EnvironmentId.make("b");
const WINDOW = 3_000;
const CONFIRM = 2_000;

const snapshot = (snapshotSequence: number): OrchestrationV2ShellSnapshot => ({
  ...v2ShellSnapshot,
  snapshotSequence,
});
type Thread = OrchestrationV2ShellSnapshot["threads"][number];
const thread = (id: string, title = id): Thread => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  title,
});
const rows = (snapshotSequence: number, threads: ReadonlyArray<Thread>) => ({
  ...snapshot(snapshotSequence),
  threads,
});
type Phase = "connecting" | "synchronizing" | "disconnected" | "offline" | "live";
/**
 * `connecting`: the socket is opening, so the shell shows its cache. `synchronizing`: the
 * socket is open and the shell catches up. `offline`: a retry waits, so nothing comes soon.
 */
const shell = (
  environmentId: EnvironmentId,
  value: OrchestrationV2ShellSnapshot | null,
  phase: Phase,
  generation = 0,
  rowActions = 0,
): SteadyShellInput => ({
  environmentId,
  snapshot: value,
  serverSequence: value?.snapshotSequence ?? null,
  status: phase === "live" ? "live" : phase === "synchronizing" ? "synchronizing" : "cached",
  generation,
  active: phase !== "disconnected" && phase !== "offline",
  rowActions,
});
const shown = (state: SteadyShellsState, environmentId: EnvironmentId) =>
  state.shells.get(environmentId)?.shown;
const signals = (foreground = 0, requests = 0, onScreen = true): SteadyShellSignals => ({
  foreground,
  requests,
  onScreen,
});

describe("stepSteadyShells", () => {
  it("shows cached rows at once and holds server rows until the environment is synchronized", () => {
    const cached = snapshot(7);
    const withLinks = { ...cached };
    const fromServer = snapshot(9);
    let state = stepSteadyShells(EMPTY_STEADY_SHELLS_STATE, [shell(A, cached, "connecting")], 0);
    expect(shown(state, A)).toBe(cached);

    // The cached links fill in without new server data.
    state = stepSteadyShells(state, [shell(A, withLinks, "connecting")], 10);
    expect(shown(state, A)).toBe(withLinks);

    state = stepSteadyShells(state, [shell(A, fromServer, "synchronizing")], 20);
    expect(shown(state, A)).toBe(withLinks);

    state = stepSteadyShells(state, [shell(A, fromServer, "live")], 30);
    expect(shown(state, A)).toBe(fromServer);
    expect(state.releaseAt).toBeNull();
  });

  it("shows a connection's server snapshot when it arrives, and the events after it when live", () => {
    const [cached, fromServer, withEvents] = [snapshot(7), snapshot(9), snapshot(10)];
    let state = stepSteadyShells(EMPTY_STEADY_SHELLS_STATE, [shell(A, cached, "connecting")], 0);
    state = stepSteadyShells(state, [shell(A, fromServer, "synchronizing", 1)], 10);
    expect(shown(state, A)).toBe(fromServer);
    state = stepSteadyShells(state, [shell(A, withEvents, "synchronizing", 1)], 20);
    expect(shown(state, A)).toBe(fromServer);
    state = stepSteadyShells(state, [shell(A, withEvents, "live", 1)], 30);
    expect(shown(state, A)).toBe(withEvents);
  });

  it("shows the cache of an environment that was first seen before its cache was read", () => {
    const cached = snapshot(7);
    let state = stepSteadyShells(EMPTY_STEADY_SHELLS_STATE, [shell(A, null, "connecting")], 0);
    state = stepSteadyShells(state, [shell(A, cached, "connecting")], 10);
    expect(shown(state, A)).toBe(cached);
    state = stepSteadyShells(state, [shell(A, snapshot(9), "synchronizing")], 20);
    expect(shown(state, A)).toBe(cached);
  });

  it("holds only the rows a late environment changed, and shows its later changes", () => {
    const [cachedA, liveA] = [snapshot(1), snapshot(3)];
    const [kept, seen, changed, removed] = [
      thread("kept"),
      thread("seen"),
      thread("changed"),
      thread("removed"),
    ];
    const [renamed, added] = [thread("changed", "Renamed"), thread("added")];
    // Opens rank search only; a list row does not show them.
    const opened: Thread = { ...seen, opens: { openedAt: 1, score: 1, picks: [] } };
    const asking: Thread = {
      ...thread("asking"),
      pendingRuntimeRequest: {
        id: RuntimeRequestId.make("request"),
        kind: "permission",
        createdAt: v2ThreadShell.updatedAt,
      },
    };
    const cachedB = rows(2, [kept, seen, changed, removed]);
    const liveB = rows(4, [kept, opened, renamed, added, asking]);
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [shell(A, cachedA, "connecting"), shell(B, cachedB, "connecting")],
      0,
    );
    const waiting = [shell(A, liveA, "live"), shell(B, cachedB, "connecting")];
    state = stepSteadyShells(state, waiting, 500);
    expect(stepSteadyShells(state, waiting, 500 + WINDOW - 1)).toBe(state);

    state = stepSteadyShells(state, waiting, 500 + WINDOW);
    expect(shown(state, A)).toBe(liveA);
    expect(shown(state, B)).toBe(cachedB);

    // B missed the update. A removal, a row that asks the user and an open show; a changed
    // row keeps its place and a new one stays out, so the list does not move again.
    state = stepSteadyShells(state, [shell(A, liveA, "live"), shell(B, liveB, "live")], 9_000);
    expect(shown(state, B)?.threads).toEqual([kept, opened, changed, asking]);
    expect(state.wakeAt).toBeNull();

    // A full snapshot from a reloaded socket brings new objects with the same data.
    const reloadedB = rows(
      4,
      liveB.threads.map((row) => ({ ...row })),
    );
    state = stepSteadyShells(
      state,
      [shell(A, liveA, "live"), shell(B, reloadedB, "live", 1)],
      9_200,
    );
    expect(shown(state, B)?.threads.map((row) => row.title)).toEqual([
      "kept",
      "seen",
      "changed",
      "asking",
    ]);

    // A later change to a held row shows at once, like any live change.
    const renamedAgain = thread("changed", "Renamed again");
    const laterB = rows(5, [kept, opened, renamedAgain, added, asking]);
    state = stepSteadyShells(state, [shell(A, liveA, "live"), shell(B, laterB, "live", 1)], 9_500);
    expect(shown(state, B)?.threads).toEqual([kept, opened, renamedAgain, asking]);

    state = stepSteadyShells(
      state,
      [shell(A, liveA, "live"), shell(B, laterB, "live", 1)],
      9_600,
      signals(0, 1),
    );
    expect(shown(state, B)).toBe(laterB);
  });

  it("follows a synchronized environment, and holds its rows again while it reconnects", () => {
    const [first, second, missed, caughtUp] = [snapshot(1), snapshot(2), snapshot(5), snapshot(6)];
    let state = stepSteadyShells(EMPTY_STEADY_SHELLS_STATE, [shell(A, first, "live")], 0);
    state = stepSteadyShells(state, [shell(A, second, "live")], 10);
    expect(shown(state, A)).toBe(second);

    state = stepSteadyShells(state, [shell(A, second, "synchronizing")], 20);
    state = stepSteadyShells(state, [shell(A, missed, "synchronizing")], 30);
    expect(shown(state, A)).toBe(second);

    state = stepSteadyShells(state, [shell(A, caughtUp, "live")], 40);
    expect(shown(state, A)).toBe(caughtUp);
  });

  it("follows an environment's live rows once the user moves or removes a row there", () => {
    const [cachedA, cachedB, liveA, confirmedA] = [
      snapshot(1),
      snapshot(2),
      snapshot(3),
      snapshot(4),
    ];
    const [replayedB, archivedB, laterB] = [snapshot(5), snapshot(6), snapshot(7)];
    const settledA = { ...liveA };
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [shell(A, cachedA, "connecting"), shell(B, cachedB, "connecting")],
      0,
    );
    state = stepSteadyShells(state, [shell(A, liveA, "live"), shell(B, cachedB, "connecting")], 10);
    expect(shown(state, A)).toBe(cachedA);

    // The user settles a thread of A: its rows show at once, and B's rows still wait.
    const heldB = shell(B, replayedB, "synchronizing");
    state = stepSteadyShells(state, [shell(A, settledA, "live", 0, 1), heldB], 20);
    expect(shown(state, A)).toBe(settledA);
    expect(shown(state, B)).toBe(cachedB);
    expect(state.releaseAt).toBeNull();
    state = stepSteadyShells(state, [shell(A, confirmedA, "live", 0, 1), heldB], 30);
    expect(shown(state, A)).toBe(confirmedA);

    // B still synchronizes when the user archives a thread there. Its rows follow the
    // replayed events until it is live, then wait again on the next reconnect.
    const a = shell(A, confirmedA, "live", 0, 1);
    state = stepSteadyShells(state, [a, shell(B, replayedB, "synchronizing", 0, 1)], 40);
    expect(shown(state, B)).toBe(replayedB);
    state = stepSteadyShells(state, [a, shell(B, archivedB, "synchronizing", 0, 1)], 50);
    expect(shown(state, B)).toBe(archivedB);
    state = stepSteadyShells(state, [a, shell(B, archivedB, "live", 0, 1)], 60);
    state = stepSteadyShells(state, [a, shell(B, laterB, "synchronizing", 0, 1)], 70);
    expect(shown(state, B)).toBe(archivedB);
  });

  it("holds the update for a socket that reads live after a resume until it confirms", () => {
    const [oldA, oldB, freshA, freshB] = [snapshot(1), snapshot(2), snapshot(3), snapshot(4)];
    const resumed = signals(1);
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [shell(A, oldA, "live"), shell(B, oldB, "live")],
      0,
    );
    // A's socket died in the background but still reads live; B's closed and reconnects.
    state = stepSteadyShells(
      state,
      [shell(A, oldA, "live"), shell(B, oldB, "connecting")],
      1_000,
      resumed,
    );
    const arrivedB = shell(B, freshB, "live", 1);
    state = stepSteadyShells(state, [shell(A, oldA, "live"), arrivedB], 1_800, resumed);
    expect(shown(state, B)).toBe(oldB);
    expect(state.wakeAt).toBe(1_000 + CONFIRM);
    const confirming = state;

    // A socket that stays quiet past the confirm time counts as alive.
    state = stepSteadyShells(state, [shell(A, oldA, "live"), arrivedB], 1_000 + CONFIRM, resumed);
    expect(shown(state, B)).toBe(freshB);

    // The supervisor gives up on a dead one, which then catches up within the window.
    state = stepSteadyShells(confirming, [shell(A, oldA, "connecting"), arrivedB], 2_500, resumed);
    expect(state.wakeAt).toBe(1_800 + WINDOW);
    state = stepSteadyShells(
      state,
      [shell(A, freshA, "synchronizing", 2), arrivedB],
      3_200,
      resumed,
    );
    expect(shown(state, A)).toBe(freshA);
    expect(shown(state, B)).toBe(freshB);
  });

  it("shows rows as they come while no list is on screen, then holds catch-ups again", () => {
    const [oldA, oldB, freshA] = [snapshot(1), snapshot(2), snapshot(3)];
    const [laterA, replayedB, freshB] = [snapshot(4), snapshot(5), snapshot(6)];
    const offScreen = signals(0, 0, false);
    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      [shell(A, oldA, "connecting"), shell(B, oldB, "connecting")],
      0,
      offScreen,
    );
    state = stepSteadyShells(
      state,
      [shell(A, freshA, "live", 1), shell(B, oldB, "connecting")],
      100,
      offScreen,
    );
    expect(shown(state, A)).toBe(freshA);

    // Back on screen: A's live changes show at once, and B's replay waits until it is live.
    state = stepSteadyShells(
      state,
      [shell(A, laterA, "live", 1), shell(B, replayedB, "synchronizing")],
      200,
    );
    expect(shown(state, A)).toBe(laterA);
    expect(shown(state, B)).toBe(oldB);
    state = stepSteadyShells(state, [shell(A, laterA, "live", 1), shell(B, freshB, "live")], 300);
    expect(shown(state, B)).toBe(freshB);
  });

  it("moves the list once when 12 environments catch up over 7 seconds after a resume", () => {
    // Timings from a 13-host lab: each host had one changed thread, connections dropped as the
    // app returned, and the hosts finished between 4.2 s and 11 s. The 13th timed out.
    const finishedAt = [
      4_200, 4_700, 5_100, 5_600, 6_000, 6_500, 7_000, 7_600, 8_300, 9_000, 9_900, 11_000,
    ];
    const hosts = Array.from({ length: 13 }, (_, index) => EnvironmentId.make(`host-${index}`));
    const old = hosts.map((_, index) => thread(`old-${index}`));
    const before = hosts.map((_, index) => rows(index * 100, [old[index]!]));
    // Each host brings one new chat.
    const after = hosts.map((_, index) =>
      rows(index * 100 + 1, [old[index]!, thread(`new-${index}`)]),
    );
    const phases = hosts.map((): Phase => "connecting");
    const inputs = () =>
      hosts.map((host, index) =>
        phases[index] === "live"
          ? shell(host, after[index]!, "live", index + 1)
          : shell(host, before[index]!, phases[index]!),
      );

    let state = stepSteadyShells(
      EMPTY_STEADY_SHELLS_STATE,
      hosts.map((host, index) => shell(host, before[index]!, "live")),
      0,
    );
    let moves = 0;
    const listed = () => hosts.flatMap((host) => shown(state, host)?.threads ?? []);
    let onScreen = listed();
    const record = (next: SteadyShellsState) => {
      state = next;
      const threads = listed();
      if (
        threads.length !== onScreen.length ||
        threads.some((value, index) => value !== onScreen[index])
      ) {
        moves += 1;
      }
      onScreen = threads;
    };
    // Runs the steps the timer in `createSteadyShellAtoms` would, then the change at `time`.
    const at = (time: number, change: () => void, signal = signals(1)) => {
      while (state.wakeAt !== null && state.wakeAt <= time) {
        record(stepSteadyShells(state, inputs(), state.wakeAt, signal));
      }
      change();
      record(stepSteadyShells(state, inputs(), time, signal));
    };

    // Sockets open from 3.2 s and synchronize for up to 2.5 s before each host finishes.
    const events: Array<readonly [number, () => void]> = [[1_000, () => {}]];
    finishedAt.forEach((time, index) => {
      events.push([1_000 + Math.max(3_200, time - 2_500), () => (phases[index] = "synchronizing")]);
      events.push([1_000 + time, () => (phases[index] = "live")]);
    });
    events.push(
      [4_200, () => (phases[12] = "synchronizing")],
      [20_000, () => (phases[12] = "offline")],
    );
    for (const [time, change] of events.toSorted(([a], [b]) => a - b)) at(time, change);
    expect(moves).toBe(1);
    const inFirstUpdate = finishedAt.filter((time) => time <= finishedAt[0]! + WINDOW).length;
    expect(hosts.filter((host, index) => shown(state, host) === after[index]).length).toBe(
      inFirstUpdate,
    );
    // The late hosts hold their new chats, which a list offers with a button.
    expect(
      hosts.slice(inFirstUpdate, 12).every((host) => state.shells.get(host)?.held != null),
    ).toBe(true);

    // The late hosts are one request away, or one search: its results read live rows, and the
    // held list goes off screen meanwhile.
    const late = state;
    for (const signal of [signals(1, 1), signals(1, 0, false)]) {
      state = late;
      at(21_000, () => {}, signal);
      expect(hosts.slice(0, 12).every((host, index) => shown(state, host) === after[index])).toBe(
        true,
      );
      expect([...state.shells.values()].every((value) => value.held === null)).toBe(true);
      expect(shown(state, hosts[12]!)).toBe(before[12]);
    }
  });
});

describe("createSteadyShellAtoms", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000);
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const entry = (environmentId: EnvironmentId) => ({
    target: new PrimaryConnectionTarget({
      environmentId,
      label: environmentId,
      httpBaseUrl: "https://example.test",
      wsBaseUrl: "wss://example.test",
    }),
    enabled: true,
    profile: Option.none(),
  });
  const connected = AsyncResult.success<SupervisorConnectionState>({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase: "connected",
  });
  const retry = (phase: "connecting" | "backoff"): SupervisorConnectionState => ({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    phase,
    attempt: 3,
    lastFailure: new ConnectionTransientError({ reason: "transport", detail: "closed" }),
    retryAt: phase === "backoff" ? 60_000 : null,
  });
  /** A catches up while B retries. */
  const setup = (connectionB: SupervisorConnectionState) => {
    const catalog = Atom.make<EnvironmentCatalogState>({
      isReady: true,
      entries: new Map([
        [A, entry(A)],
        [B, entry(B)],
      ]),
    });
    const cached = new Map([
      [A, snapshot(1)],
      [B, snapshot(2)],
    ]);
    const snapshots = Atom.family((environmentId: EnvironmentId) =>
      Atom.make<OrchestrationV2ShellSnapshot | null>(cached.get(environmentId) ?? null),
    );
    const shellStates = Atom.family((_: EnvironmentId) =>
      Atom.make<EnvironmentShellState>({ ...EMPTY_SHELL_STATE, status: "synchronizing" }),
    );
    const connections = Atom.family((environmentId: EnvironmentId) =>
      Atom.make(
        AsyncResult.success<SupervisorConnectionState>(
          environmentId === A
            ? { ...AVAILABLE_CONNECTION_STATE, desired: true, phase: "connecting", attempt: 1 }
            : connectionB,
        ),
      ),
    );
    const steady = createSteadyShellAtoms({
      catalogValueAtom: catalog,
      snapshotAtom: snapshots,
      shellStateAtom: shellStates,
      rowActionsAtom: Atom.family((_: EnvironmentId) => Atom.make(0)),
      connectionStateAtom: connections,
    });
    const registry = AtomRegistry.make();
    const release = registry.mount(steady.snapshotAtom(A));
    const liveA = snapshot(3);
    registry.set(snapshots(A), liveA);
    registry.set(shellStates(A), { ...EMPTY_SHELL_STATE, status: "live", generation: 1 });
    registry.set(connections(A), connected);
    return { registry, steady, cached, liveA, snapshots, shellStates, connections, release };
  };

  it("holds rows for a retry that is connecting, and shows them when the window ends", () => {
    const { registry, steady, cached, liveA, release } = setup(retry("connecting"));
    expect(registry.get(steady.snapshotAtom(A))).toBe(cached.get(A));
    expect(registry.get(steady.holdingAtom)).toBe(true);

    vi.advanceTimersByTime(WINDOW);
    expect(registry.get(steady.snapshotAtom(A))).toBe(liveA);
    release();
  });

  it("does not wait for a retry that waits out its delay, and holds its new rows until a request", () => {
    const { registry, steady, liveA, cached, snapshots, shellStates, connections, release } = setup(
      retry("backoff"),
    );
    expect(registry.get(steady.snapshotAtom(A))).toBe(liveA);

    const liveB = { ...snapshot(4), threads: [...cached.get(B)!.threads, thread("new")] };
    registry.set(snapshots(B), liveB);
    registry.set(shellStates(B), { ...EMPTY_SHELL_STATE, status: "live", generation: 2 });
    registry.set(connections(B), connected);
    expect(registry.get(steady.snapshotAtom(B))?.threads).toEqual(cached.get(B)!.threads);
    expect(registry.get(steady.holdingAtom)).toBe(true);
    expect([...registry.get(steady.lateAtom)]).toEqual([[B, new Set([ThreadId.make("new")])]]);

    registry.update(steady.latestRequestsAtom, (count) => count + 1);
    expect(registry.get(steady.snapshotAtom(B))).toBe(liveB);
    expect(registry.get(steady.holdingAtom)).toBe(false);
    expect(registry.get(steady.lateAtom).size).toBe(0);
    release();
  });
});
