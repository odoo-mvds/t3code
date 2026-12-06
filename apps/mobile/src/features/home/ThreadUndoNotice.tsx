import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useAndroidFloatingTabs } from "../settings/appearance/AppearancePreferencesProvider";
import { use, useRef, useState } from "react";
import { useKeyboardState } from "react-native-keyboard-controller";
import { Platform, View } from "react-native";
import { part, plural, useGT } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Toast } from "../../components/ui/Toast";
import { scopedProjectKey } from "../../lib/scopedEntities";
import { showLatestThreadRows } from "../../state/latest-thread-rows";
import { lateNewThreadShellsAtom, lateThreadEnvironmentsAtom } from "../../state/threads";
import {
  useDeviceType,
  useDuoBottomBarInset,
  useNativeLayoutMetrics,
  useNativeColumnLayoutMetrics,
} from "../../native/native-layout-metrics";
import { workspaceSearchBottomClearance } from "../layout/workspace/workspace-tabs-state";
import {
  useWorkspaceTabControls,
  useWorkspaceTabsSelector,
} from "../layout/workspace/WorkspaceTabsContext";
import { FabTopContext } from "./FabScrollContext";
import { HostPressurePill, type OpenThread } from "./HostPressurePill";
import {
  dismissThreadUndoNotice,
  readThreadUndoNotice,
  useThreadUndoNotice,
} from "./thread-undo-notice";

/**
 * The bottom notice slot: an undo while one is offered, then the threads that environments
 * brought after the list's update, otherwise the machine load pill.
 * `onClearanceChange` reports how far above the bottom a list must end to stay clear of the
 * pill. The brief undo notice keeps what was reserved, so the list does not jump around it.
 */
export function ThreadUndoNotice(props: {
  readonly visible: boolean;
  readonly onOpenThread: OpenThread;
  readonly onClearanceChange: (clearance: number) => void;
  /** The list's filter, so late threads it does not show are not offered. */
  readonly listScope: {
    readonly environmentId: EnvironmentId | null;
    readonly projectRefs: ReadonlyArray<{
      readonly environmentId: EnvironmentId;
      readonly projectId: ProjectId;
    }> | null;
  };
}) {
  const gt = useGT();
  const lateEnvironments = useAtomValue(lateThreadEnvironmentsAtom);
  const lateThreads = useAtomValue(lateNewThreadShellsAtom);
  const { environmentId, projectRefs } = props.listScope;
  const projectKeys =
    projectRefs === null
      ? null
      : new Set(projectRefs.map((ref) => scopedProjectKey(ref.environmentId, ref.projectId)));
  const late =
    environmentId === null ? lateEnvironments.size > 0 : lateEnvironments.has(environmentId);
  const count = lateThreads.filter(
    (thread) =>
      (environmentId === null || thread.environmentId === environmentId) &&
      (projectKeys === null ||
        projectKeys.has(scopedProjectKey(thread.environmentId, thread.projectId))),
  ).length;
  const floatingTabsEnabled = useAndroidFloatingTabs();
  const notice = useThreadUndoNotice();
  const insets = useSafeAreaInsets();
  const columnMetrics = useNativeColumnLayoutMetrics();
  const rootMetrics = useNativeLayoutMetrics();
  const workspace = useWorkspaceTabControls();
  const threadsTab = useWorkspaceTabsSelector((state) => state.tabs.threads);
  const deviceType = useDeviceType();
  const keyboardHeight = useKeyboardState((keyboard) => keyboard.height);
  const fabTop = use(FabTopContext);
  const horizontalInsets =
    Platform.OS === "ios"
      ? deviceType === "phone"
        ? { left: 29, right: 23 }
        : { left: 20, right: 20 }
      : { left: 12, right: 12 };
  // The Duo's native tab pill extends above the 48-point toolbar reservation.
  const workspacePadding =
    useDuoBottomBarInset() === undefined
      ? deviceType === "phone" && keyboardHeight === 0
        ? 32
        : 16
      : 8;
  // Replacing a notice must also cancel the native gesture tracking the old one.
  const [instance, setInstance] = useState({ notice, key: 0 });
  // Kept while the undo notice stands in for the pill; cleared once the slot is empty.
  const pillHeight = useRef<number | null>(null);
  if (instance.notice !== notice) setInstance({ notice, key: instance.key + 1 });
  if (!props.visible) return null;
  const foldedResting =
    rootMetrics?.hasHinge &&
    rootMetrics.horizontalSizeClass === "compact" &&
    threadsTab?.searchMode === "resting";
  const bottom =
    Platform.OS === "ios"
      ? foldedResting
        ? // Sit level with the rail's tab pill, which floats inside the bottom safe area.
          Math.max(
            rootMetrics.bottomBarInset ?? rootMetrics.safeArea.bottom + 8,
            keyboardHeight + 8,
          )
        : rootMetrics?.hasHinge && rootMetrics.verticalBarEdge !== "none"
          ? // The column's safe area already includes UIKit's search toolbar in this posture.
            workspaceSearchBottomClearance({
              bottomInset: rootMetrics.safeArea.bottom,
              bottomBarInset: rootMetrics.bottomBarInset,
              keyboardHeight,
            }) -
            16 +
            8
          : Math.max(
              insets.bottom,
              columnMetrics?.safeArea.bottom ?? 0,
              (workspace?.bottomClearance ?? 0) - workspacePadding,
            ) + 8
      : floatingTabsEnabled && keyboardHeight === 0
        ? Math.max(insets.bottom + 12, workspace?.bottomClearance ?? 0)
        : Math.max(insets.bottom, fabTop ?? 0) + 12;
  const reportClearance = () =>
    props.onClearanceChange(pillHeight.current === null ? 0 : bottom + pillHeight.current + 8);
  return (
    <View
      key={instance.key}
      collapsable={false}
      className="absolute z-[100]"
      style={{ bottom, ...horizontalInsets }}
      pointerEvents="box-none"
      // Also fires when the slot moves, such as above the keyboard, so the clearance follows it.
      onLayout={(event) => {
        if (event.nativeEvent.layout.height === 0) pillHeight.current = null;
        reportClearance();
      }}
    >
      {notice === null && late ? (
        <Toast
          message={
            count > 0
              ? gt`${plural({ count }, { one: part`${{ count }} new thread`, other: part`${{ count }} new threads` })}`
              : gt`Threads updated`
          }
          action={{
            label: gt({ context: "button, shows the latest threads in the list" })`Show`,
            onPress: showLatestThreadRows,
          }}
          onCollapsedHeightChange={(height) => {
            pillHeight.current = height;
            reportClearance();
          }}
        />
      ) : notice === null ? (
        <HostPressurePill
          onOpenThread={props.onOpenThread}
          onCollapsedHeightChange={(height) => {
            pillHeight.current = height;
            reportClearance();
          }}
        />
      ) : (
        <Toast
          message={
            notice.action === "Settled"
              ? gt`Settled thread`
              : notice.action === "Snoozed"
                ? gt`Snoozed thread`
                : gt`Unpinned thread`
          }
          action={{
            label: gt`Undo`,
            onPress: () => {
              void notice.undo();
            },
          }}
          dismissMode="swipe"
          onDismiss={() => {
            // A newer action can replace the notice while the swipe is animating out.
            if (readThreadUndoNotice() === notice) dismissThreadUndoNotice();
          }}
        />
      )}
    </View>
  );
}
