import { useAtomSet, useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts";
import { directorNeeds } from "@t3tools/shared/director2Board";
import { AsyncResult } from "effect/unstable/reactivity";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { AccessibilityInfo, AppState, Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { AppText as Text } from "../../components/AppText";
import { OverlayPortal } from "../../components/OverlayPortal";
import { queueInboxPending } from "../../lib/inboxPending";
import { useThreadShells } from "../../state/entities";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { mobilePreferencesAtom, updateMobilePreferencesAtom } from "../../state/preferences";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentShellReadiness } from "../../state/shell";
import { hasDirector } from "../director/director.logic";
import { useDirectorDeviceState } from "../director/useDirector";
import { hasNativeForegroundThreadDelivery } from "../agent-awareness/remoteRegistration";
import { registerForegroundNotifications } from "./foregroundDelivery";
import {
  newNoticeEvents,
  pickWorkspaceBanner,
  nonThreadNotices,
  noticeKey,
  noticeReadAllOps,
  noticeReadOp,
  resolveNoticeNavigation,
  shouldBannerNotice,
  threadNotices,
  type MobileNotice,
} from "./notifications.logic";

interface NoticeReport {
  readonly notices: ReadonlyArray<MobileNotice>;
  readonly loading: boolean;
  readonly error: boolean;
}
interface NotificationsValue {
  readonly notices: ReadonlyArray<MobileNotice>;
  readonly unreadCount: number;
  readonly loading: boolean;
  readonly hasUnavailableSources: boolean;
  readonly environments: ReadonlyArray<EnvironmentPresentation>;
  readonly markRead: (notice: MobileNotice) => void;
  readonly markAllRead: () => void;
  readonly openNotice: (notice: MobileNotice) => void;
}
const NotificationsContext = createContext<NotificationsValue | null>(null);
export function useMobileNotifications() {
  const value = useContext(NotificationsContext);
  if (!value) throw new Error("NotificationsProvider is missing");
  return value;
}

/** One source per paired server; all clients use the existing server inbox read markers. */
export function NotificationsProvider(props: {
  readonly children: ReactNode;
  readonly pathname: string;
}) {
  const { environments, isReady } = useEnvironments();
  const threads = useThreadShells();
  const navigation = useNavigation();
  const save = useAtomSet(updateMobilePreferencesAtom);
  const stored = useAtomValue(mobilePreferencesAtom);
  const [reports, setReports] = useState<ReadonlyMap<EnvironmentId, NoticeReport>>(new Map());
  const [banner, setBanner] = useState<(MobileNotice & { shownOnPath: string }) | null>(null);
  const input = useRef({
    environments,
    pathname: props.pathname,
    preferences: AsyncResult.isSuccess(stored) ? stored.value : {},
  });
  useLayoutEffect(() => {
    input.current = {
      environments,
      pathname: props.pathname,
      preferences: AsyncResult.isSuccess(stored) ? stored.value : {},
    };
  }, [environments, props.pathname, stored]);
  const report = useCallback((id: EnvironmentId, value: NoticeReport | null) => {
    setReports((current) => {
      const next = new Map(current);
      if (value) next.set(id, value);
      else next.delete(id);
      return next;
    });
  }, []);
  const announce = useCallback((notices: ReadonlyArray<MobileNotice>) => {
    const eligible = notices.filter((notice) => {
      const environment = input.current.environments.find(
        (entry) => entry.environmentId === notice.environmentId,
      );
      return shouldBannerNotice(notice, {
        ...input.current,
        active: AppState.currentState === "active",
        now: new Date(),
        nativeThreadDelivery:
          environment !== undefined &&
          hasNativeForegroundThreadDelivery({
            relayManaged: environment.relayManaged,
            kind: notice.kind,
            agentActivityPublishing:
              environment.serverConfig?.environment.capabilities.agentActivityPublishing,
          }),
      });
    });
    if (!eligible.length) return;
    const shownOnPath = input.current.pathname;
    setBanner((active) => {
      const next = pickWorkspaceBanner(eligible, active);
      return next ? { ...next, shownOnPath } : active;
    });
  }, []);
  const notices = useMemo(
    () =>
      environments
        .flatMap((env) => reports.get(env.environmentId)?.notices ?? [])
        .sort((a, b) => (Date.parse(b.at) || 0) - (Date.parse(a.at) || 0)),
    [environments, reports],
  );
  const markRead = useCallback(
    (notice: MobileNotice) => {
      save({
        transform: (current) => ({
          inboxPending: queueInboxPending(
            current.inboxPending ?? {},
            notice.environmentId,
            noticeReadOp(notice, new Date().toISOString()),
          ),
        }),
      });
    },
    [save],
  );
  useEffect(() => {
    const viewed = notices.find(
      (notice) =>
        notice.unread &&
        notice.thread &&
        props.pathname ===
          `/threads/${encodeURIComponent(notice.environmentId)}/${encodeURIComponent(notice.thread.id)}`,
    );
    if (viewed && AppState.currentState === "active") markRead(viewed);
  }, [markRead, notices, props.pathname]);
  const markAllRead = useCallback(() => {
    const operations = noticeReadAllOps(notices, Date.now());
    save({
      transform: (current) => {
        let pending = current.inboxPending ?? {};
        for (const [id, ops] of operations)
          for (const op of ops) pending = queueInboxPending(pending, id, op);
        return { inboxPending: pending };
      },
    });
  }, [notices, save]);
  const openNotice = useCallback(
    (notice: MobileNotice) => {
      markRead(notice);
      setBanner(null);
      const environment = input.current.environments.find(
        (entry) => entry.environmentId === notice.environmentId,
      );
      const destination = resolveNoticeNavigation(notice, {
        hasDirector:
          environment?.serverConfig !== null &&
          environment?.serverConfig !== undefined &&
          hasDirector({ serverConfig: environment.serverConfig }),
      });
      if (destination.screen === "Thread") {
        navigation.navigate("Thread", destination.params);
      } else if (destination.screen === "Director") {
        navigation.navigate("Director", {
          ...destination.params,
          ...(destination.params.focusDecisionKey ? { focusNonce: Date.now() } : {}),
        });
      } else {
        navigation.navigate("Tasks", destination.params);
      }
    },
    [markRead, navigation],
  );
  // A route change or resolved/read notice invalidates the transient banner immediately.
  if (
    banner &&
    (banner.shownOnPath !== props.pathname ||
      !notices.some(
        (notice) =>
          noticeKey(notice) === noticeKey(banner) &&
          notice.signature === banner.signature &&
          notice.unread,
      ))
  ) {
    setBanner(null);
  }
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") setBanner(null);
    });
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    if (!banner) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancelled = false;
    AccessibilityInfo.announceForAccessibility(`${banner.label}. ${banner.title}`);
    // Screen-reader users retain the action until they dismiss it themselves.
    void AccessibilityInfo.isScreenReaderEnabled()
      .then((enabled) => {
        if (!cancelled && !enabled) timer = setTimeout(() => setBanner(null), 7000);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [banner]);
  const value = useMemo(
    () => ({
      notices,
      unreadCount: notices.filter((notice) => notice.unread).length,
      loading:
        !isReady ||
        environments.some(
          (env) => !reports.has(env.environmentId) || reports.get(env.environmentId)?.loading,
        ),
      hasUnavailableSources: environments.some(
        (env) => env.connection.phase !== "connected" || reports.get(env.environmentId)?.error,
      ),
      environments,
      markRead,
      markAllRead,
      openNotice,
    }),
    [environments, isReady, markAllRead, markRead, notices, openNotice, reports],
  );
  return (
    <NotificationsContext value={value}>
      {environments.map((environment) => (
        <EnvironmentNotificationSource
          key={environment.environmentId}
          environment={environment}
          threads={threads}
          onReport={report}
          onNew={announce}
        />
      ))}
      {props.children}
      {banner ? (
        <NotificationBanner
          notice={banner}
          onOpen={() => openNotice(banner)}
          onDismiss={() => setBanner(null)}
        />
      ) : null}
    </NotificationsContext>
  );
}

function EnvironmentNotificationSource(props: {
  readonly environment: EnvironmentPresentation;
  readonly threads: ReadonlyArray<EnvironmentThreadShell>;
  readonly onReport: (id: EnvironmentId, report: NoticeReport | null) => void;
  readonly onNew: (notices: ReadonlyArray<MobileNotice>) => void;
}) {
  const { environment, threads, onReport, onNew } = props;
  const id = environment.environmentId;
  const connected = environment.connection.phase === "connected";
  const directorOn =
    environment.serverConfig !== null && hasDirector({ serverConfig: environment.serverConfig });
  const approvalsOn = environment.serverConfig?.environment.capabilities.agentTasks === true;
  const board = useEnvironmentQuery(
    connected && directorOn
      ? serverEnvironment.directorBoardLive({ environmentId: id, input: {} })
      : null,
  );
  const approvals = useEnvironmentQuery(
    connected && approvalsOn
      ? serverEnvironment.agentApprovalsLive({ environmentId: id, input: {} })
      : null,
  );
  const device = useDirectorDeviceState(id);
  const readiness = useEnvironmentShellReadiness(id);
  useEffect(() => {
    if (connected && readiness.status === "live") return registerForegroundNotifications(id);
  }, [connected, id, readiness.status]);
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!directorOn) return;
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [directorOn]);
  const threadRows = useMemo(
    () =>
      threadNotices(
        threads.filter((thread) => thread.environmentId === id),
        device.inboxState,
      ),
    [device.inboxState, id, threads],
  );
  const directorRows = useMemo(
    () =>
      nonThreadNotices(
        id,
        board.data
          ? directorNeeds(board.data, {
              asideKeys: device.aside,
              voiceDone: device.voiceDone,
              notNowKeys: device.notNow,
              nowMs: now,
            })
          : [],
        [],
        device.inboxState,
      ),
    [board.data, device.aside, device.inboxState, device.notNow, device.voiceDone, id, now],
  );
  const approvalRows = useMemo(
    () => nonThreadNotices(id, [], approvals.data?.approvals ?? [], device.inboxState),
    [approvals.data, device.inboxState, id],
  );
  const previous = useRef<Array<ReadonlyMap<string, string> | null>>([null, null, null]);
  useEffect(() => {
    const groups = [threadRows, directorRows, approvalRows];
    const ready = [readiness.status === "live", board.data !== null, approvals.data !== null];
    const fresh: MobileNotice[] = [];
    for (let index = 0; index < groups.length; index++) {
      if (!connected || !ready[index]) {
        previous.current[index] = null;
        continue;
      }
      const events = newNoticeEvents(previous.current[index] ?? null, groups[index]!);
      previous.current[index] = events.next;
      fresh.push(...events.fresh);
    }
    if (fresh.length) onNew(fresh);
  }, [
    approvalRows,
    approvals.data,
    board.data,
    connected,
    directorRows,
    onNew,
    readiness.status,
    threadRows,
  ]);
  useEffect(() => {
    onReport(id, {
      notices: [...threadRows, ...directorRows, ...approvalRows],
      loading:
        connected &&
        ((readiness.status !== "live" && !readiness.hasError) ||
          (directorOn && board.data === null && board.error === null) ||
          (approvalsOn && approvals.data === null && approvals.error === null)),
      error: readiness.hasError || board.error !== null || approvals.error !== null,
    });
  }, [
    approvalRows,
    approvals.data,
    approvals.error,
    approvalsOn,
    board.data,
    board.error,
    connected,
    directorOn,
    directorRows,
    id,
    onReport,
    readiness.hasError,
    readiness.status,
    threadRows,
  ]);
  useEffect(() => () => onReport(id, null), [id, onReport]);
  return null;
}

function NotificationBanner(props: {
  readonly notice: MobileNotice;
  readonly onOpen: () => void;
  readonly onDismiss: () => void;
}) {
  const insets = useSafeAreaInsets();
  return (
    <OverlayPortal>
      <View
        className="absolute inset-x-3 flex-row items-center rounded-2xl border border-border bg-grouped-card p-2"
        style={{ top: insets.top + 8 }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${props.notice.label}. ${props.notice.title}. Open Notification`}
          onPress={props.onOpen}
          className="min-h-12 flex-1 gap-1 p-3"
        >
          <Text className="font-t3-bold text-primary-text">{props.notice.label}</Text>
          <Text className="text-foreground" numberOfLines={2}>
            {props.notice.title}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Dismiss Notification"
          onPress={props.onDismiss}
          className="min-h-12 min-w-12 items-center justify-center px-3"
        >
          <Text className="text-foreground-muted">Dismiss</Text>
        </Pressable>
      </View>
    </OverlayPortal>
  );
}
