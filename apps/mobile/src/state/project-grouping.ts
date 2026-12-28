import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/unstable/reactivity";

import { mobilePreferencesAtom } from "./preferences";
import {
  DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS,
  resolveMobileProjectGroupingSettings,
} from "./project-grouping.logic";
import { sharedSidebarProjectGroupingModeAtom } from "./server";

export * from "./project-grouping.logic";

export function useMobileProjectGroupingSettings() {
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const sharedMode = useAtomValue(sharedSidebarProjectGroupingModeAtom);
  if (AsyncResult.isSuccess(preferencesResult)) {
    return resolveMobileProjectGroupingSettings(preferencesResult.value, sharedMode);
  }
  return sharedMode !== undefined
    ? resolveMobileProjectGroupingSettings({}, sharedMode)
    : DEFAULT_MOBILE_PROJECT_GROUPING_SETTINGS;
}
