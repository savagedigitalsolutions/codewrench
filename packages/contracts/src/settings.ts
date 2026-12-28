import { ExternalMcpServerConfig } from "./mcpApps.ts";
import { SshDeviceHostConfigs } from "./device.ts";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";
import {
  ForwardCompatibleNullable,
  ForwardCompatibleOptional,
  OmittedWhenNull,
  ProjectId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { UsageLimitSourceId } from "./usageLimitSourceId.ts";
import { EnvironmentMachineKind, ThreadEnvMode, WorktreeSubmodules } from "./environment.ts";
import { KeybindingShortcut } from "./keybindings.ts";
import {
  CustomModelSetting,
  DEFAULT_TEXT_GENERATION_MODEL,
  DEFAULT_TEXT_GENERATION_REASONING_EFFORT,
  ProviderOptionSelections,
} from "./model.ts";
import { ModelSelection } from "./modelSelection.ts";
import {
  ScheduledTaskSchedule,
  ScheduledTaskTimeOfDay,
  ScheduledTaskWeekday,
} from "./scheduledTask.ts";
import { ProjectScript } from "./project.ts";
import { DEFAULT_RUNTIME_MODE, RuntimeMode } from "./providerPolicy.ts";
import { BrowserProfile, BrowserProfileId, DEFAULT_BROWSER_PROFILE_ID } from "./browserProfile.ts";
import {
  DEFAULT_PREVIEW_APPEARANCE,
  DEFAULT_PREVIEW_ZOOM_FACTOR,
  FILL_PREVIEW_VIEWPORT,
  PreviewAppearancePreference,
  PreviewViewportSetting,
  PreviewZoomFactor,
} from "./preview.ts";
import {
  ProviderInstanceConfig,
  ProviderInstanceId,
  type ProviderDriverKind,
} from "./providerInstance.ts";
import { PullRequestMergeMethod } from "./pullRequest.ts";
import { RoutingCapabilityProfiles } from "./routingCapabilities.ts";

// ── Client Settings (local-only) ───────────────────────────────

export const TimestampFormat = Schema.Literals(["locale", "12-hour", "24-hour"]);
export type TimestampFormat = typeof TimestampFormat.Type;
const DEFAULT_TIMESTAMP_FORMAT: TimestampFormat = "locale";

export const DiffLayout = Schema.Literals(["stacked", "split"]);
export type DiffLayout = typeof DiffLayout.Type;
const DEFAULT_DIFF_LAYOUT: DiffLayout = "stacked";

export const SidebarProjectSortOrder = Schema.Literals(["updated_at", "created_at", "manual"]);
export type SidebarProjectSortOrder = typeof SidebarProjectSortOrder.Type;
export const DEFAULT_SIDEBAR_PROJECT_SORT_ORDER: SidebarProjectSortOrder = "updated_at";

export const SidebarThreadSortOrder = Schema.Literals(["updated_at", "created_at"]);
export type SidebarThreadSortOrder = typeof SidebarThreadSortOrder.Type;
// Not exported: mobile was the last consumer of the value itself; the
// wire field keeps its decoding default below.
const DEFAULT_SIDEBAR_THREAD_SORT_ORDER: SidebarThreadSortOrder = "updated_at";

export const SidebarProjectGroupingMode = Schema.Literals([
  "repository",
  "repository_path",
  "separate",
]);
export type SidebarProjectGroupingMode = typeof SidebarProjectGroupingMode.Type;
const DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE: SidebarProjectGroupingMode = "repository";
export const MIN_SIDEBAR_THREAD_PREVIEW_COUNT = 1;
export const MAX_SIDEBAR_THREAD_PREVIEW_COUNT = 15;
export const SidebarThreadPreviewCount = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_SIDEBAR_THREAD_PREVIEW_COUNT,
    maximum: MAX_SIDEBAR_THREAD_PREVIEW_COUNT,
  }),
);
export type SidebarThreadPreviewCount = typeof SidebarThreadPreviewCount.Type;
const DEFAULT_SIDEBAR_THREAD_PREVIEW_COUNT: SidebarThreadPreviewCount = 6;
export const MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS = 1;
export const MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS = 90;
export const SidebarAutoSettleAfterDays = Schema.Number.check(
  Schema.isBetween({
    minimum: MIN_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
    maximum: MAX_SIDEBAR_AUTO_SETTLE_AFTER_DAYS,
  }),
);
export type SidebarAutoSettleAfterDays = typeof SidebarAutoSettleAfterDays.Type;
export const SidebarTextSize = Schema.Literals(["small", "default", "large"]);
export type SidebarTextSize = typeof SidebarTextSize.Type;
/**
 * The sort modes a server stores and shares across devices: "attention" sorts the thread sidebar by
 * what needs the user; "manual" follows the user's own order. Kept to these two so clients built
 * before a new mode still decode the shared settings.
 */
export const SharedSidebarThreadOrder = Schema.Literals(["attention", "manual"]);
export type SharedSidebarThreadOrder = typeof SharedSidebarThreadOrder.Type;
/** Every sidebar sort mode. "recent" (Last Updated) is kept on each device only. */
export const SidebarThreadOrder = Schema.Literals(["attention", "manual", "recent"]);
export type SidebarThreadOrder = typeof SidebarThreadOrder.Type;
/** The shortest gap between two headline alerts, so a busy day cannot buzz a phone constantly. */
const MIN_AGENT_ALERT_INTERVAL_MINUTES = 30;
const MAX_AGENT_ALERT_INTERVAL_MINUTES = 24 * 60;
/**
 * Agents tab > Updates: the morning brief, which events send a headline alert, and the check-in
 * schedule a new goal starts with. Saved and replaced as one value.
 */
export const AgentBriefSettings = Schema.Struct({
  /** Off until the user turns it on: every brief is a model run on their plan. */
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  timeOfDay: ScheduledTaskTimeOfDay.pipe(Schema.withDecodingDefault(Effect.succeed("08:00"))),
  /** 0 is Sunday. Empty means every day, as for scheduled tasks. */
  weekdays: Schema.Array(ScheduledTaskWeekday).pipe(
    Schema.withDecodingDefault(Effect.succeed([1, 2, 3, 4, 5])),
  ),
  notifyNeedsYou: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  notifyDone: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  notifyFailed: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  alertIntervalMinutes: Schema.Int.check(
    Schema.isBetween({
      minimum: MIN_AGENT_ALERT_INTERVAL_MINUTES,
      maximum: MAX_AGENT_ALERT_INTERVAL_MINUTES,
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(MIN_AGENT_ALERT_INTERVAL_MINUTES))),
  goalCheckIn: ScheduledTaskSchedule.pipe(
    Schema.withDecodingDefault(
      Effect.succeed({
        type: "fixed_time" as const,
        timeOfDay: "09:00",
        weekdays: [1, 2, 3, 4, 5],
      }),
    ),
  ),
});
export type AgentBriefSettings = typeof AgentBriefSettings.Type;
const DEFAULT_AGENT_BRIEF_SETTINGS: AgentBriefSettings = Schema.decodeSync(AgentBriefSettings)({});

export const MIN_PLANNER_EXECUTOR_ROUNDS = 1;
export const MAX_PLANNER_EXECUTOR_ROUNDS = 20;
const DEFAULT_PLANNER_EXECUTOR_ROUNDS = 8;

/**
 * Mid-turn bidirectional Planner–Executor orchestrator settings.
 * When enabled with an Executor model configured, a Planner thread delegates bounded
 * codebase exploration, edits, builds, and tests mid-turn to a warm persistent Executor
 * child session sharing the same checkout, across any configured provider pair.
 */
export const PlannerExecutorSettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Optional explicit Planner model; null uses each thread's selected model as Planner. */
  planner: Schema.NullOr(ModelSelection).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Executor model (e.g. a fast workhorse model on the same or another provider). */
  executor: Schema.NullOr(ModelSelection).pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  /** Recommended maximum Executor handoff rounds per user turn before re-evaluating. */
  maxRoundsPerTurn: Schema.Int.check(
    Schema.isBetween({
      minimum: MIN_PLANNER_EXECUTOR_ROUNDS,
      maximum: MAX_PLANNER_EXECUTOR_ROUNDS,
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_PLANNER_EXECUTOR_ROUNDS))),
});
export type PlannerExecutorSettings = typeof PlannerExecutorSettings.Type;
export const DEFAULT_PLANNER_EXECUTOR_SETTINGS: PlannerExecutorSettings = Schema.decodeSync(
  PlannerExecutorSettings,
)({});
/**
 * Director 2.0 switches. Each part ships off and is turned on by the owner, one at a time:
 * `enabled` runs the new Director, `shadow` only records what it would do, and the rest gate
 * agent computers, the shared signed-in browser, control of the owner's own Mac or Windows PC, and calling the Director by voice.
 */
export const Director2Settings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  shadow: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  computers: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** One signed-in browser on this server that every thread's web previews share. */
  sharedBrowser: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  hostControlMac: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  hostControlWindows: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * On a Director call, plain computer commands ("open Notes", "scroll down", "stop") run at once
   * on the computer the owner is speaking to, without a model. That computer's own switch above
   * has to be on too.
   */
  voiceComputer: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Plan Computer Steps With Claude. What `voiceComputer` can't do by itself is planned one step
   * at a time by Claude Sonnet 5.6, on a key of its own. What is on the screen is then sent to
   * Anthropic. Needs `voiceComputer` too. Off, which is also what leaving it out means, nothing is
   * sent. No app has a switch for it yet.
   */
  voiceComputerPlanner: Schema.optionalKey(Schema.Boolean),
  // How calls work. These have no switch in the apps, because a call should just work. Turning one
  // off here is for undoing a bad release.
  voiceDirectorCall: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Director calls keep short notes from past calls and can read knowledge pages and threads. */
  voiceDirectorMemory: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Director calls answer from saved month figures, open client proposals and the calendar. */
  voiceDirectorBusinessFacts: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * The Director says when work asked for on a call ends: one alert, and the next call opens with
   * it. Its alerts and its questions then carry a topic, so tapping one opens a call on it.
   */
  voiceDirectorReportsBack: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * The spoken style of a Director call: replies start while they are still being written, a turn
   * ends when the person sounds finished, and either side can be cut off. Off keeps the older call.
   */
  voiceDirectorConversation: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Director calls speak with the natural voice, one voice for the whole of a reply. Off keeps the
   * voice picked for calls. Works with or without `voiceDirectorConversation`.
   */
  voiceDirectorNaturalVoice: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * On an iPhone, a Director call is a phone call to iOS: it goes on behind the lock screen and
   * other apps, on any headset or car. Off, or in an app without it, keeps the call in the app.
   */
  voiceDirectorHandsFree: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** The Director may ring the owner's iPhone like a phone call. For now only Test Ring does. */
  voiceDirectorRing: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * The scout: the Director finds its own work on its heartbeat, one item per real problem, from
   * each source that is on. Stalled conversations and pull requests; leads waiting for a reply
   * (drafts only, Owner sends); failed schedules and other health problems; the agents' goals.
   */
  sessionSweep: Schema.Struct({
    mode: Schema.Literals(["dry_run", "act"]).pipe(
      Schema.withDecodingDefault(Effect.succeed("dry_run" as const)),
    ),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({ mode: "dry_run" as const }))),
  scoutThreads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  scoutLeads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  scoutHealth: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  scoutGoals: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * On by default: the scout only writes what it would add or close to the timeline. Turning it
   * off lets the sources that are on add work. A client that predates the scout saves the
   * switches without this one, which puts the scout back in its dry run, never the other way.
   */
  scoutDryRun: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * On by default: when a Claude or ChatGPT account passes 80% of its weekly limit, the Director
   * and the department owners the organisation file placed on it move to the same-family account with room, and back
   * once it has room again. Its first day only logs what it would move.
   */
  accountRebalance: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * On by default: have a fast review model take a second look at ambiguous hard-stop matches
   * (applying active standing rules) before pausing to ask Owner. Unambiguous client sends,
   * purchases, secrets and destructive production deletes always ask Owner directly.
   * Set `DIRECTOR_STOP_SECOND_READ=off` as an emergency env kill-switch.
   */
  stopSecondRead: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type Director2Settings = typeof Director2Settings.Type;
const DEFAULT_DIRECTOR2_SETTINGS: Director2Settings = Schema.decodeSync(Director2Settings)({});
/** The most entries one inbox list keeps; older ones drop off first. */
export const INBOX_STATE_LIST_LIMIT = 300;
const InboxStateEntry = Schema.Struct({
  key: TrimmedNonEmptyString.check(Schema.isMaxLength(200)),
  /** When it was put there, ISO 8601. */
  at: Schema.String.check(Schema.isMaxLength(40)),
  /** What it was read at, for bell entries: a thread or Director item that changes shows again. */
  value: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(64))),
});
export type InboxStateEntry = typeof InboxStateEntry.Type;
const InboxStateList = Schema.Array(InboxStateEntry)
  .check(Schema.isMaxLength(INBOX_STATE_LIST_LIMIT))
  .pipe(Schema.withDecodingDefault(Effect.succeed([])));
/**
 * What the owner put away, so every device shows the same inbox: task cards put off with
 * "Not now", Director suggestions put aside, voice asks marked done, and which bell entries were
 * read. Small and bounded (see `@t3tools/shared/inboxState`). Saved and replaced as one value.
 */
export const InboxState = Schema.Struct({
  notNow: InboxStateList,
  suggestionsAside: InboxStateList,
  voiceAsksDone: InboxStateList,
  bellRead: InboxStateList,
  /** "Mark All Read": every bell entry at or before this time counts as read. */
  bellReadBefore: Schema.NullOr(Schema.String.check(Schema.isMaxLength(40))).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
});
export type InboxState = typeof InboxState.Type;
export const DEFAULT_INBOX_STATE: InboxState = Schema.decodeSync(InboxState)({});
// Quiet threads tidy themselves: settled after three days, and finished agent
// threads archived two weeks later. Thousands of open threads piled up while
// both rules were opt-in. Null turns a rule off.
const DEFAULT_SIDEBAR_AUTO_SETTLE_AFTER_DAYS: SidebarAutoSettleAfterDays | null = 3;
const DEFAULT_SIDEBAR_AUTO_ARCHIVE_AFTER_DAYS: SidebarAutoSettleAfterDays | null = 14;
const DEFAULT_STALE_REQUEST_OLDER_AFTER_DAYS: SidebarAutoSettleAfterDays = 7;
const DEFAULT_STALE_REQUEST_EXPIRE_AFTER_DAYS: SidebarAutoSettleAfterDays | null = 14;
export const MIN_GLASS_OPACITY = 40;
export const MAX_GLASS_OPACITY = 100;
export const GlassOpacity = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_GLASS_OPACITY,
    maximum: MAX_GLASS_OPACITY,
  }),
);
export type GlassOpacity = typeof GlassOpacity.Type;
const DEFAULT_GLASS_OPACITY: GlassOpacity = 80;

export const MIN_APPEARANCE_CONTRAST = 50;
export const MAX_APPEARANCE_CONTRAST = 200;
export const AppearanceContrast = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_APPEARANCE_CONTRAST, maximum: MAX_APPEARANCE_CONTRAST }),
);
export type AppearanceContrast = typeof AppearanceContrast.Type;
const DEFAULT_APPEARANCE_CONTRAST: AppearanceContrast = 100;
export const MIN_PANEL_ANIMATION_DURATION_MS = 0;
export const MAX_PANEL_ANIMATION_DURATION_MS = 400;
export const PanelAnimationDurationMs = Schema.Int.check(
  Schema.isBetween({
    minimum: MIN_PANEL_ANIMATION_DURATION_MS,
    maximum: MAX_PANEL_ANIMATION_DURATION_MS,
  }),
);
export type PanelAnimationDurationMs = typeof PanelAnimationDurationMs.Type;
const DEFAULT_PANEL_ANIMATION_DURATION_MS: PanelAnimationDurationMs = 200;
/**
 * Font size preferences, in CSS pixels. The ranges are deliberately narrow:
 * the interface size scales every rem-based dimension in the app, so the
 * bounds keep layouts intact rather than offering unusable extremes.
 */
export const MIN_INTERFACE_FONT_SIZE = 12;
export const MAX_INTERFACE_FONT_SIZE = 20;
export const InterfaceFontSize = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_INTERFACE_FONT_SIZE, maximum: MAX_INTERFACE_FONT_SIZE }),
);
export type InterfaceFontSize = typeof InterfaceFontSize.Type;
export const DEFAULT_INTERFACE_FONT_SIZE: InterfaceFontSize = 16;

export const MIN_PROMPT_FONT_SIZE = 12;
export const MAX_PROMPT_FONT_SIZE = 20;
export const PromptFontSize = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_PROMPT_FONT_SIZE, maximum: MAX_PROMPT_FONT_SIZE }),
);
export type PromptFontSize = typeof PromptFontSize.Type;
export const DEFAULT_PROMPT_FONT_SIZE: PromptFontSize = 14;

export const MIN_CODE_FONT_SIZE = 10;
export const MAX_CODE_FONT_SIZE = 18;
export const CodeFontSize = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_CODE_FONT_SIZE, maximum: MAX_CODE_FONT_SIZE }),
);
export type CodeFontSize = typeof CodeFontSize.Type;
export const DEFAULT_CODE_FONT_SIZE: CodeFontSize = 13;

export const MIN_TERMINAL_FONT_SIZE = 8;
export const MAX_TERMINAL_FONT_SIZE = 20;
export const TerminalFontSize = Schema.Int.check(
  Schema.isBetween({ minimum: MIN_TERMINAL_FONT_SIZE, maximum: MAX_TERMINAL_FONT_SIZE }),
);
export type TerminalFontSize = typeof TerminalFontSize.Type;
const DEFAULT_TERMINAL_FONT_SIZE: TerminalFontSize = 12;

export const EnvironmentIdentificationMode = Schema.Literals(["artwork", "pill", "none"]);
export type EnvironmentIdentificationMode = typeof EnvironmentIdentificationMode.Type;
export const DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE: EnvironmentIdentificationMode = "artwork";

export const SnapShotKeyChord = KeybindingShortcut.check(
  Schema.makeFilter(
    (shortcut) =>
      shortcut.metaKey ||
      shortcut.ctrlKey ||
      shortcut.shiftKey ||
      shortcut.altKey ||
      shortcut.modKey ||
      "Snapshot shortcut requires a modifier.",
  ),
);
export type SnapShotKeyChord = typeof SnapShotKeyChord.Type;
export const SNAP_SHOT_MODIFIERS = ["shift", "meta", "control", "alt"] as const;
export const SnapShotModifier = Schema.Literals(SNAP_SHOT_MODIFIERS);
export type SnapShotModifier = typeof SnapShotModifier.Type;
export const SnapShotShortcut = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("both-shift-keys") }),
  Schema.Struct({ kind: Schema.Literal("modifier-pair"), modifier: SnapShotModifier }),
  SnapShotKeyChord,
]);
export type SnapShotShortcut = typeof SnapShotShortcut.Type;
export const SnapShotSound = Schema.Literals(["soft-pop", "camera-shutter"]);
export type SnapShotSound = typeof SnapShotSound.Type;
const DEFAULT_SNAP_SHOT_SOUND: SnapShotSound = "soft-pop";

export type SnapShotModifierPairShortcut = Extract<SnapShotShortcut, { readonly kind: string }>;

export function isModifierPairShortcut(
  shortcut: SnapShotShortcut,
): shortcut is SnapShotModifierPairShortcut {
  return "kind" in shortcut;
}

export function snapShotShortcutModifierPair(
  shortcut: SnapShotModifierPairShortcut,
): SnapShotModifier {
  return shortcut.kind === "both-shift-keys" ? "shift" : shortcut.modifier;
}

const APPLE_MODIFIER_LABELS: Record<SnapShotModifier, string> = {
  shift: "Shift",
  meta: "Command",
  control: "Control",
  alt: "Option",
};
const OTHER_MODIFIER_LABELS: Record<SnapShotModifier, string> = {
  shift: "Shift",
  meta: "Super",
  control: "Ctrl",
  alt: "Alt",
};

export function snapShotModifierPairLabel(modifier: SnapShotModifier, apple: boolean): string {
  const label = (apple ? APPLE_MODIFIER_LABELS : OTHER_MODIFIER_LABELS)[modifier];
  return `${label} + ${label}`;
}
const DEFAULT_SNAP_SHOT_SHORTCUT: SnapShotShortcut = {
  kind: "both-shift-keys",
};

const VOICE_KEYS = ["off", "fn", "rightOption", "rightCommand", "shortcut"] as const;
export const VoiceKey = Schema.Literals(VOICE_KEYS);
export type VoiceKey = typeof VoiceKey.Type;
/** Desktop dictation: "auto" is Apple's on-device speech when it works here, else Whisper. */
export const DictationEngineSetting = Schema.Literals(["auto", "apple", "whisper"]);
export type DictationEngineSetting = typeof DictationEngineSetting.Type;
export const VoiceKeyMode = Schema.Literals(["tap", "hold"]);
export type VoiceKeyMode = typeof VoiceKeyMode.Type;
const DEFAULT_VOICE_KEY_SHORTCUT: SnapShotKeyChord = {
  key: "v",
  metaKey: false,
  ctrlKey: true,
  shiftKey: true,
  altKey: false,
  modKey: false,
};
const DEFAULT_LOCAL_DIRECTOR_SHORTCUT: SnapShotKeyChord = {
  key: "d",
  metaKey: false,
  ctrlKey: false,
  shiftKey: true,
  altKey: true,
  modKey: false,
};

export const NotificationMode = Schema.Literals([
  "off",
  "notifications",
  "sound",
  "notifications-and-sound",
]);
export type NotificationMode = typeof NotificationMode.Type;

export const QuitConfirmationMode = Schema.Literals(["direct", "hold", "double-click"]);
export type QuitConfirmationMode = typeof QuitConfirmationMode.Type;
const DEFAULT_QUIT_CONFIRMATION_MODE: QuitConfirmationMode = "hold";

const LegacyConfirmQuit = Schema.Boolean.pipe(
  Schema.decodeTo(
    QuitConfirmationMode,
    SchemaTransformation.transform({
      decode: (confirmQuit): QuitConfirmationMode => (confirmQuit ? "hold" : "direct"),
      encode: (mode) => mode === "hold",
    }),
  ),
);

const QuitConfirmationModeSetting = Schema.Union([QuitConfirmationMode, LegacyConfirmQuit]);

/**
 * A user-chosen font family (a single name or a comma-separated list). Empty
 * means "use the app default"; clients compose their own fallback stacks.
 */
export const FontFamilyPreference = Schema.String.check(Schema.isMaxLength(200));
export type FontFamilyPreference = typeof FontFamilyPreference.Type;

/**
 * The environment's theme, set with `t3 theme set <id>`. Each client applies
 * it once per value — live when connected, on its next connect otherwise — so
 * setting it switches every client, while a theme a user picks in Settings
 * afterwards sticks until the next set. Empty means "no environment theme",
 * which is also how it is cleared.
 */
export const DefaultThemePreference = Schema.String.check(Schema.isMaxLength(64));
// Deliberately absent from ServerSettingsPatch: `t3 theme set` checks that an
// id is syntactically valid and actually resolvable, and a generic RPC patch
// would let a client write a theme no client can resolve, bypassing both.
export type DefaultThemePreference = typeof DefaultThemePreference.Type;

/**
 * Defaults for the in-app preview browser, applied whenever a tab is opened
 * without an explicit viewport/zoom/appearance — by the user opening a browser
 * tab, or by an agent calling `preview_open` with no size. Recording quality is
 * client-local for the same reason: the Chromium guest being captured belongs
 * to the desktop app.
 */
export const DEFAULT_BROWSER_VIEWPORT: PreviewViewportSetting = FILL_PREVIEW_VIEWPORT;
export const DEFAULT_BROWSER_AUTO_SHOW_FLOATING_PREVIEW = true;
export const BROWSER_RECORDING_FRAME_RATES = [30, 60] as const;
export const BrowserRecordingFrameRate = Schema.Literals(BROWSER_RECORDING_FRAME_RATES);
export type BrowserRecordingFrameRate = typeof BrowserRecordingFrameRate.Type;
export const DEFAULT_BROWSER_RECORDING_FRAME_RATE: BrowserRecordingFrameRate = 30;
/**
 * Where a clicked link goes: the OS default browser, or a tab in the in-app
 * browser beside the thread. "system" is the default because that is what
 * every link did before the setting existed.
 */
export const BrowserLinkTarget = Schema.Literals(["system", "app"]);
export type BrowserLinkTarget = typeof BrowserLinkTarget.Type;
export const DEFAULT_BROWSER_LINK_TARGET: BrowserLinkTarget = "system";

export const LoadBalancingWeights = Schema.Record(
  TrimmedNonEmptyString,
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
);

export const DiffColorScheme = Schema.Literals(["red-green", "blue-orange"]);

/** Maximum width of the chat timeline and composer on wide screens. */
export const ChatWidth = Schema.Literals(["comfortable", "wide", "full"]);
export type ChatWidth = typeof ChatWidth.Type;

/** Finished threads notify only when the run took at least this many seconds; 0 means always. */
export const NOTIFY_MIN_RUN_SECONDS_CHOICES = [0, 30, 60, 180, 600] as const;
export const NotifyMinRunSeconds = Schema.Literals(NOTIFY_MIN_RUN_SECONDS_CHOICES);
export type NotifyMinRunSeconds = typeof NotifyMinRunSeconds.Type;
export const DEFAULT_NOTIFY_MIN_RUN_SECONDS: NotifyMinRunSeconds = 60;

/** A 24-hour local clock time such as "22:00". */
export const NotifyClockTime = TrimmedString.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/));
export const DEFAULT_NOTIFY_QUIET_HOURS_START = "22:00";
export const DEFAULT_NOTIFY_QUIET_HOURS_END = "07:00";

export const ClientSettingsSchema = Schema.Struct({
  // A new install is not silent: a sound needs no system permission, and the in-app notice shows
  // while the window is in front. Banners stay opt-in because they need the system's permission.
  notificationMode: NotificationMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("sound" as const)),
  ),
  inAppNotificationsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Questions, approvals, failures and usage limits always notify; short finished runs do not. */
  notifyMinRunSeconds: NotifyMinRunSeconds.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_NOTIFY_MIN_RUN_SECONDS)),
  ),
  /** On this device, finished threads stay silent between the start and end times (device local time). */
  notifyQuietHoursEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  notifyQuietHoursStart: NotifyClockTime.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_NOTIFY_QUIET_HOURS_START)),
  ),
  notifyQuietHoursEnd: NotifyClockTime.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_NOTIFY_QUIET_HOURS_END)),
  ),
  /** Desktop: the key that starts talking from any app. Fn and the right modifiers are macOS only. */
  voiceKey: VoiceKey.pipe(Schema.withDecodingDefault(Effect.succeed("fn" as const))),
  /** Tap to start and tap to finish, or hold while talking. A recorded shortcut is always tap. */
  voiceKeyMode: VoiceKeyMode.pipe(Schema.withDecodingDefault(Effect.succeed("tap" as const))),
  voiceKeyShortcut: SnapShotKeyChord.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_VOICE_KEY_SHORTCUT)),
  ),
  dictationEngine: DictationEngineSetting.pipe(
    Schema.withDecodingDefault(Effect.succeed("auto" as const)),
  ),
  /** Finish a recording the voice key started after a pause in speech. */
  voiceAutoStop: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Wait a moment before a spoken command starts a thread, so a misheard one can be stopped. */
  voiceSendDelay: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  voiceSounds: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Desktop: opt-in toggle for Local Director voice editing without a CLI launcher flag. */
  localDirectorEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Desktop: global shortcut that starts or stops Local Director voice editing. */
  localDirectorShortcut: SnapShotKeyChord.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_LOCAL_DIRECTOR_SHORTCUT)),
  ),
  diffColorScheme: DiffColorScheme.pipe(
    Schema.withDecodingDefault(Effect.succeed("red-green" as const)),
  ),
  chatWidth: ChatWidth.pipe(Schema.withDecodingDefault(Effect.succeed("comfortable" as const))),
  // This device's copy of the shared `sidebarTextSize`, shown while the server holding the
  // shared value predates the setting and drops it.
  localSidebarTextSize: SidebarTextSize.pipe(
    Schema.withDecodingDefault(Effect.succeed("default" as const)),
  ),
  // This device's copy of the shared `sidebarThreadOrder`, same contract as the text size.
  localSidebarThreadOrder: SidebarThreadOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed("attention" as const)),
  ),
  // This device's copy of the shared `agentBrief`, shown while the server predates it.
  localAgentBrief: AgentBriefSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AGENT_BRIEF_SETTINGS)),
  ),
  loadBalancingEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  loadBalancingWeights: LoadBalancingWeights.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  appearanceContrast: AppearanceContrast.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_APPEARANCE_CONTRAST)),
  ),
  // Panel motion runs 200ms by default. The sidebar slides on the compositor, but
  // the main column and right panel still change width, which is layout work on
  // every frame; a low-power client can set this to 0 under Settings, Motion.
  panelAnimationDurationMs: PanelAnimationDurationMs.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PANEL_ANIMATION_DURATION_MS)),
  ),
  browserDefaultViewport: PreviewViewportSetting.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_VIEWPORT)),
  ),
  browserDefaultZoomFactor: PreviewZoomFactor.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PREVIEW_ZOOM_FACTOR)),
  ),
  browserDefaultAppearance: PreviewAppearancePreference.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PREVIEW_APPEARANCE)),
  ),
  browserRecordingFrameRate: BrowserRecordingFrameRate.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_RECORDING_FRAME_RATE)),
  ),
  browserRecordingShowKeyPresses: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  browserRecordingShowMousePresses: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  /**
   * Where links clicked in a thread (chat markdown, terminal output) open.
   * Only the desktop app has an in-app browser, so other clients ignore "app".
   */
  browserLinkTarget: BrowserLinkTarget.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_LINK_TARGET)),
  ),
  /**
   * Whether an agent using a preview pops the floating mini player into
   * view. Only applies when the agent didn't ask either way — an explicit
   * `open`/`show` on `preview_open` still wins, since that is the agent
   * deliberately showing or hiding its work.
   */
  browserAutoShowFloatingPreview: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_AUTO_SHOW_FLOATING_PREVIEW)),
  ),
  /**
   * User-created browser profiles. The built-in Default and Incognito profiles
   * are synthesized by `resolveBrowserProfiles`, not stored here, so they
   * cannot be renamed away or deleted.
   */
  browserProfiles: Schema.Array(BrowserProfile).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Profile new tabs open under. Falls back to Default if it no longer exists. */
  browserDefaultProfileId: BrowserProfileId.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BROWSER_PROFILE_ID)),
  ),
  // Desktop-only. Boolean values from older settings files decode to their
  // equivalent mode and encode back as the canonical string value.
  confirmQuit: QuitConfirmationModeSetting.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_QUIT_CONFIRMATION_MODE)),
  ),
  confirmThreadArchive: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  confirmThreadDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  confirmThreadUnpin: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  dismissedProviderUpdateNotificationKeys: Schema.Array(TrimmedNonEmptyString).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  diffFilesCollapsed: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  diffIgnoreWhitespace: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  diffLayout: DiffLayout.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_DIFF_LAYOUT))),
  environmentIdentificationMode: EnvironmentIdentificationMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_ENVIRONMENT_IDENTIFICATION_MODE)),
  ),
  glassOpacity: GlassOpacity.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_GLASS_OPACITY)),
  ),
  fontSizeInterface: InterfaceFontSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_INTERFACE_FONT_SIZE)),
  ),
  fontSizePrompt: PromptFontSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PROMPT_FONT_SIZE)),
  ),
  fontSizeCode: CodeFontSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_CODE_FONT_SIZE)),
  ),
  fontSizeTerminal: TerminalFontSize.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TERMINAL_FONT_SIZE)),
  ),
  fontFamilyCode: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  fontFamilyComposer: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  fontFamilySans: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  fontFamilyTerminal: FontFamilyPreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  // Grayscale `-webkit-font-smoothing: antialiased` (thinner strokes);
  // disabling restores the platform's heavier default. No effect off macOS.
  fontSmoothing: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // When the first-run welcome wizard finished (or was skipped), as an ISO
  // timestamp. `null` alone does not mean "show the wizard" — every install
  // that predates this field decodes to `null` — so the gate also requires an
  // empty workspace before it treats the client as a fresh install.
  onboardingCompletedAt: Schema.NullOr(Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  persistComposerContextStrip: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  // Model favorites. Historically keyed by provider kind, now
  // widened to `ProviderInstanceId` so users can favorite a specific model
  // on a custom provider instance (e.g. "Codex Personal · gpt-5") without
  // the UI collapsing it into the same bucket as the default Codex. The
  // widening is backward-compatible by construction: prior provider-kind
  // strings satisfy the `ProviderInstanceId` slug schema, so previously
  // persisted favorites decode unchanged and continue to point at the
  // default instance for their kind (because `defaultInstanceIdForDriver(kind)`
  // uses the same slug). The field name is kept as `provider` for storage
  // stability; new call sites should treat the value as an instance id.
  favorites: Schema.Array(
    Schema.Struct({
      provider: ProviderInstanceId,
      model: TrimmedNonEmptyString,
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  providerModelPreferences: Schema.Record(
    ProviderInstanceId,
    Schema.Struct({
      hiddenModels: Schema.Array(Schema.String).pipe(
        Schema.withDecodingDefault(Effect.succeed([])),
      ),
      modelOrder: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
    }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  pullRequestMergeMethodOverrides: Schema.Record(
    TrimmedNonEmptyString,
    PullRequestMergeMethod,
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  // Show the Build/Plan toggle and /plan and /default commands by default.
  planModeEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Absent in old full-object saves, where false could just be the shipped default.
  planModeDefaultMigrated: Schema.optionalKey(Schema.Boolean),
  // Legacy context window meter. The composer hides it by default; users who
  // still want the old usage indicator can restore it from Settings.
  contextWindowMeterEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Desktop resting composer: scrolling an existing thread's conversation
  // settles the composer into its single-line layout. Losing focus never does.
  composerCollapseOnScroll: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Rich text is the default; users can opt out for literal Markdown editing.
  composerRichTextEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Greyed-out predicted next reply in an empty composer after a turn finishes.
  // Tab accepts it into the draft; it is never sent on its own. Each suggestion
  // costs one text-generation call on the configured text-generation model.
  replySuggestionsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  sendShortcut: Schema.Literals(["enter", "mod-enter-multiline", "mod-enter"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("enter")),
  ),
  followUpBehavior: Schema.Literals(["queue", "steer"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("queue")),
  ),
  proactivePanelsEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  showSkillsInSlashMenu: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Legacy sidebar (the original per-project tree). Deliberately a fresh key
  // (was `sidebarV2Enabled` + `sidebarV2ConfiguredByUser`): decoding drops the
  // old keys, so everyone, including prior beta opt-outs, resets to the new
  // default sidebar.
  legacySidebarEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  // Beta: working and monitoring threads fold into a Working shelf and return
  // to the top of the inbox once they need the user. The inbox then orders by
  // time, so manual placement there is ignored (and kept) while it is on.
  sidebarWorkingShelfEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  // The home screen lists open sessions by what they need. Off brings back the earlier layout,
  // which opens on a new draft.
  workspaceInboxEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  sidebarProjectGroupingMode: SidebarProjectGroupingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE)),
  ),
  sidebarProjectGroupingOverrides: Schema.Record(
    TrimmedNonEmptyString,
    SidebarProjectGroupingMode,
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  sidebarProjectSortOrder: SidebarProjectSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_PROJECT_SORT_ORDER)),
  ),
  sidebarThreadSortOrder: SidebarThreadSortOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_SORT_ORDER)),
  ),
  sidebarThreadPreviewCount: SidebarThreadPreviewCount.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_THREAD_PREVIEW_COUNT)),
  ),
  timestampFormat: TimestampFormat.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_TIMESTAMP_FORMAT)),
  ),
  snapShotEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  snapShotIncludeAccessibility: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  snapShotShortcut: SnapShotShortcut.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SNAP_SHOT_SHORTCUT)),
  ),
  snapShotPlaySound: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  snapShotSound: SnapShotSound.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SNAP_SHOT_SOUND)),
  ),
  snapShotFlash: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  snapShotAnimations: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  wordWrap: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type ClientSettings = typeof ClientSettingsSchema.Type;

/** Old full-object saves cannot distinguish the default false from a deliberate opt-out.
 * Enable controls once; the marker preserves choices made after this migration.
 * Mobile uses sparse preference patches and does not need this migration.
 */
export function migrateClientPlanModeDefault(settings: ClientSettings): ClientSettings {
  return settings.planModeDefaultMigrated === true
    ? settings
    : { ...settings, planModeEnabled: true, planModeDefaultMigrated: true };
}

export const DEFAULT_CLIENT_SETTINGS: ClientSettings = migrateClientPlanModeDefault(
  Schema.decodeSync(ClientSettingsSchema)({}),
);

// ── Server Settings (server-authoritative) ────────────────────

const UsageModelTokenPrice = Schema.Number.check(
  Schema.isFinite(),
  Schema.isGreaterThanOrEqualTo(0),
);

/** USD per million tokens. Omitted cache rates use the input rate. */
export const UsageModelPriceOverride = Schema.Struct({
  inputCostPerMillionTokens: UsageModelTokenPrice,
  outputCostPerMillionTokens: UsageModelTokenPrice,
  cacheReadCostPerMillionTokens: Schema.optionalKey(UsageModelTokenPrice),
  cacheWriteCostPerMillionTokens: Schema.optionalKey(UsageModelTokenPrice),
});
export type UsageModelPriceOverride = typeof UsageModelPriceOverride.Type;

const makeBinaryPathSetting = (fallback: string) =>
  TrimmedString.pipe(
    Schema.decodeTo(
      Schema.String,
      SchemaTransformation.transformEffect({
        decode: (value) => Effect.succeed(value || fallback),
        encode: (value) => Effect.succeed(value),
      }),
    ),
    Schema.withDecodingDefault(Effect.succeed(fallback)),
  );

export type ProviderSettingsFormControl = "text" | "password" | "textarea" | "switch" | "select";

export interface ProviderSettingsFormOption {
  readonly value: string;
  readonly label: string;
}

export interface ProviderSettingsFormAnnotation {
  readonly control?: ProviderSettingsFormControl | undefined;
  readonly placeholder?: string | undefined;
  readonly hidden?: boolean | undefined;
  readonly clearWhenEmpty?: "omit" | "persist" | undefined;
  /** Choices for a `select` control. The first entry is the default. */
  readonly options?: ReadonlyArray<ProviderSettingsFormOption> | undefined;
}

export interface ProviderSettingsFormSchemaAnnotation {
  readonly order?: readonly string[] | undefined;
}

declare module "effect/Schema" {
  namespace Annotations {
    interface Annotations {
      readonly providerSettingsForm?: ProviderSettingsFormAnnotation | undefined;
      readonly providerSettingsFormSchema?: ProviderSettingsFormSchemaAnnotation | undefined;
    }
  }
}

export type ProviderSettingsOrder<Fields extends Schema.Struct.Fields> = readonly Extract<
  keyof Fields,
  string
>[];

function makeProviderSettingsSchema<const Fields extends Schema.Struct.Fields>(
  fields: Fields,
  options?: {
    readonly order?: ProviderSettingsOrder<Fields> | undefined;
  },
): Schema.Struct<Fields> {
  return Schema.Struct(fields).pipe(
    Schema.annotate({
      providerSettingsFormSchema:
        options?.order === undefined ? undefined : { order: options.order },
    }),
  );
}

// Opt-in transport for a pinned free Responses endpoint. Admission is separate
// from automatic route qualification; this setting grants no dispatch permission.
const OpenRouterFreeRoute = Schema.Struct({
  model: TrimmedString.check(Schema.isPattern(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+:free$/)),
  endpoint: TrimmedString.check(Schema.isPattern(/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_./-]+$/)),
});

export const CodexSettings = makeProviderSettingsSchema(
  {
    openRouterFree: Schema.optionalKey(OpenRouterFreeRoute).pipe(
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    setupMode: Schema.optionalKey(Schema.Literals(["managed", "existing"])).pipe(
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("codex").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Codex binary used by this instance.",
        providerSettingsForm: { placeholder: "codex", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "CODEX_HOME path",
        description: "Custom Codex home and config directory.",
        providerSettingsForm: {
          placeholder: "~/.codex",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    shadowHomePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Shadow home path",
        description:
          "Account-specific Codex home. Keeps auth.json separate while sharing state from CODEX_HOME.",
        providerSettingsForm: {
          placeholder: "~/.codex-t3/personal",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    launchArgs: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Additional CLI arguments passed to codex app-server on session start.",
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "homePath", "shadowHomePath", "launchArgs"],
  },
);
export type CodexSettings = typeof CodexSettings.Type;

// Empty, or an integer from 100,000 to 1,000,000. Shared by the full
// Claude settings schema and its patch so an out-of-range value fails at
// the update that introduced it.
const CLAUDE_AUTO_COMPACT_WINDOW_PATTERN = /^(?:|[1-9]\d{5}|1000000)$/;
// Re-sending context is most of Claude usage, so threads compact near 200K by
// default; the adapter also caps this at 80% of the model's window.
const DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW = "200000";

export const ClaudeSettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("claude").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Claude binary used by this instance.",
        providerSettingsForm: { placeholder: "claude", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "CLAUDE_CONFIG_DIR path",
        description:
          "Custom Claude home and config directory. Keeps .claude.json and .claude separate.",
        providerSettingsForm: { placeholder: "~/.claude", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    launchArgs: Schema.String.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Additional CLI arguments passed on session start.",
        providerSettingsForm: {
          placeholder: "e.g. --chrome",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    autoCompactWindow: TrimmedString.check(
      Schema.isPattern(CLAUDE_AUTO_COMPACT_WINDOW_PATTERN),
    ).pipe(
      Schema.withDecodingDefault(Effect.succeed(DEFAULT_CLAUDE_AUTO_COMPACT_WINDOW)),
      Schema.annotateKey({
        title: "Auto-compact after",
        description:
          "Compact after 100,000 to 1,000,000 tokens (default 200,000), or at 80% of the model's window if that comes first.",
        providerSettingsForm: {
          placeholder: "e.g. 200000",
          clearWhenEmpty: "omit",
        },
      }),
    ),
  },
  {
    order: ["binaryPath", "homePath", "autoCompactWindow", "launchArgs"],
  },
);
export type ClaudeSettings = typeof ClaudeSettings.Type;

export const CursorSettings = makeProviderSettingsSchema(
  {
    // Off by default like Grok and OpenCode. Users opt in from Settings.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    // Keep V1's CLI configuration when V2 rewrites the shared settings file.
    // V2's Cursor SDK does not use these fields.
    binaryPath: Schema.optionalKey(TrimmedString).pipe(
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    apiEndpoint: Schema.optionalKey(TrimmedString).pipe(
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: [],
  },
);
export type CursorSettings = typeof CursorSettings.Type;

export const GrokSettings = makeProviderSettingsSchema(
  {
    // Off by default (like Cursor and OpenCode): the binding is not yet
    // stable enough to probe on every install. Users opt in from Settings.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("grok").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Grok CLI binary.",
        providerSettingsForm: { placeholder: "grok", clearWhenEmpty: "omit" },
      }),
    ),
    homePath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Account folder",
        description:
          "Where this Grok sign-in is kept. Give each Grok account its own folder to use more than one.",
        providerSettingsForm: { placeholder: "~/.grok", clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "homePath"],
  },
);
export type GrokSettings = typeof GrokSettings.Type;

/**
 * Antigravity ACP auth methods. Personal and Enterprise open a Google sign-in
 * in the browser. The API key and Agent Platform methods take credentials from
 * the instance config and never open a browser.
 */
export const ANTIGRAVITY_AUTH_METHODS = [
  { value: "oauth-personal", label: "Google account" },
  { value: "oauth-business", label: "Gemini Enterprise" },
  { value: "gemini-api-key", label: "Gemini API key" },
  { value: "agent-platform", label: "Agent Platform (Vertex AI)" },
] as const satisfies ReadonlyArray<ProviderSettingsFormOption>;
export const AntigravityAuthMethod = Schema.Literals(
  ANTIGRAVITY_AUTH_METHODS.map((method) => method.value),
);
export type AntigravityAuthMethod = typeof AntigravityAuthMethod.Type;

export const AntigravitySettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    authMethod: AntigravityAuthMethod.pipe(
      Schema.withDecodingDefault(Effect.succeed("oauth-personal" as const)),
      Schema.annotateKey({
        title: "Sign-in method",
        description:
          "Google accounts use your subscription; API keys and Agent Platform bill usage.",
        providerSettingsForm: {
          control: "select",
          options: ANTIGRAVITY_AUTH_METHODS,
          clearWhenEmpty: "omit",
        },
      }),
    ),
    apiKey: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "API key",
        description: "Gemini or Vertex AI express key. Stored in plain text.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Optional",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    gcpProject: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "GCP project",
        description:
          "Required for Gemini Enterprise. Agent Platform uses it when no API key is set.",
        providerSettingsForm: { placeholder: "my-project-id", clearWhenEmpty: "omit" },
      }),
    ),
    gcpLocation: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "GCP location",
        description: "Region for Gemini Enterprise or Agent Platform.",
        providerSettingsForm: { placeholder: "us-central1", clearWhenEmpty: "omit" },
      }),
    ),
    binaryPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Binary path",
        description: "Custom ACP executable. Leave empty to select automatically.",
        providerSettingsForm: { placeholder: "Automatic", clearWhenEmpty: "persist" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  { order: ["authMethod", "apiKey", "gcpProject", "gcpLocation", "binaryPath"] },
);
export type AntigravitySettings = typeof AntigravitySettings.Type;

export const PiSettings = makeProviderSettingsSchema(
  {
    // Off by default like Cursor and Grok. Users opt in from Settings.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("pi").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the Pi coding agent binary.",
        providerSettingsForm: { placeholder: "pi", clearWhenEmpty: "omit" },
      }),
    ),
    launchArgs: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Launch arguments",
        description: "Additional CLI arguments passed to pi --mode rpc on session start.",
        providerSettingsForm: { clearWhenEmpty: "omit" },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "launchArgs"],
  },
);
export type PiSettings = typeof PiSettings.Type;

export const AcpRegistryDistributionPreference = Schema.Literals(["auto", "binary", "npx", "uvx"]);
export type AcpRegistryDistributionPreference = typeof AcpRegistryDistributionPreference.Type;

export const AcpRegistrySettings = makeProviderSettingsSchema(
  {
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(true)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    agentId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Registry agent ID",
        description: "Agent identifier from the official ACP Registry, for example 'devin'.",
        providerSettingsForm: { placeholder: "devin", clearWhenEmpty: "persist" },
      }),
    ),
    commandPath: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Executable override",
        description:
          "Optional local executable to use instead of installing the registry distribution. Registry arguments and environment are still applied.",
        providerSettingsForm: { placeholder: "Registry default", clearWhenEmpty: "omit" },
      }),
    ),
    authMethodId: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Authentication method",
        description:
          "Optional ACP authentication method ID. By default, the first agent-managed method is selected.",
        providerSettingsForm: { placeholder: "auto", clearWhenEmpty: "omit" },
      }),
    ),
    distribution: AcpRegistryDistributionPreference.pipe(
      Schema.withDecodingDefault(Effect.succeed("auto")),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    customModels: Schema.Array(Schema.String).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["agentId", "commandPath", "authMethodId"],
  },
);
export type AcpRegistrySettings = typeof AcpRegistrySettings.Type;

export const OpenCodeSettings = makeProviderSettingsSchema(
  {
    // Off by default (like Cursor and Grok): the binding is not yet stable
    // enough to probe on every install. Users opt in from Settings.
    enabled: Schema.Boolean.pipe(
      Schema.withDecodingDefault(Effect.succeed(false)),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
    binaryPath: makeBinaryPathSetting("opencode").pipe(
      Schema.annotateKey({
        title: "Binary path",
        description: "Path to the OpenCode binary.",
        providerSettingsForm: {
          placeholder: "opencode",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server URL",
        description: "Leave blank to let CodeWrench spawn the server when needed.",
        providerSettingsForm: {
          placeholder: "http://127.0.0.1:4096",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    serverPassword: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server password",
        description: "Stored in plain text on disk.",
        providerSettingsForm: {
          control: "password",
          placeholder: "Optional",
          clearWhenEmpty: "omit",
        },
      }),
    ),
    customModels: Schema.Array(CustomModelSetting).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
      Schema.annotateKey({ providerSettingsForm: { hidden: true } }),
    ),
  },
  {
    order: ["binaryPath", "serverUrl", "serverPassword"],
  },
);
export type OpenCodeSettings = typeof OpenCodeSettings.Type;

/**
 * A read-only quota source outside this environment's provider CLIs. The
 * only kind today is a CLIProxyAPI hub, whose management API reports the
 * windows of every pooled account. The key travels in settings for now, like
 * provider environment secrets; it is redacted before reaching a client.
 */
export const UsageLimitSourceConfig = Schema.Struct({
  kind: Schema.Literal("cliproxy"),
  label: Schema.optional(TrimmedNonEmptyString),
  url: TrimmedNonEmptyString,
  managementKey: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type UsageLimitSourceConfig = typeof UsageLimitSourceConfig.Type;

/**
 * Bitbucket API credentials for this environment, used before the
 * `T3CODE_BITBUCKET_*` environment variables. The tokens live in the server's
 * secret store; settings and clients only see a redaction marker when one is
 * set. The access token wins when both kinds are configured.
 */
export const BitbucketSettings = Schema.Struct({
  email: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  accessToken: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  apiToken: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type BitbucketSettings = typeof BitbucketSettings.Type;

export const ObservabilitySettings = Schema.Struct({
  otlpTracesUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  otlpMetricsUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  otlpLogsUrl: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
});
export type ObservabilitySettings = typeof ObservabilitySettings.Type;

export const SourceControlWritingStyleMode = Schema.Literals([
  "repo_conventions",
  "conventional_commits",
  "custom",
]);
export type SourceControlWritingStyleMode = typeof SourceControlWritingStyleMode.Type;

export const SourceControlWritingStyleSettings = Schema.Struct({
  mode: SourceControlWritingStyleMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("repo_conventions" as const)),
  ),
  customInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  followChangeRequestTemplates: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
});
export type SourceControlWritingStyleSettings = typeof SourceControlWritingStyleSettings.Type;

export const BranchNamingMode = Schema.Literals(["static", "semantic", "custom"]);
export type BranchNamingMode = typeof BranchNamingMode.Type;

export interface BranchNamingOptions {
  mode: BranchNamingMode;
  prefix: string;
  instructions: string;
}

export const DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL = Duration.seconds(30);
export const DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL = Duration.minutes(5);

export const BackgroundActivityProfile = Schema.Literals([
  "balanced",
  "performance",
  "battery-saver",
]);
export type BackgroundActivityProfile = typeof BackgroundActivityProfile.Type;
export const DEFAULT_BACKGROUND_ACTIVITY_PROFILE: BackgroundActivityProfile = "balanced";

export const BackgroundActivityProfileSelection = Schema.Literals([
  "balanced",
  "performance",
  "battery-saver",
  "custom",
]);
export type BackgroundActivityProfileSelection = typeof BackgroundActivityProfileSelection.Type;

export const BackgroundActivityOverrides = Schema.Struct({
  automaticGitFetchInterval: Schema.optionalKey(Schema.DurationFromMillis),
  providerHealthRefreshInterval: Schema.optionalKey(Schema.DurationFromMillis),
  hostPowerMonitorActiveInterval: Schema.optionalKey(Schema.DurationFromMillis),
  hostPowerMonitorIdleInterval: Schema.optionalKey(Schema.DurationFromMillis),
  idleClientTtl: Schema.optionalKey(Schema.DurationFromMillis),
  pauseWhenHostLocked: Schema.optionalKey(Schema.Boolean),
  pauseWhenHostLowPower: Schema.optionalKey(Schema.Boolean),
  pauseWhenClientLowPower: Schema.optionalKey(Schema.Boolean),
  pauseWhenOnBattery: Schema.optionalKey(Schema.Boolean),
});
export type BackgroundActivityOverrides = typeof BackgroundActivityOverrides.Type;

export const BackgroundActivitySettings = Schema.Struct({
  schemaVersion: Schema.Literal(1).pipe(Schema.withDecodingDefault(Effect.succeed(1 as const))),
  profile: BackgroundActivityProfileSelection.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BACKGROUND_ACTIVITY_PROFILE)),
  ),
  baseProfile: Schema.optionalKey(BackgroundActivityProfile),
  overrides: BackgroundActivityOverrides.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
}).pipe(Schema.withDecodingDefault(Effect.succeed({})));
export type BackgroundActivitySettings = typeof BackgroundActivitySettings.Type;

/**
 * How assistant text reaches clients while a turn runs.
 * - `turn`: hold the whole message until the turn finishes or pauses.
 * - `paragraph`: deliver each finished paragraph or closed code block.
 */
export const ResponseStreamingMode = Schema.Literals(["turn", "paragraph"]);
export type ResponseStreamingMode = typeof ResponseStreamingMode.Type;

/**
 * Server settings a project may override. Every other server setting is
 * environment-wide: providers, keybindings, observability, device hosts,
 * background activity, theme. UI, search and the write planner derive
 * eligibility from this list, so adding a key here is the whole opt-in.
 */
const StorageRetentionDays = Schema.NullOr(
  Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3650 })),
);

export const WorktreeCleanupRules = Schema.Struct({
  worktreeAfterDays: StorageRetentionDays,
  worktreeOnMerge: Schema.Boolean,
  worktreeOnDelete: Schema.Boolean,
  worktreeUnchanged: Schema.Boolean,
});
export type WorktreeCleanupRules = typeof WorktreeCleanupRules.Type;

export const WorktreeCleanup = Schema.NullOr(
  Schema.Union([
    Schema.Struct({ mode: Schema.Literal("off") }),
    Schema.Struct({ mode: Schema.Literal("custom"), rules: WorktreeCleanupRules }),
  ]),
);
export type WorktreeCleanup = typeof WorktreeCleanup.Type;

export const PROJECT_SCOPED_SERVER_SETTING_KEYS = [
  "worktreeCleanup",
  "defaultModelSelection",
  "defaultRuntimeMode",
  "defaultThreadEnvMode",
  "newWorktreesStartFromOrigin",
  "worktreeSubmodules",
  "defaultAutoPull",
  "defaultProjectScripts",
  "enableAgentBrowserAccess",
  "enableAgentDeviceAccess",
  "textGenerationModelSelection",
  "sourceControlWriterModelSelection",
  "sourceControlWritingStyle",
  "branchNamingMode",
  "branchNamePrefix",
  "branchNameInstructions",
  "pullRequestMergeMethod",
  "sidebarAutoSettleOnMerge",
  "sidebarAutoSettleAfterDays",
  "continueThreadsAfterServerUpdate",
  "responseStreamingMode",
  "workspaceMode",
  "autoPermissionClassifierEnabled",
] as const;
export type ProjectScopedServerSettingKey = (typeof PROJECT_SCOPED_SERVER_SETTING_KEYS)[number];

/**
 * One project's overrides. An absent key inherits the environment value;
 * `null` is a real value where the environment type is nullable (no default
 * model, no dedicated writer model, never auto-settle).
 */
export const WorkspaceMode = Schema.Literals(["code", "knowledge"]);
export type WorkspaceMode = typeof WorkspaceMode.Type;
const DEFAULT_WORKSPACE_MODE: WorkspaceMode = "code";

export const ProjectSettingsOverrides = Schema.Struct({
  worktreeCleanup: Schema.optionalKey(WorktreeCleanup),
  defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  defaultRuntimeMode: Schema.optionalKey(RuntimeMode),
  defaultThreadEnvMode: Schema.optionalKey(ThreadEnvMode),
  newWorktreesStartFromOrigin: Schema.optionalKey(Schema.Boolean),
  worktreeSubmodules: ForwardCompatibleOptional(WorktreeSubmodules),
  defaultAutoPull: Schema.optionalKey(Schema.Boolean),
  defaultProjectScripts: Schema.optionalKey(Schema.Array(ProjectScript)),
  enableAgentBrowserAccess: Schema.optionalKey(Schema.Boolean),
  enableAgentDeviceAccess: Schema.optionalKey(Schema.Boolean),
  textGenerationModelSelection: Schema.optionalKey(ModelSelection),
  sourceControlWriterModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  sourceControlWritingStyle: Schema.optionalKey(SourceControlWritingStyleSettings),
  branchNamingMode: Schema.optionalKey(BranchNamingMode),
  branchNamePrefix: Schema.optionalKey(TrimmedString),
  branchNameInstructions: Schema.optionalKey(TrimmedString),
  pullRequestMergeMethod: Schema.optionalKey(Schema.NullOr(PullRequestMergeMethod)),
  sidebarAutoSettleOnMerge: Schema.optionalKey(Schema.Boolean),
  sidebarAutoSettleAfterDays: Schema.optionalKey(Schema.NullOr(SidebarAutoSettleAfterDays)),
  continueThreadsAfterServerUpdate: Schema.optionalKey(Schema.Boolean),
  responseStreamingMode: Schema.optionalKey(ResponseStreamingMode),
  workspaceMode: Schema.optionalKey(WorkspaceMode),
  autoPermissionClassifierEnabled: Schema.optionalKey(Schema.Boolean),
} satisfies Record<ProjectScopedServerSettingKey, unknown>);
export type ProjectSettingsOverrides = typeof ProjectSettingsOverrides.Type;

/**
 * Whether `null` is a stored override value for this key rather than "unset".
 * Clients writing a project override treat null for every other key as a
 * request to remove the override, so a picker's "Inherit" item and the row's
 * reset do the same thing.
 */
export function isNullableProjectSettingsOverride(key: ProjectScopedServerSettingKey): boolean {
  return NULLABLE_PROJECT_SETTINGS_OVERRIDES.has(key);
}
const NULLABLE_PROJECT_SETTINGS_OVERRIDES: ReadonlySet<ProjectScopedServerSettingKey> = new Set<
  {
    [K in ProjectScopedServerSettingKey]: null extends ProjectSettingsOverrides[K] ? K : never;
  }[ProjectScopedServerSettingKey]
>([
  "defaultModelSelection",
  "sourceControlWriterModelSelection",
  "pullRequestMergeMethod",
  "sidebarAutoSettleAfterDays",
]);

export const StorageCleanupSettings = Schema.Struct({
  worktreeAfterDays: StorageRetentionDays.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  worktreeOnMerge: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  worktreeOnDelete: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  worktreeUnchanged: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  browserArtifactsAfterDays: StorageRetentionDays.pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  logsAfterDays: StorageRetentionDays.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
});
export type StorageCleanupSettings = typeof StorageCleanupSettings.Type;

/**
 * How the model router acts on a sent message. `shadow` decides and records
 * its pick without changing the model, so the scorecard can be judged first.
 */
export const RoutingMode = Schema.Literals(["manual", "shadow", "automatic"]);
export type RoutingMode = typeof RoutingMode.Type;

/**
 * Which skills a provider session starts with. `all` is the provider's own behaviour: every
 * installed skill is listed in every session. `selected` lists none, and each message
 * carries only the skills chosen for it, so a large library costs nothing until it is used.
 */
export const SkillListing = Schema.Literals(["all", "selected"]);
export type SkillListing = typeof SkillListing.Type;

/** Model slug per capability tier for one provider instance. */
/** What the router favours when a task could reasonably go either way. */
export const RoutingPreference = Schema.Literals(["save", "balanced", "quality"]);
export type RoutingPreference = typeof RoutingPreference.Type;

/**
 * How an account is paid for, as Auto-Pilot sees it: `subscription` reports usage windows,
 * `paid` bills every token (an API key or a custom endpoint), `free` costs nothing (a local model).
 */
export const AutoPilotBilling = Schema.Literals(["subscription", "paid", "free"]);
export type AutoPilotBilling = typeof AutoPilotBilling.Type;

/** One account's Auto-Pilot settings. Unset fields are worked out by the server. */
export const AutoPilotAccount = Schema.Struct({
  /** Whether Auto-Pilot may start threads on this account. */
  use: Schema.optionalKey(Schema.Boolean),
  billing: Schema.optionalKey(AutoPilotBilling),
});
export type AutoPilotAccount = typeof AutoPilotAccount.Type;

/**
 * When Auto-Pilot may start a thread on a pay-per-token account. `never` keeps it to
 * subscriptions; `fallback` only when every subscription is out or failing; `stretch` also sends
 * simple tasks there while a subscription is running ahead of its weekly pace; `cheapest` uses
 * whichever good option costs least.
 */
export const AutoPilotPaidUse = Schema.Literals(["never", "fallback", "stretch", "cheapest"]);
export type AutoPilotPaidUse = typeof AutoPilotPaidUse.Type;

/** The most Auto-Pilot spends on pay-per-token accounts in one New York day, in dollars. */
export const AutoPilotDailyCapUsd = Schema.Number.check(
  Schema.isBetween({ minimum: 0, maximum: 1_000 }),
);

/** What a monthly plan costs, in dollars, for the advisor's comparison. Zero turns it off. */
export const AutoPilotPlanUsdPerMonth = Schema.Number.check(
  Schema.isBetween({ minimum: 0, maximum: 100_000 }),
);

/**
 * The most Auto-Pilot spends in one New York day on paid turns nobody started by hand: a
 * scheduled task, a subagent's send, a continuation after a restart. Zero turns the separate
 * limit off. It is a second ceiling under the daily cap, so spending that happens while nobody is
 * watching cannot quietly take the whole day's budget.
 */
export const AutoPilotUnattendedCapUsd = Schema.Number.check(
  Schema.isBetween({ minimum: 0, maximum: 1_000 }),
);

/**
 * Whether Auto-Pilot may change a model the person picked in the composer. Off means a pick holds
 * from the thread's first message: the turn runs on what was chosen, and Auto-Pilot only moves it
 * when the pick cannot serve the request at all. On means Auto-Pilot may choose, as it did before
 * picks were kept.
 */
export const AutoPilotChangeModelChoice = Schema.Boolean;

export const RoutingLadder = Schema.Struct({
  basic: Schema.optionalKey(TrimmedNonEmptyString),
  standard: Schema.optionalKey(TrimmedNonEmptyString),
  advanced: Schema.optionalKey(TrimmedNonEmptyString),
});
export type RoutingLadder = typeof RoutingLadder.Type;

/**
 * Whether this server lets its owner open a browser by signing in to their account instead of
 * pasting a pairing code. `off` changes nothing. `allowed` adds sign-in beside the pairing code.
 * `required` makes sign-in the first screen and leaves the pairing code as a secondary link.
 * Only the account linked to this environment is ever let in; the pairing code works in every mode.
 */
export const AccountSignInMode = Schema.Literals(["off", "allowed", "required"]);
export type AccountSignInMode = typeof AccountSignInMode.Type;

/**
 * Whether the server publishes approved campaign posts on its own. `off` leaves every approved
 * or scheduled post where it is and sends nothing to any publishing connector.
 */
export const CampaignPublishingMode = Schema.Literals(["off", "on"]);
export type CampaignPublishingMode = typeof CampaignPublishingMode.Type;

/** Where an approved post goes: a folder to post by hand, or the marketing engine. */
export const CampaignConnectorSetting = Schema.Literals(["export", "marketing-engine"]);
export type CampaignConnectorSetting = typeof CampaignConnectorSetting.Type;

/** Where campaign files get a public address: a bucket (`s3`) or this server (`server`). `off` shares nothing, ever. */
export const CampaignStorageSetting = Schema.Literals(["off", "s3", "server"]);
export type CampaignStorageSetting = typeof CampaignStorageSetting.Type;
/** Which service makes campaign images or video. `none` makes nothing and spends nothing. */
export const CampaignGeneratorSetting = Schema.Literals([
  "none",
  "openrouter",
  "muapi",
  "fal",
  "marketing-engine",
  "local",
  "local-gpu",
]);
export type CampaignGeneratorSetting = typeof CampaignGeneratorSetting.Type;

export const ServerSettings = Schema.Struct({
  accountSignIn: AccountSignInMode.pipe(Schema.withDecodingDefault(Effect.succeed("off" as const))),
  worktreeCleanup: WorktreeCleanup.pipe(Schema.withDecodingDefault(Effect.succeed(null))),
  storageCleanup: StorageCleanupSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(Schema.decodeSync(StorageCleanupSettings)({}))),
  ),
  responseStreamingMode: ResponseStreamingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("paragraph" as const)),
  ),
  /** Code vs Knowledge Work (non-code) workspace chrome mode. */
  workspaceMode: WorkspaceMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_WORKSPACE_MODE)),
  ),
  /** Harness-side Auto permission classifier for providers running in Auto mode. */
  autoPermissionClassifierEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  enableProviderUpdateChecks: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Once a day the server installs newer provider CLIs (Claude, Codex, ...) that it can update
  // itself, skipping any with a turn in progress. Needs update checks on to know what is behind.
  providerAutoUpdate: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // Retain the update-era key. On by default in this fork: an agent a restart interrupted picks
  // its run back up without anyone typing "continue". Turn it off per environment or project.
  continueThreadsAfterServerUpdate: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  /**
   * Whether agents may drive the in-app preview browser. Turning this off
   * withholds the MCP credential, so the `t3-code` server (and with it every
   * `preview_*` tool) is never attached to a provider session, and the prompt
   * text describing those tools is dropped along with them. The user's own
   * browser panel is unaffected — this gates agent access only.
   *
   * Server-authoritative rather than client-local: tool injection and prompt
   * construction both happen on the server, and the answer must not differ
   * between a desktop window and a phone attached to the same server.
   */
  enableAgentBrowserAccess: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /**
   * Whether agents may list, read, message, steer and interrupt threads in every project on this
   * server, not only their own, and may direct a thread running with broader permissions than
   * theirs. On, agents can coordinate across projects; off restores the project boundary.
   */
  enableAgentCrossProjectAccess: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  projectAgentBrowserAccessOverrides: Schema.Record(ProjectId, Schema.Boolean).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  defaultAutoPull: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  defaultProjectScripts: Schema.Array(ProjectScript).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  projectScriptOverrides: Schema.Record(ProjectId, Schema.NullOr(Schema.Array(ProjectScript))).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  projectAutoPullOverrides: Schema.Record(ProjectId, Schema.Boolean).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  defaultModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  routingMode: RoutingMode.pipe(Schema.withDecodingDefault(Effect.succeed("automatic" as const))),
  /** Compare quality-first choices without changing the selection actually dispatched. */
  autoPilotPolicy: Schema.Literals(["legacy", "quality-shadow"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("quality-shadow" as const)),
  ),
  autoPilotCapabilities: RoutingCapabilityProfiles.pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  /** Per-thread automatic skill exclusions. An explicit request still wins. */
  autoPilotDismissedSkills: Schema.Record(
    Schema.String.check(Schema.isMaxLength(200)),
    Schema.Array(Schema.String.check(Schema.isMaxLength(256))).check(Schema.isMaxLength(100)),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  skillListing: SkillListing.pipe(Schema.withDecodingDefault(Effect.succeed("all" as const))),
  campaignPublishing: CampaignPublishingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("off" as const)),
  ),
  campaignConnector: CampaignConnectorSetting.pipe(
    Schema.withDecodingDefault(Effect.succeed("export" as const)),
  ),
  /** Base address of the marketing engine. The key lives in the server's secret store. */
  campaignEngineBaseUrl: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Where an export goes when the post has no source thread. */
  campaignExportDirectory: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  campaignStorage: CampaignStorageSetting.pipe(
    Schema.withDecodingDefault(Effect.succeed("off" as const)),
  ),
  /** The storage service's address. The access key and secret live in the server's secret store. */
  campaignStorageEndpoint: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  campaignStorageRegion: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed("auto"))),
  campaignStorageBucket: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** The address uploaded files are served from. */
  campaignStoragePublicBaseUrl: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  campaignStoragePrefix: Schema.String.pipe(
    Schema.withDecodingDefault(Effect.succeed("campaigns/")),
  ),
  campaignImageGenerator: CampaignGeneratorSetting.pipe(
    Schema.withDecodingDefault(Effect.succeed("none" as const)),
  ),
  campaignVideoGenerator: CampaignGeneratorSetting.pipe(
    Schema.withDecodingDefault(Effect.succeed("none" as const)),
  ),
  /** Image model of the chosen hosted service (OpenRouter, MuAPI or fal.ai). Empty uses the built-in default. */
  campaignImageModel: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Video model of the chosen hosted service (OpenRouter, MuAPI or fal.ai). Empty uses the built-in default. */
  campaignVideoModel: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Base address of a local OpenAI-compatible images server. */
  campaignLocalBaseUrl: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  campaignLocalModel: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Python that runs the bundled image script on this computer's GPU. Empty finds one. */
  campaignLocalGpuPython: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** A preset id or a diffusers folder. Empty uses the small preset. */
  campaignLocalGpuModel: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** A video preset id. Empty uses the default video model. */
  campaignLocalGpuVideoModel: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** Empty uses ~/.codewrench/localgen/models. */
  campaignLocalGpuModelsDir: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /** When the chosen model does not fit the free graphics memory: use a smaller one, or wait. */
  campaignLocalGpuWhenBusy: Schema.Literals(["fallback", "wait"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("fallback" as const)),
  ),
  /** Local clock times "HH:MM". Both empty means a graphics-card job may start at any time. */
  campaignLocalGpuWindowStart: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  campaignLocalGpuWindowEnd: Schema.String.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  routingPreference: RoutingPreference.pipe(
    Schema.withDecodingDefault(Effect.succeed("balanced" as const)),
  ),
  /** Step down model and effort when weekly usage is running ahead of the calendar. */
  routingPacing: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  routingLadders: Schema.Record(ProviderInstanceId, RoutingLadder).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  autoPilotAccounts: Schema.Record(ProviderInstanceId, AutoPilotAccount).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  autoPilotPaidUse: AutoPilotPaidUse.pipe(
    Schema.withDecodingDefault(Effect.succeed("never" as const)),
  ),
  autoPilotDailyCapUsd: AutoPilotDailyCapUsd.pipe(Schema.withDecodingDefault(Effect.succeed(5))),
  autoPilotUnattendedCapUsd: AutoPilotUnattendedCapUsd.pipe(
    Schema.withDecodingDefault(Effect.succeed(2)),
  ),
  /** Move a thread to another account when its own hits a usage limit or fails, instead of waiting. */
  autoPilotFailover: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** May Auto-Pilot change the model picked in the composer, or hold it as a pin? */
  autoPilotChangeModelChoice: AutoPilotChangeModelChoice.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  /**
   * What a monthly plan costs, for the panel's comparison of pay-per-token spend with a second
   * subscription. The advice is only ever shown: no setting, model or permission changes with it.
   */
  autoPilotPlanUsdPerMonth: AutoPilotPlanUsdPerMonth.pipe(
    Schema.withDecodingDefault(Effect.succeed(200)),
  ),
  /**
   * The order Auto-Pilot prefers pay-per-token and local accounts, by instance id. It decides
   * between endpoints priced within ten percent of each other, so a local gateway or a cheaper
   * gateway is tried before a dearer one without ever paying a third more to honour it. Accounts
   * left out come after those listed, and a free account always wins on price anyway. Empty keeps
   * the order the accounts were registered in and leaves the price to decide.
   */
  autoPilotEndpointOrder: Schema.Array(ProviderInstanceId).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /**
   * With automatic routing on, a thread's first message that holds several independent problems
   * is split into one thread per problem, so each pays only for its own conversation.
   */
  autoSplitThreads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  defaultRuntimeMode: RuntimeMode.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_RUNTIME_MODE)),
  ),
  /**
   * Per-project overrides of the keys in `PROJECT_SCOPED_SERVER_SETTING_KEYS`.
   * The source of truth for project settings; `projectAgentBrowserAccessOverrides`,
   * `projectAutoPullOverrides` and `projectScriptOverrides` are derived views
   * kept for one release so older clients keep reading them.
   */
  projectSettingsOverrides: Schema.Record(ProjectId, ProjectSettingsOverrides).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  /**
   * Whether the legacy per-project fields have been folded into
   * `projectSettingsOverrides`. The fold runs once so a later reset in the
   * settings UI is not undone by the next server start.
   */
  projectSettingsFolded: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Whether agents may drive simulators and emulators. Gates the `device_*`
   * MCP tools and the preconfigured `agent-device` CLI the same way
   * `enableAgentBrowserAccess` gates the browser: server-authoritative, applied
   * when the provider session is prepared. The user's own Device panel is
   * unaffected.
   */
  enableAgentDeviceAccess: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * Whether this server may install and run T3's device helper processes.
   * Kept separate from agent access so enabling the user's Device panel does
   * not also grant providers control of simulators and emulators.
   */
  enableDeviceSupport: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Whether the server-local Device panel setup flow has been completed. */
  deviceOnboardingCompleted: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  deviceHosts: SshDeviceHostConfigs.pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  sidebarAutoSettleAfterDays: Schema.NullOr(SidebarAutoSettleAfterDays).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_AUTO_SETTLE_AFTER_DAYS)),
  ),
  /**
   * Days a settled thread that an agent or the server created waits before it
   * is archived. Threads the user created, pinned threads and threads with
   * work or an open pull request are never archived by this rule.
   */
  sidebarAutoArchiveAfterDays: Schema.NullOr(SidebarAutoSettleAfterDays).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_SIDEBAR_AUTO_ARCHIVE_AFTER_DAYS)),
  ),
  /**
   * Days a thread question or approval waits with no activity on its thread before Today moves it
   * to the Older fold.
   */
  staleRequestOlderAfterDays: SidebarAutoSettleAfterDays.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_STALE_REQUEST_OLDER_AFTER_DAYS)),
  ),
  /**
   * Days a thread question or approval waits with no activity on its thread before the server
   * closes it ("Closed: No Answer in 14 Days"). Null keeps them until answered.
   */
  staleRequestExpireAfterDays: Schema.NullOr(SidebarAutoSettleAfterDays).pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_STALE_REQUEST_EXPIRE_AFTER_DAYS)),
  ),
  snoozeLimitedThreads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /**
   * The most runs that work at once across every thread. Further runs wait for a
   * free slot. Null means no cap.
   */
  maxConcurrentRuns: Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  // On by default: a stop that names a reset time continues by itself once that time passes.
  autoResumeLimitedThreads: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // On by default: a thread whose pull request merged is done (Owner, 2026-11-10 plan, Step 2).
  sidebarAutoSettleOnMerge: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  // A user preference kept on the server so it follows the user to every signed-in client.
  sidebarTextSize: SidebarTextSize.pipe(
    Schema.withDecodingDefault(Effect.succeed("default" as const)),
  ),
  // Same: the sidebar's sort mode follows the user. The order itself lives on each thread.
  sidebarThreadOrder: SharedSidebarThreadOrder.pipe(
    Schema.withDecodingDefault(Effect.succeed("attention" as const)),
  ),
  // Optional so older settings retain the client fallback until a sort is explicitly chosen.
  sidebarThreadSortRecent: Schema.optionalKey(Schema.Boolean),
  // Optional so older settings retain each client's local Hide automation toggle until changed.
  sidebarHideAutomation: Schema.optionalKey(Schema.Boolean),
  // Optional so older settings retain each client's local Group by project toggle until changed.
  sidebarGroupByProject: Schema.optionalKey(Schema.Boolean),
  // Optional so older settings retain each client's local project sort order until changed.
  sharedSidebarProjectSortOrder: Schema.optionalKey(SidebarProjectSortOrder),
  // Optional so older settings retain each client's local project grouping mode until changed.
  sharedSidebarProjectGroupingMode: Schema.optionalKey(SidebarProjectGroupingMode),
  // A user preference kept on the server because the server sends the brief and alerts.
  agentBrief: AgentBriefSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_AGENT_BRIEF_SETTINGS)),
  ),
  // Kept on the server: the Director and the agent computers run there.
  director2: Director2Settings.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DIRECTOR2_SETTINGS)),
  ),
  /**
   * The provider that answers Director calls, picked on the call screen by someone with no local
   * model. Null means nobody picked one. Never read while a local model is set up.
   */
  directorCallModel: ForwardCompatibleNullable(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  // Mid-turn bidirectional Planner–Executor orchestration settings.
  plannerExecutor: PlannerExecutorSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_PLANNER_EXECUTOR_SETTINGS)),
  ),
  // Kept on the server so what the owner put away or read is the same on every device.
  inboxState: InboxState.pipe(Schema.withDecodingDefault(Effect.succeed(DEFAULT_INBOX_STATE))),
  backgroundActivity: BackgroundActivitySettings,
  // Legacy flat fields retained for old settings files and old clients. New
  // consumers should resolve `backgroundActivity` instead.
  automaticGitFetchInterval: Schema.DurationFromMillis.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(Duration.toMillis(DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL)),
    ),
  ),
  providerHealthRefreshInterval: Schema.DurationFromMillis.pipe(
    Schema.withDecodingDefault(
      Effect.succeed(Duration.toMillis(DEFAULT_PROVIDER_HEALTH_REFRESH_INTERVAL)),
    ),
  ),
  backgroundActivityProfile: BackgroundActivityProfile.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BACKGROUND_ACTIVITY_PROFILE)),
  ),
  defaultTheme: DefaultThemePreference.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  /**
   * When the environment's theme was last set, so clients can tell a re-set
   * of the same value from one they already applied: `t3 theme set` must act
   * even when it names the theme it named before. Empty on environments
   * provisioned by builds that predate it, where clients fall back to
   * applying once per value.
   */
  defaultThemeSetAt: Schema.String.check(Schema.isMaxLength(64)).pipe(
    Schema.withDecodingDefault(Effect.succeed("")),
  ),
  /**
   * The icon clients draw for this environment. Null means "use what the
   * server detected" (`environment.platform.machine`), falling back to a
   * generic server. Lives on the server, not the client, so every device
   * sees the same machine. A kind picked on a newer server decodes as null
   * here rather than failing the whole settings snapshot for an older client.
   */
  environmentIcon: ForwardCompatibleNullable(EnvironmentMachineKind).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * Null means inherit: the repository's t3.json, then "local". The old
   * default "local" was never persisted (defaults are stripped on write), so
   * it now decodes as inherit, which resolves the same way because the old
   * chain also let t3.json outrank the environment. Null stays off the wire
   * so older clients, which require a literal here, keep decoding.
   */
  defaultThreadEnvMode: OmittedWhenNull(ThreadEnvMode),
  newWorktreesStartFromOrigin: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(true)),
  ),
  /**
   * Null defers to the repository's t3.json, then to recursive. A value
   * picked on a newer server decodes as null here rather than failing the
   * whole settings snapshot for an older client.
   */
  worktreeSubmodules: ForwardCompatibleNullable(WorktreeSubmodules).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  addProjectBaseDirectory: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  textGenerationModelSelection: ModelSelection.pipe(
    Schema.withDecodingDefault(
      Effect.succeed({
        instanceId: ProviderInstanceId.make("codex"),
        model: DEFAULT_TEXT_GENERATION_MODEL,
        options: [
          {
            id: "reasoningEffort",
            value: DEFAULT_TEXT_GENERATION_REASONING_EFFORT,
          },
        ],
      }),
    ),
  ),
  branchNamingMode: BranchNamingMode.pipe(
    Schema.withDecodingDefault(Effect.succeed("static" as const)),
  ),
  branchNamePrefix: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed("t3code"))),
  branchNameInstructions: TrimmedString.pipe(Schema.withDecodingDefault(Effect.succeed(""))),
  sourceControlWritingStyle: SourceControlWritingStyleSettings.pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  sourceControlWriterModelSelection: Schema.NullOr(ModelSelection).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),
  /**
   * The merge method pull requests start with; `null` reuses the method
   * last chosen on this device. Server-side so a project can override it
   * like any other project setting.
   */
  pullRequestMergeMethod: Schema.NullOr(PullRequestMergeMethod).pipe(
    Schema.withDecodingDefault(Effect.succeed(null)),
  ),

  // Legacy single-instance-per-driver settings. Continues to be the source
  // of truth until `providerInstances` (below) lands per-driver migration
  // shims and the server starts hydrating instances from it. Driver-specific
  // schemas live here for the duration of the migration; once each driver
  // owns its config in its own package, this struct shrinks to nothing and
  // is removed entirely.
  providers: Schema.Struct({
    codex: CodexSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    claudeAgent: ClaudeSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    cursor: CursorSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    grok: GrokSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    pi: PiSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    opencode: OpenCodeSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
    antigravity: AntigravitySettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  // New driver-agnostic instance map. Keyed by `ProviderInstanceId`; values
  // are `ProviderInstanceConfig` envelopes. The driver-specific config blob
  // is `Schema.Unknown` at this layer so envelopes with unknown drivers
  // (forks, downgrades, in-flight PR branches) round-trip without loss.
  // See providerInstance.ts for the forward/backward compatibility invariant.
  providerInstances: Schema.Record(ProviderInstanceId, ProviderInstanceConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  observability: ObservabilitySettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  bitbucket: BitbucketSettings.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  // Keyed by a user-chosen id so a source keeps its rows across edits. Entries
  // this build cannot decode round-trip untouched, as provider instances do.
  usageLimitSources: Schema.Record(UsageLimitSourceId, UsageLimitSourceConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  /** Allows this server to read the Cursor CLI's macOS Keychain login for account usage. */
  /** Unified external MCP servers synced across Claude, Codex, Gemini, Antigravity, and Cursor. */
  externalMcpServers: Schema.Array(ExternalMcpServerConfig).pipe(
    Schema.withDecodingDefault(Effect.succeed([] as ReadonlyArray<ExternalMcpServerConfig>)),
  ),
  cursorKeychainUsageEnabled: Schema.Boolean.pipe(
    Schema.withDecodingDefault(Effect.succeed(false)),
  ),
  /** Exact model IDs, applied to past and future usage on this environment. */
  usagePriceOverrides: Schema.Record(TrimmedNonEmptyString, UsageModelPriceOverride).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});
export type ServerSettings = typeof ServerSettings.Type;

export const DEFAULT_SERVER_SETTINGS: ServerSettings = Schema.decodeSync(ServerSettings)({});

/**
 * Read the legacy `enabled` flag embedded in a provider instance config
 * blob. The envelope-level `ProviderInstanceConfig.enabled` is the single
 * flag going forward; this reader exists for legacy `providers.<kind>`
 * blobs and old settings files that still carry the flag in-config.
 */
export const providerInstanceConfigEnabledFlag = (config: unknown): boolean | undefined => {
  if (config === null || typeof config !== "object" || Array.isArray(config)) {
    return undefined;
  }
  const enabled = (config as { readonly enabled?: unknown }).enabled;
  return typeof enabled === "boolean" ? enabled : undefined;
};

/**
 * Default enabled state for a built-in driver when neither the envelope nor
 * the config blob carries a flag. Derived from the driver's settings schema
 * through `DEFAULT_SERVER_SETTINGS`, so the schema's decoding default stays
 * the single source of truth. Unknown (fork) drivers default to enabled.
 */
const defaultEnabledForDriver = (driver: ProviderDriverKind): boolean => {
  const legacyDefaults = DEFAULT_SERVER_SETTINGS.providers as Record<
    string,
    { readonly enabled?: boolean } | undefined
  >;
  return legacyDefaults[driver]?.enabled ?? true;
};

/**
 * Resolve whether a configured provider instance is enabled. An explicit
 * false on either the envelope or the in-config flag wins (most
 * restrictive), so a user's disable is never silently undone by the other
 * flag. Otherwise: envelope, then config, then the driver's default.
 */
export const resolveProviderInstanceEnabled = (
  instance: Pick<ProviderInstanceConfig, "driver" | "enabled" | "config" | "removed">,
): boolean => {
  const configEnabled = providerInstanceConfigEnabledFlag(instance.config);
  if (instance.removed === true || instance.enabled === false || configEnabled === false) {
    return false;
  }
  return instance.enabled ?? configEnabled ?? defaultEnabledForDriver(instance.driver);
};

export const ServerSettingsOperation = Schema.Literals([
  "normalize",
  "check-exists",
  "create-provider-instance",
  "read-file",
  "read-provider-history",
  "read-project-settings",
  "read-secret",
  "remove-secret",
  "remove-stale-secret",
  "write-secret",
  "write-file",
  "prepare-directory",
]);
export type ServerSettingsOperation = typeof ServerSettingsOperation.Type;

export class ServerSettingsError extends Schema.TaggedError<ServerSettingsError>()(
  "ServerSettingsError",
  {
    settingsPath: Schema.String,
    operation: ServerSettingsOperation,
    providerInstanceId: Schema.optional(Schema.String),
    environmentVariable: Schema.optional(Schema.String),
    // Validation failures (e.g. a create colliding with an existing
    // instance) originate without an upstream defect.
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const provider =
      this.providerInstanceId === undefined ? "" : ` for provider ${this.providerInstanceId}`;
    const variable =
      this.environmentVariable === undefined
        ? ""
        : ` and environment variable ${this.environmentVariable}`;
    return `Server settings ${this.operation} failed${provider}${variable} at ${this.settingsPath}.`;
  }
}

// ── Unified type ─────────────────────────────────────────────────────

export type UnifiedSettings = ServerSettings & ClientSettings;
export const DEFAULT_UNIFIED_SETTINGS: UnifiedSettings = {
  ...DEFAULT_SERVER_SETTINGS,
  ...DEFAULT_CLIENT_SETTINGS,
};

// ── Server Settings Patch (replace with a Schema.deepPartial if available) ──────────────────────────────────────────

const ModelSelectionPatch = Schema.Struct({
  instanceId: Schema.optionalKey(ProviderInstanceId),
  model: Schema.optionalKey(TrimmedNonEmptyString),
  options: Schema.optionalKey(ProviderOptionSelections),
});

const CodexSettingsPatch = Schema.Struct({
  openRouterFree: Schema.optionalKey(OpenRouterFreeRoute),
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  homePath: Schema.optionalKey(TrimmedString),
  shadowHomePath: Schema.optionalKey(TrimmedString),
  launchArgs: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(CustomModelSetting)),
});

const ClaudeSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  homePath: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(CustomModelSetting)),
  launchArgs: Schema.optionalKey(TrimmedString),
  // Validated at the patch boundary so a typo fails the one update with a
  // schema error instead of a generic whole-settings failure.
  autoCompactWindow: Schema.optionalKey(
    TrimmedString.check(Schema.isPattern(CLAUDE_AUTO_COMPACT_WINDOW_PATTERN)),
  ),
});

const CursorSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  customModels: Schema.optionalKey(Schema.Array(CustomModelSetting)),
});

const GrokSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  homePath: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(CustomModelSetting)),
});

const AntigravitySettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  authMethod: Schema.optionalKey(AntigravityAuthMethod),
  apiKey: Schema.optionalKey(TrimmedString),
  gcpProject: Schema.optionalKey(TrimmedString),
  gcpLocation: Schema.optionalKey(TrimmedString),
  binaryPath: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(CustomModelSetting)),
});

const PiSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  launchArgs: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(CustomModelSetting)),
});

const OpenCodeSettingsPatch = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Boolean),
  binaryPath: Schema.optionalKey(TrimmedString),
  serverUrl: Schema.optionalKey(TrimmedString),
  serverPassword: Schema.optionalKey(TrimmedString),
  customModels: Schema.optionalKey(Schema.Array(CustomModelSetting)),
});

export const ServerSettingsPatch = Schema.Struct({
  accountSignIn: Schema.optionalKey(AccountSignInMode),
  worktreeCleanup: Schema.optionalKey(
    Schema.NullOr(
      Schema.Union([
        Schema.Struct({ mode: Schema.Literal("off") }),
        Schema.Struct({
          mode: Schema.Literal("custom"),
          rules: Schema.Struct({
            worktreeAfterDays: Schema.optionalKey(StorageRetentionDays),
            worktreeOnMerge: Schema.optionalKey(Schema.Boolean),
            worktreeOnDelete: Schema.optionalKey(Schema.Boolean),
            worktreeUnchanged: Schema.optionalKey(Schema.Boolean),
          }),
        }),
      ]),
    ),
  ),
  storageCleanup: Schema.optionalKey(
    Schema.Struct({
      worktreeAfterDays: Schema.optionalKey(StorageRetentionDays),
      worktreeOnMerge: Schema.optionalKey(Schema.Boolean),
      worktreeOnDelete: Schema.optionalKey(Schema.Boolean),
      worktreeUnchanged: Schema.optionalKey(Schema.Boolean),
      browserArtifactsAfterDays: Schema.optionalKey(StorageRetentionDays),
      logsAfterDays: Schema.optionalKey(StorageRetentionDays),
    }),
  ),
  // Server settings
  responseStreamingMode: Schema.optionalKey(ResponseStreamingMode),
  workspaceMode: Schema.optionalKey(WorkspaceMode),
  autoPermissionClassifierEnabled: Schema.optionalKey(Schema.Boolean),
  enableProviderUpdateChecks: Schema.optionalKey(Schema.Boolean),
  providerAutoUpdate: Schema.optionalKey(Schema.Boolean),
  continueThreadsAfterServerUpdate: Schema.optionalKey(Schema.Boolean),
  enableAgentBrowserAccess: Schema.optionalKey(Schema.Boolean),
  enableAgentCrossProjectAccess: Schema.optionalKey(Schema.Boolean),
  projectAgentBrowserAccessOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(Schema.Boolean)),
  ),
  defaultAutoPull: Schema.optionalKey(Schema.Boolean),
  defaultProjectScripts: Schema.optionalKey(Schema.Array(ProjectScript)),
  projectScriptOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(Schema.Array(ProjectScript))),
  ),
  projectAutoPullOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(Schema.Boolean)),
  ),
  defaultModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  routingMode: Schema.optionalKey(RoutingMode),
  autoPilotPolicy: Schema.optionalKey(Schema.Literals(["legacy", "quality-shadow"])),
  autoPilotCapabilities: Schema.optionalKey(RoutingCapabilityProfiles),
  autoPilotDismissedSkills: Schema.optionalKey(
    Schema.Record(
      Schema.String.check(Schema.isMaxLength(200)),
      Schema.Array(Schema.String.check(Schema.isMaxLength(256))).check(Schema.isMaxLength(100)),
    ),
  ),
  skillListing: Schema.optionalKey(SkillListing),
  campaignPublishing: Schema.optionalKey(CampaignPublishingMode),
  campaignConnector: Schema.optionalKey(CampaignConnectorSetting),
  campaignEngineBaseUrl: Schema.optionalKey(Schema.String),
  campaignExportDirectory: Schema.optionalKey(Schema.String),
  campaignStorage: Schema.optionalKey(CampaignStorageSetting),
  campaignStorageEndpoint: Schema.optionalKey(Schema.String),
  campaignStorageRegion: Schema.optionalKey(Schema.String),
  campaignStorageBucket: Schema.optionalKey(Schema.String),
  campaignStoragePublicBaseUrl: Schema.optionalKey(Schema.String),
  campaignStoragePrefix: Schema.optionalKey(Schema.String),
  campaignImageGenerator: Schema.optionalKey(CampaignGeneratorSetting),
  campaignVideoGenerator: Schema.optionalKey(CampaignGeneratorSetting),
  campaignImageModel: Schema.optionalKey(Schema.String),
  campaignVideoModel: Schema.optionalKey(Schema.String),
  campaignLocalBaseUrl: Schema.optionalKey(Schema.String),
  campaignLocalModel: Schema.optionalKey(Schema.String),
  campaignLocalGpuPython: Schema.optionalKey(Schema.String),
  campaignLocalGpuModel: Schema.optionalKey(Schema.String),
  campaignLocalGpuVideoModel: Schema.optionalKey(Schema.String),
  campaignLocalGpuModelsDir: Schema.optionalKey(Schema.String),
  campaignLocalGpuWhenBusy: Schema.optionalKey(Schema.Literals(["fallback", "wait"])),
  campaignLocalGpuWindowStart: Schema.optionalKey(Schema.String),
  campaignLocalGpuWindowEnd: Schema.optionalKey(Schema.String),
  routingPreference: Schema.optionalKey(RoutingPreference),
  routingPacing: Schema.optionalKey(Schema.Boolean),
  routingLadders: Schema.optionalKey(Schema.Record(ProviderInstanceId, RoutingLadder)),
  autoPilotAccounts: Schema.optionalKey(Schema.Record(ProviderInstanceId, AutoPilotAccount)),
  autoPilotPaidUse: Schema.optionalKey(AutoPilotPaidUse),
  autoPilotDailyCapUsd: Schema.optionalKey(AutoPilotDailyCapUsd),
  autoPilotUnattendedCapUsd: Schema.optionalKey(AutoPilotUnattendedCapUsd),
  autoPilotChangeModelChoice: Schema.optionalKey(AutoPilotChangeModelChoice),
  autoPilotPlanUsdPerMonth: Schema.optionalKey(AutoPilotPlanUsdPerMonth),
  autoPilotFailover: Schema.optionalKey(Schema.Boolean),
  autoPilotEndpointOrder: Schema.optionalKey(Schema.Array(ProviderInstanceId)),
  autoSplitThreads: Schema.optionalKey(Schema.Boolean),
  defaultRuntimeMode: Schema.optionalKey(RuntimeMode),
  /**
   * Per-project entry replacement: each entry replaces that project's whole
   * override set and `null` removes it. Clearing one override means resending
   * the entry without that key. Per-key null cannot express "clear" for the
   * keys whose value type is itself nullable, and clients always hold the
   * current entry from the last settings snapshot.
   */
  projectSettingsOverrides: Schema.optionalKey(
    Schema.Record(ProjectId, Schema.NullOr(ProjectSettingsOverrides)),
  ),
  enableAgentDeviceAccess: Schema.optionalKey(Schema.Boolean),
  enableDeviceSupport: Schema.optionalKey(Schema.Boolean),
  deviceOnboardingCompleted: Schema.optionalKey(Schema.Boolean),
  deviceHosts: Schema.optionalKey(SshDeviceHostConfigs),
  sidebarAutoSettleAfterDays: Schema.optionalKey(Schema.NullOr(SidebarAutoSettleAfterDays)),
  sidebarAutoArchiveAfterDays: Schema.optionalKey(Schema.NullOr(SidebarAutoSettleAfterDays)),
  staleRequestOlderAfterDays: Schema.optionalKey(SidebarAutoSettleAfterDays),
  staleRequestExpireAfterDays: Schema.optionalKey(Schema.NullOr(SidebarAutoSettleAfterDays)),
  sidebarAutoSettleOnMerge: Schema.optionalKey(Schema.Boolean),
  sidebarTextSize: Schema.optionalKey(SidebarTextSize),
  sidebarThreadOrder: Schema.optionalKey(SharedSidebarThreadOrder),
  sidebarThreadSortRecent: Schema.optionalKey(Schema.Boolean),
  sidebarHideAutomation: Schema.optionalKey(Schema.Boolean),
  sidebarGroupByProject: Schema.optionalKey(Schema.Boolean),
  sharedSidebarProjectSortOrder: Schema.optionalKey(SidebarProjectSortOrder),
  sharedSidebarProjectGroupingMode: Schema.optionalKey(SidebarProjectGroupingMode),
  // Replaced whole, never merged: weekdays and the goal schedule are not mergeable.
  agentBrief: Schema.optionalKey(AgentBriefSettings),
  // Replaced whole, like agentBrief.
  director2: Schema.optionalKey(Director2Settings),
  directorCallModel: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  // Replaced whole, like agentBrief and director2.
  plannerExecutor: Schema.optionalKey(PlannerExecutorSettings),
  // Replaced whole: its lists are not mergeable.
  inboxState: Schema.optionalKey(InboxState),
  autoResumeLimitedThreads: Schema.optionalKey(Schema.Boolean),
  maxConcurrentRuns: Schema.optionalKey(
    Schema.NullOr(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  ),
  snoozeLimitedThreads: Schema.optionalKey(Schema.Boolean),
  backgroundActivity: Schema.optionalKey(
    Schema.Struct({
      schemaVersion: Schema.optionalKey(Schema.Literal(1)),
      profile: Schema.optionalKey(BackgroundActivityProfileSelection),
      baseProfile: Schema.optionalKey(BackgroundActivityProfile),
      overrides: Schema.optionalKey(BackgroundActivityOverrides),
    }),
  ),
  automaticGitFetchInterval: Schema.optionalKey(Schema.DurationFromMillis),
  providerHealthRefreshInterval: Schema.optionalKey(Schema.DurationFromMillis),
  backgroundActivityProfile: Schema.optionalKey(BackgroundActivityProfile),
  environmentIcon: Schema.optionalKey(Schema.NullOr(EnvironmentMachineKind)),
  defaultThreadEnvMode: Schema.optionalKey(Schema.NullOr(ThreadEnvMode)),
  newWorktreesStartFromOrigin: Schema.optionalKey(Schema.Boolean),
  worktreeSubmodules: Schema.optionalKey(Schema.NullOr(WorktreeSubmodules)),
  addProjectBaseDirectory: Schema.optionalKey(TrimmedString),
  textGenerationModelSelection: Schema.optionalKey(ModelSelectionPatch),
  branchNamingMode: Schema.optionalKey(BranchNamingMode),
  branchNamePrefix: Schema.optionalKey(TrimmedString),
  branchNameInstructions: Schema.optionalKey(TrimmedString),
  sourceControlWritingStyle: Schema.optionalKey(
    Schema.Struct({
      mode: Schema.optionalKey(SourceControlWritingStyleMode),
      customInstructions: Schema.optionalKey(TrimmedString),
      followChangeRequestTemplates: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  sourceControlWriterModelSelection: Schema.optionalKey(Schema.NullOr(ModelSelection)),
  pullRequestMergeMethod: Schema.optionalKey(Schema.NullOr(PullRequestMergeMethod)),
  observability: Schema.optionalKey(
    Schema.Struct({
      otlpTracesUrl: Schema.optionalKey(TrimmedString),
      otlpMetricsUrl: Schema.optionalKey(TrimmedString),
      otlpLogsUrl: Schema.optionalKey(TrimmedString),
    }),
  ),
  /** An empty token clears it; an omitted one keeps what the server has. */
  bitbucket: Schema.optionalKey(
    Schema.Struct({
      email: Schema.optionalKey(TrimmedString),
      accessToken: Schema.optionalKey(TrimmedString),
      apiToken: Schema.optionalKey(TrimmedString),
    }),
  ),
  providers: Schema.optionalKey(
    Schema.Struct({
      codex: Schema.optionalKey(CodexSettingsPatch),
      claudeAgent: Schema.optionalKey(ClaudeSettingsPatch),
      cursor: Schema.optionalKey(CursorSettingsPatch),
      grok: Schema.optionalKey(GrokSettingsPatch),
      pi: Schema.optionalKey(PiSettingsPatch),
      opencode: Schema.optionalKey(OpenCodeSettingsPatch),
      antigravity: Schema.optionalKey(AntigravitySettingsPatch),
    }),
  ),
  // Whole-map replacement for the new instance config. Patching individual
  // entries is intentionally out of scope: the map is small, and partial
  // patches risk leaving driver-specific config in a half-merged state.
  // The web UI sends a fully-formed map every time it edits this field.
  providerInstances: Schema.optionalKey(Schema.Record(ProviderInstanceId, ProviderInstanceConfig)),
  // Per-entry, unlike `providerInstances`: a client only ever adds or removes
  // one source, and sending the whole map races another edit that has not
  // echoed back yet. `null` removes; the server merges into its current map.
  usageLimitSources: Schema.optionalKey(
    Schema.Record(UsageLimitSourceId, Schema.NullOr(UsageLimitSourceConfig)),
  ),
  externalMcpServers: Schema.optionalKey(Schema.Array(ExternalMcpServerConfig)),
  cursorKeychainUsageEnabled: Schema.optionalKey(Schema.Boolean),
  /** Each entry replaces one model's rates; `null` restores automatic pricing. */
  usagePriceOverrides: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, Schema.NullOr(UsageModelPriceOverride)),
  ),
});
export type ServerSettingsPatch = typeof ServerSettingsPatch.Type;

export const ClientSettingsPatch = Schema.Struct({
  notificationMode: Schema.optionalKey(NotificationMode),
  inAppNotificationsEnabled: Schema.optionalKey(Schema.Boolean),
  notifyMinRunSeconds: Schema.optionalKey(NotifyMinRunSeconds),
  notifyQuietHoursEnabled: Schema.optionalKey(Schema.Boolean),
  notifyQuietHoursStart: Schema.optionalKey(NotifyClockTime),
  notifyQuietHoursEnd: Schema.optionalKey(NotifyClockTime),
  voiceKey: Schema.optionalKey(VoiceKey),
  voiceKeyMode: Schema.optionalKey(VoiceKeyMode),
  voiceKeyShortcut: Schema.optionalKey(SnapShotKeyChord),
  dictationEngine: Schema.optionalKey(DictationEngineSetting),
  voiceAutoStop: Schema.optionalKey(Schema.Boolean),
  voiceSendDelay: Schema.optionalKey(Schema.Boolean),
  voiceSounds: Schema.optionalKey(Schema.Boolean),
  localDirectorEnabled: Schema.optionalKey(Schema.Boolean),
  localDirectorShortcut: Schema.optionalKey(SnapShotKeyChord),
  diffColorScheme: Schema.optionalKey(DiffColorScheme),
  chatWidth: Schema.optionalKey(ChatWidth),
  localSidebarTextSize: Schema.optionalKey(SidebarTextSize),
  localSidebarThreadOrder: Schema.optionalKey(SidebarThreadOrder),
  localAgentBrief: Schema.optionalKey(AgentBriefSettings),
  loadBalancingEnabled: Schema.optionalKey(Schema.Boolean),
  loadBalancingWeights: Schema.optionalKey(LoadBalancingWeights),
  appearanceContrast: Schema.optionalKey(AppearanceContrast),
  panelAnimationDurationMs: Schema.optionalKey(PanelAnimationDurationMs),
  browserDefaultViewport: Schema.optionalKey(PreviewViewportSetting),
  browserDefaultZoomFactor: Schema.optionalKey(PreviewZoomFactor),
  browserDefaultAppearance: Schema.optionalKey(PreviewAppearancePreference),
  browserRecordingFrameRate: Schema.optionalKey(BrowserRecordingFrameRate),
  browserRecordingShowKeyPresses: Schema.optionalKey(Schema.Boolean),
  browserRecordingShowMousePresses: Schema.optionalKey(Schema.Boolean),
  browserLinkTarget: Schema.optionalKey(BrowserLinkTarget),
  browserAutoShowFloatingPreview: Schema.optionalKey(Schema.Boolean),
  browserProfiles: Schema.optionalKey(Schema.Array(BrowserProfile)),
  browserDefaultProfileId: Schema.optionalKey(BrowserProfileId),
  confirmQuit: Schema.optionalKey(QuitConfirmationMode),
  confirmThreadArchive: Schema.optionalKey(Schema.Boolean),
  confirmThreadDelete: Schema.optionalKey(Schema.Boolean),
  confirmThreadUnpin: Schema.optionalKey(Schema.Boolean),
  diffFilesCollapsed: Schema.optionalKey(Schema.Boolean),
  diffIgnoreWhitespace: Schema.optionalKey(Schema.Boolean),
  diffLayout: Schema.optionalKey(DiffLayout),
  environmentIdentificationMode: Schema.optionalKey(EnvironmentIdentificationMode),
  glassOpacity: Schema.optionalKey(GlassOpacity),
  onboardingCompletedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  fontSizeInterface: Schema.optionalKey(InterfaceFontSize),
  fontSizePrompt: Schema.optionalKey(PromptFontSize),
  fontSizeCode: Schema.optionalKey(CodeFontSize),
  fontSizeTerminal: Schema.optionalKey(TerminalFontSize),
  fontFamilyCode: Schema.optionalKey(FontFamilyPreference),
  fontFamilyComposer: Schema.optionalKey(FontFamilyPreference),
  fontFamilySans: Schema.optionalKey(FontFamilyPreference),
  fontFamilyTerminal: Schema.optionalKey(FontFamilyPreference),
  fontSmoothing: Schema.optionalKey(Schema.Boolean),
  persistComposerContextStrip: Schema.optionalKey(Schema.Boolean),
  favorites: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        provider: ProviderInstanceId,
        model: TrimmedNonEmptyString,
      }),
    ),
  ),
  providerModelPreferences: Schema.optionalKey(
    Schema.Record(
      ProviderInstanceId,
      Schema.Struct({
        hiddenModels: Schema.Array(Schema.String).pipe(
          Schema.withDecodingDefault(Effect.succeed([])),
        ),
        modelOrder: Schema.Array(Schema.String).pipe(
          Schema.withDecodingDefault(Effect.succeed([])),
        ),
      }),
    ),
  ),
  pullRequestMergeMethodOverrides: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, PullRequestMergeMethod),
  ),
  planModeEnabled: Schema.optionalKey(Schema.Boolean),
  contextWindowMeterEnabled: Schema.optionalKey(Schema.Boolean),
  composerCollapseOnScroll: Schema.optionalKey(Schema.Boolean),
  composerRichTextEnabled: Schema.optionalKey(Schema.Boolean),
  replySuggestionsEnabled: Schema.optionalKey(Schema.Boolean),
  sendShortcut: Schema.optionalKey(Schema.Literals(["enter", "mod-enter-multiline", "mod-enter"])),
  followUpBehavior: Schema.optionalKey(Schema.Literals(["queue", "steer"])),
  proactivePanelsEnabled: Schema.optionalKey(Schema.Boolean),
  showSkillsInSlashMenu: Schema.optionalKey(Schema.Boolean),
  legacySidebarEnabled: Schema.optionalKey(Schema.Boolean),
  sidebarWorkingShelfEnabled: Schema.optionalKey(Schema.Boolean),
  workspaceInboxEnabled: Schema.optionalKey(Schema.Boolean),
  sidebarProjectGroupingMode: Schema.optionalKey(SidebarProjectGroupingMode),
  sidebarProjectGroupingOverrides: Schema.optionalKey(
    Schema.Record(TrimmedNonEmptyString, SidebarProjectGroupingMode),
  ),
  sidebarProjectSortOrder: Schema.optionalKey(SidebarProjectSortOrder),
  sidebarThreadSortOrder: Schema.optionalKey(SidebarThreadSortOrder),
  sidebarThreadPreviewCount: Schema.optionalKey(SidebarThreadPreviewCount),
  timestampFormat: Schema.optionalKey(TimestampFormat),
  snapShotEnabled: Schema.optionalKey(Schema.Boolean),
  snapShotIncludeAccessibility: Schema.optionalKey(Schema.Boolean),
  snapShotShortcut: Schema.optionalKey(SnapShotShortcut),
  snapShotPlaySound: Schema.optionalKey(Schema.Boolean),
  snapShotSound: Schema.optionalKey(SnapShotSound),
  snapShotFlash: Schema.optionalKey(Schema.Boolean),
  snapShotAnimations: Schema.optionalKey(Schema.Boolean),
  wordWrap: Schema.optionalKey(Schema.Boolean),
});
export type ClientSettingsPatch = typeof ClientSettingsPatch.Type;
