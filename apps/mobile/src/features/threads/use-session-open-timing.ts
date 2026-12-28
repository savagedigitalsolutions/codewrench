import type { LegendListRef } from "@legendapp/list/react-native";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import type { EnvironmentThreadState } from "@t3tools/client-runtime/state/threads";
import * as Option from "effect/Option";
import { useCallback, useLayoutEffect, useMemo, useRef, type RefObject } from "react";
import { AppState } from "react-native";

import { sessionOpenFor, visibleRowState } from "../diagnostics/session-open";
import type { PendingThreadFeedEntry } from "./pending-thread-feed";

export function useSessionOpenTiming(
  key: string | null,
  mountKey: string,
  list: RefObject<LegendListRef | null>,
  rows: readonly PendingThreadFeedEntry[],
  detail: EnvironmentThreadState,
) {
  const navigation = useNavigation();
  // An outgoing screen can still receive callbacks after a second tap on the same thread.
  const selection = useMemo(() => sessionOpenFor(key), [key]);
  const attempt = selection === sessionOpenFor(key) ? selection : null;
  const loaded = useRef<string | null>(null);
  useFocusEffect(
    useCallback(() => {
      if (!attempt) return;
      const subscription = AppState.addEventListener("change", (state) => {
        if (state !== "active") attempt.cancel();
      });
      return () => {
        subscription.remove();
        attempt.cancel();
      };
    }, [attempt]),
  );

  const phase = Option.isSome(detail.data) ? visibleRowState(detail) : null;
  const measure = useCallback(() => {
    if (!attempt || !phase) return;
    if (
      loaded.current !== mountKey ||
      !navigation.isFocused() ||
      AppState.currentState !== "active"
    ) {
      return;
    }
    // LegendList can calculate viewability before revealing the list. Only
    // inspect the unbuffered range once this list has completed initial layout.
    const viewport = list.current?.getState();
    if (!viewport || viewport.data !== rows || viewport.scrollLength <= 0) return;
    if (viewport.start == null || viewport.end == null) return;
    for (let index = viewport.start; index <= viewport.end; index++) {
      const row = rows[index];
      if (!row || row.type === "thinking" || row.pendingMessage) continue;
      if (row.type === "message" && !row.message.projectedItem) continue;
      attempt.visible(phase);
      return;
    }
  }, [attempt, phase, mountKey, navigation, list, rows]);

  // The completion marker can change without changing any visible item keys.
  useLayoutEffect(measure, [measure]);
  const onLoad = useCallback(() => {
    loaded.current = mountKey;
    measure();
  }, [measure, mountKey]);
  return attempt ? { onLoad, onViewableItemsChanged: measure } : undefined;
}
