import { directorCompany, type DirectorCompany } from "@t3tools/shared/director2Board";
import { parseClockMinutes } from "@t3tools/shared/threadNotificationPolicy";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type {
  ProviderInstanceId,
  SidebarProjectGroupingMode,
  SidebarProjectSortOrder,
} from "@t3tools/contracts";
import type { ComposerEnterBehavior } from "../lib/composerEnterBehavior";
import {
  NOTIFY_MIN_RUN_SECONDS_CHOICES,
  type NotifyMinRunSeconds,
} from "@t3tools/contracts/settings";
import type { FollowUpBehavior } from "../lib/followUpBehavior";
import { parseInboxPending, type InboxPending } from "../lib/inboxPending";
import { MOBILE_THEME_IDS, type MobileThemeId, type MobileThemeMode } from "../lib/mobileTheme";
import * as MobileDatabase from "./mobile-database";
import * as MobileSecureStorage from "./mobile-secure-storage";
import { MobileStorageDecodeError, MobileStorageEncodeError } from "./mobile-storage";

import { isSessionFilter, type SessionFilter } from "../lib/sessionFilter";

const PREFERENCES_KEY = "t3code.preferences";
const PREFERENCES_FALLBACK_KEY = "t3code.preferences.fallback";

/** The relay keeps at most this many muted threads per phone; the oldest go first. */
export const MAX_MUTED_THREADS = 200;

export const sameThread = (
  a: { readonly environmentId: string; readonly threadId: string },
  b: { readonly environmentId: string; readonly threadId: string },
) => a.environmentId === b.environmentId && a.threadId === b.threadId;

/** The muted list with `thread` added or removed; the oldest fall off past the relay's cap. */
export function toggleMutedThread(
  muted: Preferences["mutedThreads"],
  thread: { readonly environmentId: string; readonly threadId: string },
): NonNullable<Preferences["mutedThreads"]> {
  const current = muted ?? [];
  if (current.some((entry) => sameThread(entry, thread)))
    return current.filter((entry) => !sameThread(entry, thread));
  return [...current, { environmentId: thread.environmentId, threadId: thread.threadId }].slice(
    -MAX_MUTED_THREADS,
  );
}

export interface Preferences {
  readonly liveActivitiesEnabled?: boolean;
  /** Agent notifications sent by paired servers themselves, without CodeWrench Connect. */
  readonly deviceNotificationsEnabled?: boolean;
  /** Finished threads notify only when the run took at least this many seconds; 0 is every one. */
  readonly notifyMinRunSeconds?: NotifyMinRunSeconds;
  /** Which agent events push to this phone. Absent is on. */
  readonly notifyOnApproval?: boolean;
  readonly notifyOnInput?: boolean;
  readonly notifyOnCompletion?: boolean;
  readonly notifyOnFailure?: boolean;
  /** The Director's own questions and approvals; on until turned off. */
  readonly notifyOnDirectorAsk?: boolean;
  /** Finished threads stay silent between these "HH:MM" times on this phone's clock; null is off. */
  readonly notifyQuietHours?: { readonly start: string; readonly end: string } | null;
  /** Threads muted on this phone: no notification of any kind for them. */
  readonly mutedThreads?: ReadonlyArray<{
    readonly environmentId: string;
    readonly threadId: string;
  }>;
  readonly themeId?: MobileThemeId;
  readonly lightThemeId?: MobileThemeId;
  readonly darkThemeId?: MobileThemeId;
  readonly themeMode?: MobileThemeMode;
  readonly baseFontSize?: number;
  readonly terminalFontSize?: number | null;
  readonly markdownFontSize?: number;
  readonly codeFontSize?: number | null;
  readonly codeWordBreak?: boolean;
  readonly connectOnboardingOptOutAccounts?: ReadonlyArray<string>;
  readonly dismissedCloudEnvironmentsByAccount?: Readonly<Record<string, ReadonlyArray<string>>>;
  readonly collapsedProjectGroups?: readonly string[];
  /** What the Return key does in the composer on a hardware keyboard. iOS only. */
  readonly composerEnterBehavior?: ComposerEnterBehavior;
  /**
   * Device-local mirror of the web `followUpBehavior` client setting: whether a
   * message sent during a running turn queues behind it or steers it.
   */
  readonly followUpBehavior?: FollowUpBehavior;
  /** @deprecated Kept temporarily so older OTA bundles retain the selected mode. */
  readonly projectGroupingEnabled?: boolean;
  readonly projectGroupingMode?: SidebarProjectGroupingMode;
  /** Device-local counterpart of desktop's `planModeEnabled` legacy flag. */
  readonly planModeEnabled?: boolean;
  /** Model favorites belong to this device, like the web client setting. */
  readonly modelFavorites?: ReadonlyArray<{
    readonly provider: ProviderInstanceId;
    readonly model: string;
  }>;
  /** Shared by Home and the in-thread sidebar on this device. */
  readonly sessionFilter?: SessionFilter;
  /** Leaves scheduled and Director threads that need nothing out of the lists. On unless false. */
  readonly hideAutomation?: boolean;
  /** Project sort order on this device ("updated_at" | "created_at"), synced with Desktop. */
  readonly projectSortOrder?: Exclude<SidebarProjectSortOrder, "manual">;
  /** Home's environment and project scope, kept between launches. Null is "all". */
  readonly homeEnvironmentId?: string | null;
  readonly homeProjectKey?: string | null;
  /** Fresh keys reset both shelves to collapsed when users update. */
  readonly threadListSettledShelfExpanded?: boolean;
  readonly threadListSnoozedShelfExpanded?: boolean;
  readonly homeNeedsYouExpanded?: boolean;
  readonly threadSortOrder?: "attention" | "manual" | "recent";
  /**
   * Where put-aside suggestions and done voice asks lived before they moved to the server
   * (`inboxPending`). Read once to move them, then left empty.
   */
  readonly directorSuggestionsAside?: ReadonlyArray<string>;
  readonly directorCompany?: DirectorCompany;
  readonly directorVoiceAsksDone?: ReadonlyArray<number>;
  /** Inbox changes made on this phone and not yet saved on each server. */
  readonly inboxPending?: InboxPending;
}

export class MobilePreferencesLoadError extends Schema.TaggedError<MobilePreferencesLoadError>()(
  "MobilePreferencesLoadError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to load mobile preferences.";
  }
}

export class MobilePreferencesSaveError extends Schema.TaggedError<MobilePreferencesSaveError>()(
  "MobilePreferencesSaveError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Failed to save mobile preferences.";
  }
}

interface PreferencesFallback {
  readonly payload: string;
  readonly updatedAt: number;
  readonly preferences: Preferences;
}

export class MobilePreferencesStore extends Context.Service<
  MobilePreferencesStore,
  {
    readonly load: Effect.Effect<Preferences, MobilePreferencesLoadError>;
    readonly savePatch: (
      patch: Partial<Preferences>,
    ) => Effect.Effect<Preferences, MobilePreferencesSaveError>;
    readonly update: (
      transform: (current: Preferences) => Partial<Preferences>,
    ) => Effect.Effect<Preferences, MobilePreferencesSaveError>;
  }
>()("@t3tools/mobile/persistence/MobilePreferencesStore") {}

function sanitizePreferences(parsed: Preferences): Preferences {
  const preferences: {
    liveActivitiesEnabled?: boolean;
    deviceNotificationsEnabled?: boolean;
    notifyMinRunSeconds?: NotifyMinRunSeconds;
    notifyOnApproval?: boolean;
    notifyOnInput?: boolean;
    notifyOnCompletion?: boolean;
    notifyOnFailure?: boolean;
    notifyOnDirectorAsk?: boolean;
    notifyQuietHours?: Preferences["notifyQuietHours"];
    mutedThreads?: Preferences["mutedThreads"];
    themeId?: MobileThemeId;
    lightThemeId?: MobileThemeId;
    darkThemeId?: MobileThemeId;
    themeMode?: MobileThemeMode;
    baseFontSize?: number;
    terminalFontSize?: number | null;
    markdownFontSize?: number;
    codeFontSize?: number | null;
    codeWordBreak?: boolean;
    connectOnboardingOptOutAccounts?: ReadonlyArray<string>;
    dismissedCloudEnvironmentsByAccount?: Readonly<Record<string, ReadonlyArray<string>>>;
    collapsedProjectGroups?: readonly string[];
    composerEnterBehavior?: ComposerEnterBehavior;
    followUpBehavior?: FollowUpBehavior;
    projectGroupingEnabled?: boolean;
    projectGroupingMode?: SidebarProjectGroupingMode;
    planModeEnabled?: boolean;
    modelFavorites?: Preferences["modelFavorites"];
    sessionFilter?: SessionFilter;
    hideAutomation?: boolean;
    projectSortOrder?: Exclude<SidebarProjectSortOrder, "manual">;
    homeEnvironmentId?: string | null;
    homeProjectKey?: string | null;
    threadListSettledShelfExpanded?: boolean;
    threadListSnoozedShelfExpanded?: boolean;
    homeNeedsYouExpanded?: boolean;
    threadSortOrder?: "attention" | "manual" | "recent";
    directorSuggestionsAside?: ReadonlyArray<string>;
    directorCompany?: DirectorCompany;
    directorVoiceAsksDone?: ReadonlyArray<number>;
    inboxPending?: InboxPending;
  } = {};

  if (parsed.directorCompany !== undefined)
    preferences.directorCompany = directorCompany(parsed.directorCompany);
  if (parsed.inboxPending !== undefined) {
    preferences.inboxPending = parseInboxPending(parsed.inboxPending);
  }

  if (Array.isArray(parsed.directorSuggestionsAside)) {
    preferences.directorSuggestionsAside = parsed.directorSuggestionsAside.filter(
      (key): key is string => typeof key === "string",
    );
  }
  if (Array.isArray(parsed.directorVoiceAsksDone)) {
    preferences.directorVoiceAsksDone = parsed.directorVoiceAsksDone.filter(
      (sequence): sequence is number => typeof sequence === "number",
    );
  }
  if (isSessionFilter(parsed.sessionFilter)) {
    preferences.sessionFilter = parsed.sessionFilter;
  }
  if (typeof parsed.hideAutomation === "boolean") {
    preferences.hideAutomation = parsed.hideAutomation;
  }
  if (parsed.projectSortOrder === "updated_at" || parsed.projectSortOrder === "created_at") {
    preferences.projectSortOrder = parsed.projectSortOrder;
  }
  if (typeof parsed.homeEnvironmentId === "string" || parsed.homeEnvironmentId === null) {
    preferences.homeEnvironmentId = parsed.homeEnvironmentId;
  }
  if (typeof parsed.homeProjectKey === "string" || parsed.homeProjectKey === null) {
    preferences.homeProjectKey = parsed.homeProjectKey;
  }
  if (typeof parsed.liveActivitiesEnabled === "boolean") {
    preferences.liveActivitiesEnabled = parsed.liveActivitiesEnabled;
  }
  if (typeof parsed.deviceNotificationsEnabled === "boolean") {
    preferences.deviceNotificationsEnabled = parsed.deviceNotificationsEnabled;
  }
  for (const key of [
    "notifyOnApproval",
    "notifyOnInput",
    "notifyOnCompletion",
    "notifyOnFailure",
    "notifyOnDirectorAsk",
  ] as const) {
    if (typeof parsed[key] === "boolean") preferences[key] = parsed[key];
  }
  if (Array.isArray(parsed.mutedThreads)) {
    preferences.mutedThreads = parsed.mutedThreads
      .filter(
        (muted): muted is { environmentId: string; threadId: string } =>
          typeof muted === "object" &&
          muted !== null &&
          typeof muted.environmentId === "string" &&
          typeof muted.threadId === "string",
      )
      .slice(-MAX_MUTED_THREADS)
      .map((muted) => ({ environmentId: muted.environmentId, threadId: muted.threadId }));
  }
  if (parsed.notifyQuietHours === null) {
    preferences.notifyQuietHours = null;
  } else if (
    typeof parsed.notifyQuietHours === "object" &&
    parseClockMinutes(String(parsed.notifyQuietHours.start)) !== null &&
    parseClockMinutes(String(parsed.notifyQuietHours.end)) !== null
  ) {
    preferences.notifyQuietHours = {
      start: parsed.notifyQuietHours.start,
      end: parsed.notifyQuietHours.end,
    };
  }
  if (NOTIFY_MIN_RUN_SECONDS_CHOICES.some((choice) => choice === parsed.notifyMinRunSeconds)) {
    preferences.notifyMinRunSeconds = parsed.notifyMinRunSeconds;
  }
  if (
    typeof parsed.themeId === "string" &&
    (MOBILE_THEME_IDS as readonly string[]).includes(parsed.themeId)
  ) {
    preferences.themeId = parsed.themeId as MobileThemeId;
  }
  if (
    typeof parsed.lightThemeId === "string" &&
    (MOBILE_THEME_IDS as readonly string[]).includes(parsed.lightThemeId)
  ) {
    preferences.lightThemeId = parsed.lightThemeId as MobileThemeId;
  }
  if (
    typeof parsed.darkThemeId === "string" &&
    (MOBILE_THEME_IDS as readonly string[]).includes(parsed.darkThemeId)
  ) {
    preferences.darkThemeId = parsed.darkThemeId as MobileThemeId;
  }
  if (
    parsed.themeMode === "system" ||
    parsed.themeMode === "light" ||
    parsed.themeMode === "dark"
  ) {
    preferences.themeMode = parsed.themeMode;
  }
  if (typeof parsed.baseFontSize === "number") preferences.baseFontSize = parsed.baseFontSize;
  if (typeof parsed.terminalFontSize === "number" || parsed.terminalFontSize === null) {
    preferences.terminalFontSize = parsed.terminalFontSize;
  }
  if (typeof parsed.markdownFontSize === "number") {
    preferences.markdownFontSize = parsed.markdownFontSize;
  }
  if (typeof parsed.codeFontSize === "number" || parsed.codeFontSize === null) {
    preferences.codeFontSize = parsed.codeFontSize;
  }
  if (typeof parsed.codeWordBreak === "boolean") preferences.codeWordBreak = parsed.codeWordBreak;
  if (Array.isArray(parsed.connectOnboardingOptOutAccounts)) {
    preferences.connectOnboardingOptOutAccounts = parsed.connectOnboardingOptOutAccounts.filter(
      (account): account is string => typeof account === "string",
    );
  }
  if (
    typeof parsed.dismissedCloudEnvironmentsByAccount === "object" &&
    parsed.dismissedCloudEnvironmentsByAccount !== null &&
    !Array.isArray(parsed.dismissedCloudEnvironmentsByAccount)
  ) {
    const byAccount: Record<string, ReadonlyArray<string>> = {};
    for (const [accountId, envIds] of Object.entries(
      parsed.dismissedCloudEnvironmentsByAccount as Record<string, unknown>,
    )) {
      if (Array.isArray(envIds)) {
        const cleanIds = envIds.filter((id): id is string => typeof id === "string");
        if (cleanIds.length > 0) {
          byAccount[accountId] = cleanIds;
        }
      }
    }
    preferences.dismissedCloudEnvironmentsByAccount = byAccount;
  }
  if (Array.isArray(parsed.collapsedProjectGroups)) {
    preferences.collapsedProjectGroups = parsed.collapsedProjectGroups.filter(
      (key): key is string => typeof key === "string",
    );
  }
  if (parsed.composerEnterBehavior === "send" || parsed.composerEnterBehavior === "newline") {
    preferences.composerEnterBehavior = parsed.composerEnterBehavior;
  }
  if (parsed.followUpBehavior === "queue" || parsed.followUpBehavior === "steer") {
    preferences.followUpBehavior = parsed.followUpBehavior;
  }
  if (typeof parsed.projectGroupingEnabled === "boolean") {
    preferences.projectGroupingEnabled = parsed.projectGroupingEnabled;
  }
  if (
    parsed.projectGroupingMode === "repository" ||
    parsed.projectGroupingMode === "repository_path" ||
    parsed.projectGroupingMode === "separate"
  ) {
    preferences.projectGroupingMode = parsed.projectGroupingMode;
  }
  if (typeof parsed.planModeEnabled === "boolean") {
    preferences.planModeEnabled = parsed.planModeEnabled;
  }
  if (Array.isArray(parsed.modelFavorites)) {
    preferences.modelFavorites = parsed.modelFavorites.filter(
      (favorite) =>
        typeof favorite === "object" &&
        favorite !== null &&
        typeof favorite.provider === "string" &&
        favorite.provider.length > 0 &&
        typeof favorite.model === "string" &&
        favorite.model.trim().length > 0,
    );
  }
  if (typeof parsed.threadListSettledShelfExpanded === "boolean") {
    preferences.threadListSettledShelfExpanded = parsed.threadListSettledShelfExpanded;
  }
  if (typeof parsed.threadListSnoozedShelfExpanded === "boolean") {
    preferences.threadListSnoozedShelfExpanded = parsed.threadListSnoozedShelfExpanded;
  }
  if (typeof parsed.homeNeedsYouExpanded === "boolean") {
    preferences.homeNeedsYouExpanded = parsed.homeNeedsYouExpanded;
  }
  if (
    parsed.threadSortOrder === "attention" ||
    parsed.threadSortOrder === "manual" ||
    parsed.threadSortOrder === "recent"
  ) {
    preferences.threadSortOrder = parsed.threadSortOrder;
  }
  return preferences;
}

export const make = Effect.fn("MobilePreferencesStore.make")(function* () {
  const database = yield* MobileDatabase.MobileDatabase;
  const secureStorage = yield* MobileSecureStorage.MobileSecureStorage;
  const lock = yield* Semaphore.make(1);
  const lastUpdatedAt = yield* Ref.make(0);

  const parsePayload = (raw: string | null): Preferences | null => {
    if (raw === null || !raw.trim()) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      console.warn(
        "[mobile-storage] ignored invalid JSON",
        new MobileStorageDecodeError({ key: PREFERENCES_KEY, cause }),
      );
      return null;
    }
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Preferences)
      : null;
  };

  const parseFallback = (raw: string | null): PreferencesFallback | null => {
    if (raw === null || !raw.trim()) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (cause) {
      console.warn(
        "[mobile-storage] ignored invalid JSON",
        new MobileStorageDecodeError({ key: PREFERENCES_FALLBACK_KEY, cause }),
      );
      return null;
    }
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      !("payload" in parsed) ||
      typeof parsed.payload !== "string" ||
      !("updatedAt" in parsed) ||
      typeof parsed.updatedAt !== "number"
    ) {
      return null;
    }
    const preferences = parsePayload(parsed.payload);
    return preferences === null
      ? null
      : { payload: parsed.payload, updatedAt: parsed.updatedAt, preferences };
  };

  const encode = Effect.fn("MobilePreferencesStore.encode")(function* (
    key: string,
    value: unknown,
  ) {
    return yield* Effect.try({
      try: () => JSON.stringify(value),
      catch: (cause) => new MobileStorageEncodeError({ key, cause }),
    });
  });

  const nextUpdatedAt = Ref.modify(lastUpdatedAt, (last) => {
    const next = Math.max(Date.now(), last + 1);
    return [next, next] as const;
  });

  const saveJson = Effect.fn("MobilePreferencesStore.saveJson")(function* (
    payload: string,
    updatedAt?: number,
  ) {
    const timestamp = updatedAt ?? (yield* nextUpdatedAt);
    yield* Ref.update(lastUpdatedAt, (last) => Math.max(last, timestamp));
    const databaseResult = yield* Effect.result(database.savePreferencesJson(payload, timestamp));
    if (databaseResult._tag === "Failure") {
      yield* Effect.logWarning("Database unavailable; saving preferences to secure storage.").pipe(
        Effect.annotateLogs({ cause: databaseResult.failure }),
      );
      const fallback = yield* encode(PREFERENCES_FALLBACK_KEY, { payload, updatedAt: timestamp });
      yield* secureStorage.setItem(PREFERENCES_FALLBACK_KEY, fallback);
      return;
    }
    yield* secureStorage
      .removeItem(PREFERENCES_FALLBACK_KEY)
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not remove the mobile preferences fallback.").pipe(
            Effect.annotateLogs({ error }),
          ),
        ),
      );
  });

  const loadUnlocked = Effect.gen(function* () {
    const databaseResult = yield* Effect.result(database.loadPreferencesJson);
    const databaseAvailable = databaseResult._tag === "Success";
    const storedJson = databaseAvailable
      ? databaseResult.success
      : Option.none<MobileDatabase.StoredPreferencesJson>();
    if (databaseResult._tag === "Failure") {
      yield* Effect.logWarning("Database unavailable; loading fallback preferences.").pipe(
        Effect.annotateLogs({ cause: databaseResult.failure }),
      );
    }

    const fallbackResult = yield* Effect.result(secureStorage.getItem(PREFERENCES_FALLBACK_KEY));
    let fallbackJson: string | null = null;
    if (fallbackResult._tag === "Success") {
      fallbackJson = fallbackResult.success;
    } else if (Option.isNone(storedJson)) {
      return yield* fallbackResult.failure;
    } else {
      yield* Effect.logWarning("Could not inspect the mobile preferences fallback.").pipe(
        Effect.annotateLogs({ error: fallbackResult.failure }),
      );
    }

    const fallback = parseFallback(fallbackJson);
    const storedPreferences = Option.isSome(storedJson)
      ? parsePayload(storedJson.value.payload)
      : null;
    const fallbackIsNewer =
      fallback !== null &&
      (storedPreferences === null ||
        (Option.isSome(storedJson) && fallback.updatedAt > storedJson.value.updatedAt));

    let parsed: Preferences | null = null;
    if (fallbackIsNewer) {
      parsed = fallback.preferences;
      yield* Ref.update(lastUpdatedAt, (last) => Math.max(last, fallback.updatedAt));
      if (databaseAvailable) yield* saveJson(fallback.payload, fallback.updatedAt);
    } else if (storedPreferences !== null && Option.isSome(storedJson)) {
      parsed = storedPreferences;
      yield* Ref.update(lastUpdatedAt, (last) => Math.max(last, storedJson.value.updatedAt));
      if (fallbackJson !== null) {
        yield* secureStorage
          .removeItem(PREFERENCES_FALLBACK_KEY)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not remove a stale mobile preferences fallback.").pipe(
                Effect.annotateLogs({ error }),
              ),
            ),
          );
      }
    }

    if (parsed === null) {
      const legacyJson = yield* secureStorage.getItem(PREFERENCES_KEY);
      const legacyPreferences = parsePayload(legacyJson);
      parsed = legacyPreferences;
      if (legacyJson !== null && legacyPreferences !== null && databaseAvailable) {
        yield* saveJson(legacyJson);
        yield* secureStorage
          .removeItem(PREFERENCES_KEY)
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning("Could not remove migrated mobile preferences.").pipe(
                Effect.annotateLogs({ error }),
              ),
            ),
          );
      }
    }

    return parsed === null ? {} : sanitizePreferences(parsed);
  });

  const load = lock
    .withPermits(1)(loadUnlocked)
    .pipe(Effect.mapError((cause) => new MobilePreferencesLoadError({ cause })));

  const update = Effect.fn("MobilePreferencesStore.update")((transform) =>
    lock
      .withPermits(1)(
        Effect.gen(function* () {
          const current = yield* loadUnlocked;
          const patch = yield* Effect.try({
            try: () => transform(current),
            catch: (cause) => new MobilePreferencesSaveError({ cause }),
          });
          const next: Preferences = { ...current, ...patch };
          const payload = yield* encode(PREFERENCES_KEY, next);
          yield* saveJson(payload);
          return next;
        }),
      )
      .pipe(
        Effect.mapError((cause) =>
          cause instanceof MobilePreferencesSaveError
            ? cause
            : new MobilePreferencesSaveError({ cause }),
        ),
      ),
  );

  return MobilePreferencesStore.of({
    load,
    update,
    savePatch: (patch) => update(() => patch),
  });
});

export const layer = Layer.effect(MobilePreferencesStore, make());
