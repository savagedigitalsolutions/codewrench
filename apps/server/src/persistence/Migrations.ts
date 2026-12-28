/**
 * Migration runner with an inline loader.
 *
 * Uses Migrator.make with fromRecord to define migrations inline.
 * All migrations are statically imported - no dynamic file system loading.
 *
 * `runMigrations` is called by the SQLite persistence layer at startup, so the
 * schema is always up to date before the application starts.
 */

import * as Migrator from "effect/unstable/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import { reconcileV2PreviewMigration } from "./reconcileV2PreviewMigration.ts";

// Import all migrations statically
import Migration0001 from "./Migrations/001_OrchestrationEvents.ts";
import Migration0002 from "./Migrations/002_OrchestrationCommandReceipts.ts";
import Migration0003 from "./Migrations/003_CheckpointDiffBlobs.ts";
import Migration0004 from "./Migrations/004_ProviderSessionRuntime.ts";
import Migration0005 from "./Migrations/005_Projections.ts";
import Migration0006 from "./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts";
import Migration0007 from "./Migrations/007_ProjectionThreadMessageAttachments.ts";
import Migration0008 from "./Migrations/008_ProjectionThreadActivitySequence.ts";
import Migration0009 from "./Migrations/009_ProviderSessionRuntimeMode.ts";
import Migration0010 from "./Migrations/010_ProjectionThreadsRuntimeMode.ts";
import Migration0011 from "./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts";
import Migration0012 from "./Migrations/012_ProjectionThreadsInteractionMode.ts";
import Migration0013 from "./Migrations/013_ProjectionThreadProposedPlans.ts";
import Migration0014 from "./Migrations/014_ProjectionThreadProposedPlanImplementation.ts";
import Migration0015 from "./Migrations/015_ProjectionTurnsSourceProposedPlan.ts";
import Migration0016 from "./Migrations/016_CanonicalizeModelSelections.ts";
import Migration0017 from "./Migrations/017_ProjectionThreadsArchivedAt.ts";
import Migration0018 from "./Migrations/018_ProjectionThreadsArchivedAtIndex.ts";
import Migration0019 from "./Migrations/019_ProjectionSnapshotLookupIndexes.ts";
import Migration0020 from "./Migrations/020_AuthAccessManagement.ts";
import Migration0021 from "./Migrations/021_AuthSessionClientMetadata.ts";
import Migration0022 from "./Migrations/022_AuthSessionLastConnectedAt.ts";
import Migration0023 from "./Migrations/023_ProjectionThreadShellSummary.ts";
import Migration0024 from "./Migrations/024_BackfillProjectionThreadShellSummary.ts";
import Migration0025 from "./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts";
import Migration0026 from "./Migrations/026_CanonicalizeModelSelectionOptions.ts";
import Migration0027 from "./Migrations/027_ProviderSessionRuntimeInstanceId.ts";
import Migration0028 from "./Migrations/028_ProjectionThreadSessionInstanceId.ts";
import Migration0029 from "./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts";
import Migration0030 from "./Migrations/030_ProjectionThreadShellArchiveIndexes.ts";
import Migration0031 from "./Migrations/031_AuthAuthorizationScopes.ts";
import Migration0032 from "./Migrations/032_AuthPairingProofKeyThumbprint.ts";
import Migration0033 from "./Migrations/033_ProjectionThreadsSettled.ts";
import Migration0034 from "./Migrations/034_ProjectionThreadsSnoozed.ts";
import Migration0035 from "./Migrations/035_ProjectionThreadTitleRegeneration.ts";
import Migration0036 from "./Migrations/036_ProjectionThreadsPinned.ts";
import Migration0037 from "./Migrations/037_ProjectionTurnsKeysetIndex.ts";
import Migration0038 from "./Migrations/038_ProjectionThreadsPinOrderKey.ts";
import Migration0039 from "./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts";
import Migration0040 from "./Migrations/040_ProjectionProjectFaviconPath.ts";
import Migration0041 from "./Migrations/041_AuthSessionClientConnection.ts";
import Migration0042 from "./Migrations/042_ProjectionThreadLinkedPullRequest.ts";
import Migration0043 from "./Migrations/043_ProjectionThreadsUnsettledAt.ts";
import Migration0044 from "./Migrations/044_ClearAutomaticProjectModelDefaults.ts";
import Migration0045 from "./Migrations/045_ProjectionProjectsAutoPull.ts";
import Migration0046 from "./Migrations/046_RepairAutomaticSettlementTimestamps.ts";
import Migration0047 from "./Migrations/047_ProjectionProjectIcon.ts";
import Migration0048 from "./Migrations/048_ProjectionThreadBranchPullRequest.ts";
import Migration0049 from "./Migrations/049_ProjectionThreadsActiveOrderKey.ts";
import Migration0050 from "./Migrations/050_ProjectionThreadPullRequests.ts";
import Migration0051 from "./Migrations/051_ProjectionThreadMessageContext.ts";
import Migration0052 from "./Migrations/052_ProjectionThreadTitleState.ts";
import Migration0053 from "./Migrations/053_PullRequestFilesViewed.ts";
import Migration0054 from "./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts";
import Migration0055 from "./Migrations/055_OrchestrationV2.ts";
import Migration0056 from "./Migrations/056_RemoveRedundantProjectionIndexes.ts";
import Migration0057 from "./Migrations/057_WorkbenchSelectionBudget.ts";
import Migration0070 from "./Migrations/070_WorkbenchModelShares.ts";
import Migration0071 from "./Migrations/071_WorkbenchManagedSkillOptOuts.ts";
import Migration0072 from "./Migrations/072_WorkbenchAgentReplies.ts";
import Migration0073 from "./Migrations/073_WorkbenchModelShareInvites.ts";
import Migration0074 from "./Migrations/074_WorkbenchCampaigns.ts";
import Migration0075 from "./Migrations/075_WorkbenchCampaignUploadedMedia.ts";
import Migration0076 from "./Migrations/076_WorkbenchCampaignGenerationJobs.ts";
import Migration0077 from "./Migrations/077_WorkbenchCampaignMediaLinks.ts";
import Migration0078 from "./Migrations/078_WorkbenchCampaignGenerationWaiting.ts";
import Migration0079 from "./Migrations/079_WorkbenchContentStudio.ts";
import Migration0080 from "./Migrations/080_WorkbenchGenerationReservations.ts";
import Migration0081 from "./Migrations/081_ProjectionProjectsStandingContext.ts";
import Migration0082 from "./Migrations/082_ProjectionProjectsCoordinatorThread.ts";
import Migration0083 from "./Migrations/083_ProjectionProjectsPausedAt.ts";
import Migration0084 from "./Migrations/084_AutoPilotModelChecks.ts";
import Migration0085 from "./Migrations/085_ReservedSlot.ts";
import Migration0086 from "./Migrations/086_AgentDirector.ts";
import Migration0087 from "./Migrations/087_RoutingOutcomeEvidence.ts";
import Migration0088 from "./Migrations/088_WorkbenchAutoPilotAdvice.ts";
import Migration0089 from "./Migrations/089_WorkbenchTaskCompletions.ts";
import Migration0090 from "./Migrations/090_WorkbenchAgentAccounts.ts";
import Migration0092 from "./Migrations/092_ScheduledTaskExecution.ts";
import Migration0098 from "./Migrations/098_ComputerActions.ts";
import Migration0099 from "./Migrations/099_DirectorScout.ts";
import Migration0100 from "./Migrations/100_AuthSessionClientAppCommit.ts";
import Migration0101 from "./Migrations/101_DirectorQuestionAnswers.ts";
import Migration0102 from "./Migrations/102_ScheduledTaskRunThread.ts";
import Migration0103 from "./Migrations/103_DirectorItemRequester.ts";
import Migration0104 from "./Migrations/104_DirectorTurnSpend.ts";
import Migration0106 from "./Migrations/106_SignInClosedReason.ts";
import Migration0109 from "./Migrations/109_ScoutReviewItem.ts";
import Migration0110 from "./Migrations/110_HotQueryPartialIndexes.ts";
import Migration0111 from "./Migrations/111_SteadyStateHotQueryIndexes.ts";
import Migration0112 from "./Migrations/112_RecoveryAndPrSyncHotQueryIndexes.ts";
import Migration0113 from "./Migrations/113_ActiveRetentionHotQueryIndexes.ts";
import Migration0114 from "./Migrations/114_ShellRecoveryAndSettlementHotQueryIndexes.ts";
import Migration0115 from "./Migrations/115_RecoveryAndDirectorEventHotQueryIndexes.ts";
import Migration0116 from "./Migrations/116_ShellNodesAndRunawayHotQueryIndexes.ts";
import Migration0117 from "./Migrations/117_RecoveryStreamingAndScoutIndexes.ts";
import Migration0118 from "./Migrations/118_RoutingAndShellHotQueryIndexes.ts";
import Migration0119 from "./Migrations/119_LimitRecoveryAndSpendHotQueryIndexes.ts";
import Migration0120 from "./Migrations/120_SettlementArchiveAndPinnedHotQueryIndexes.ts";
import Migration0121 from "./Migrations/121_TurnItemsTimelineCoveringIndex.ts";
import Migration0122 from "./Migrations/122_ProviderTurnsCompletedUsageIndex.ts";
import Migration0123 from "./Migrations/123_PaidAccountSpendAndRoutingMoveIndexes.ts";
import Migration0124 from "./Migrations/124_ShellAnsweringModelIndex.ts";
import Migration0125 from "./Migrations/125_ThreadSearchMessageFtsIndex.ts";
import Migration0126 from "./Migrations/126_DirectorAskRepeatAndSecondRead.ts";
import Migration0127 from "./Migrations/127_DirectorStandingRules.ts";
import Migration0128 from "./Migrations/128_DirectorTriageAndRecommendation.ts";
import Migration0129 from "./Migrations/129_ScheduledTaskJobKind.ts";
import Migration0130 from "./Migrations/130_DirectorConcurrencyCeilings.ts";
import Migration0131 from "./Migrations/131_LinkedPullRequestThreadsIndex.ts";
import Migration0132 from "./Migrations/132_DirectorItemsClosedUpdatedIndex.ts";
import Migration0133 from "./Migrations/133_SubagentResultsRecoveryIndex.ts";
import Migration0134 from "./Migrations/134_ProviderAutoUpdateAndThreadSearchIndexes.ts";
import Migration0135 from "./Migrations/135_RestartStoppedRecoveryIndex.ts";
import Migration0136 from "./Migrations/136_ThreadTurnItemCounts.ts";
import Migration0137 from "./Migrations/137_DeduplicateLinkedPullRequestNumbers.ts";
import Migration0138 from "./Migrations/138_VoiceCallMemories.ts";
import Migration0139 from "./Migrations/139_DirectorRings.ts";
import Migration0140 from "./Migrations/140_DirectorVoiceWork.ts";
import Migration0141 from "./Migrations/141_DirectorUsageLimitHold.ts";
import Migration0142 from "./Migrations/142_DirectorEventsKindAtIndex.ts";
import Migration0143 from "./Migrations/143_DirectorReminders.ts";
import Migration0108 from "./Migrations/108_DirectorHandling.ts";
import Migration0107 from "./Migrations/107_DirectorItemModel.ts";
import Migration0105 from "./Migrations/105_DirectorItemRunAgains.ts";
import Migration0091 from "./Migrations/091_ReconcileReleaseLines.ts";
import Migration0093 from "./Migrations/093_DirectorInitiatives.ts";
import Migration0094 from "./Migrations/094_DirectorItems.ts";
import Migration0095 from "./Migrations/095_DirectorLanes.ts";
import Migration0096 from "./Migrations/096_DirectorEvents.ts";
import Migration0097 from "./Migrations/097_HostControlEvents.ts";
import Migration0069 from "./Migrations/069_WorkbenchAgentSecretOrigins.ts";
import Migration0068 from "./Migrations/068_WorkbenchAgentSecrets.ts";
import Migration0067 from "./Migrations/067_WorkbenchAgentCheckIns.ts";
import Migration0066 from "./Migrations/066_WorkbenchPushDevices.ts";
import Migration0065 from "./Migrations/065_WorkbenchRoutingDecisions.ts";
import Migration0064 from "./Migrations/064_WorkbenchAgentAssets.ts";
import Migration0063 from "./Migrations/063_WorkbenchAgents.ts";
import Migration0062 from "./Migrations/062_WorkbenchFreeRequests.ts";
import Migration0061 from "./Migrations/061_WorkbenchRunObservations.ts";
import Migration0060 from "./Migrations/060_WorkbenchRouteQualification.ts";
import Migration0059 from "./Migrations/059_WorkbenchManagedSkills.ts";
import Migration0058 from "./Migrations/058_WorkbenchSelectionAdvice.ts";

/**
 * Migration loader with all migrations defined inline.
 *
 * Key format: "{id}_{name}" where:
 * - id: numeric migration ID (determines execution order)
 * - name: descriptive name for the migration
 *
 * Uses Migrator.fromRecord which parses the key format and
 * returns migrations sorted by ID.
 */
export const migrationEntries = [
  [1, "OrchestrationEvents", Migration0001],
  [2, "OrchestrationCommandReceipts", Migration0002],
  [3, "CheckpointDiffBlobs", Migration0003],
  [4, "ProviderSessionRuntime", Migration0004],
  [5, "Projections", Migration0005],
  [6, "ProjectionThreadSessionRuntimeModeColumns", Migration0006],
  [7, "ProjectionThreadMessageAttachments", Migration0007],
  [8, "ProjectionThreadActivitySequence", Migration0008],
  [9, "ProviderSessionRuntimeMode", Migration0009],
  [10, "ProjectionThreadsRuntimeMode", Migration0010],
  [11, "OrchestrationThreadCreatedRuntimeMode", Migration0011],
  [12, "ProjectionThreadsInteractionMode", Migration0012],
  [13, "ProjectionThreadProposedPlans", Migration0013],
  [14, "ProjectionThreadProposedPlanImplementation", Migration0014],
  [15, "ProjectionTurnsSourceProposedPlan", Migration0015],
  [16, "CanonicalizeModelSelections", Migration0016],
  [17, "ProjectionThreadsArchivedAt", Migration0017],
  [18, "ProjectionThreadsArchivedAtIndex", Migration0018],
  [19, "ProjectionSnapshotLookupIndexes", Migration0019],
  [20, "AuthAccessManagement", Migration0020],
  [21, "AuthSessionClientMetadata", Migration0021],
  [22, "AuthSessionLastConnectedAt", Migration0022],
  [23, "ProjectionThreadShellSummary", Migration0023],
  [24, "BackfillProjectionThreadShellSummary", Migration0024],
  [25, "CleanupInvalidProjectionPendingApprovals", Migration0025],
  [26, "CanonicalizeModelSelectionOptions", Migration0026],
  [27, "ProviderSessionRuntimeInstanceId", Migration0027],
  [28, "ProjectionThreadSessionInstanceId", Migration0028],
  [29, "ProjectionThreadDetailOrderingIndexes", Migration0029],
  [30, "ProjectionThreadShellArchiveIndexes", Migration0030],
  [31, "AuthAuthorizationScopes", Migration0031],
  [32, "AuthPairingProofKeyThumbprint", Migration0032],
  [33, "ProjectionThreadsSettled", Migration0033],
  [34, "ProjectionThreadsSnoozed", Migration0034],
  [35, "ProjectionThreadTitleRegeneration", Migration0035],
  [36, "ProjectionThreadsPinned", Migration0036],
  [37, "ProjectionTurnsKeysetIndex", Migration0037],
  [38, "ProjectionThreadsPinOrderKey", Migration0038],
  [39, "ProjectionProjectsDefaultThreadEnvMode", Migration0039],
  [40, "ProjectionProjectFaviconPath", Migration0040],
  [41, "AuthSessionClientConnection", Migration0041],
  [42, "ProjectionThreadLinkedPullRequest", Migration0042],
  [43, "ProjectionThreadsUnsettledAt", Migration0043],
  [44, "ClearAutomaticProjectModelDefaults", Migration0044],
  [45, "ProjectionProjectsAutoPull", Migration0045],
  [46, "RepairAutomaticSettlementTimestamps", Migration0046],
  [47, "ProjectionProjectIcon", Migration0047],
  [48, "ProjectionThreadBranchPullRequest", Migration0048],
  [49, "ProjectionThreadsActiveOrderKey", Migration0049],
  [50, "ProjectionThreadPullRequests", Migration0050],
  [51, "ProjectionThreadMessageContext", Migration0051],
  [52, "ProjectionThreadTitleState", Migration0052],
  [53, "PullRequestFilesViewed", Migration0053],
  [54, "ProjectionThreadsAutoSettleDisabledAt", Migration0054],
  // Released as 53 and 54 in V2 previews; reconcileV2PreviewMigration preserves their ledger.
  // Preserve this migration's schema. Future V2 schema changes need new migrations.
  [55, "OrchestrationV2", Migration0055],
  [56, "RemoveRedundantProjectionIndexes", Migration0056],
  [57, "WorkbenchSelectionBudget", Migration0057],
  [58, "WorkbenchSelectionAdvice", Migration0058],
  [59, "WorkbenchManagedSkills", Migration0059],
  [60, "WorkbenchRouteQualification", Migration0060],
  [61, "WorkbenchRunObservations", Migration0061],
  [62, "WorkbenchFreeRequests", Migration0062],
  [63, "WorkbenchAgents", Migration0063],
  [64, "WorkbenchAgentAssets", Migration0064],
  [65, "WorkbenchRoutingDecisions", Migration0065],
  [66, "WorkbenchPushDevices", Migration0066],
  [67, "WorkbenchAgentCheckIns", Migration0067],
  [68, "WorkbenchAgentSecrets", Migration0068],
  [69, "WorkbenchAgentSecretOrigins", Migration0069],
  [70, "WorkbenchModelShares", Migration0070],
  [71, "WorkbenchManagedSkillOptOuts", Migration0071],
  [72, "WorkbenchAgentReplies", Migration0072],
  [73, "WorkbenchModelShareInvites", Migration0073],
  [74, "WorkbenchCampaigns", Migration0074],
  [75, "WorkbenchCampaignUploadedMedia", Migration0075],
  [76, "WorkbenchCampaignGenerationJobs", Migration0076],
  [77, "WorkbenchCampaignMediaLinks", Migration0077],
  [78, "WorkbenchCampaignGenerationWaiting", Migration0078],
  [79, "WorkbenchContentStudio", Migration0079],
  [80, "WorkbenchGenerationReservations", Migration0080],
  [81, "ProjectionProjectsStandingContext", Migration0081],
  [82, "ProjectionProjectsCoordinatorThread", Migration0082],
  [83, "ProjectionProjectsPausedAt", Migration0083],
  [84, "AutoPilotModelChecks", Migration0084],
  [85, "ReservedSlot", Migration0085],
  [86, "AgentDirector", Migration0086],
  // Auto-Pilot (#44) used 85 and 86 on its own branch; 86 was already AgentDirector on the
  // live database, and the migrator only runs ids above the latest recorded one, so they run here.
  [87, "RoutingOutcomeEvidence", Migration0087],
  [88, "WorkbenchAutoPilotAdvice", Migration0088],
  // 85-88 above are the live server's ledger. The Agents-tab line numbered its own migrations
  // differently (see 091); its new ones follow here, and 091 reconciles a database from that line.
  [89, "WorkbenchTaskCompletions", Migration0089],
  [90, "WorkbenchAgentAccounts", Migration0090],
  [91, "ReconcileReleaseLines", Migration0091],
  [92, "ScheduledTaskExecution", Migration0092],
  [93, "DirectorInitiatives", Migration0093],
  [94, "DirectorItems", Migration0094],
  [95, "DirectorLanes", Migration0095],
  [96, "DirectorEvents", Migration0096],
  [97, "HostControlEvents", Migration0097],
  [98, "ComputerActions", Migration0098],
  [99, "DirectorScout", Migration0099],
  [100, "AuthSessionClientAppCommit", Migration0100],
  [101, "DirectorQuestionAnswers", Migration0101],
  [102, "ScheduledTaskRunThread", Migration0102],
  [103, "DirectorItemRequester", Migration0103],
  [104, "DirectorTurnSpend", Migration0104],
  [105, "DirectorItemRunAgains", Migration0105],
  [106, "SignInClosedReason", Migration0106],
  [107, "DirectorItemModel", Migration0107],
  [108, "DirectorHandling", Migration0108],
  [109, "ScoutReviewItem", Migration0109],
  [110, "HotQueryPartialIndexes", Migration0110],
  [111, "SteadyStateHotQueryIndexes", Migration0111],
  [112, "RecoveryAndPrSyncHotQueryIndexes", Migration0112],
  [113, "ActiveRetentionHotQueryIndexes", Migration0113],
  [114, "ShellRecoveryAndSettlementHotQueryIndexes", Migration0114],
  [115, "RecoveryAndDirectorEventHotQueryIndexes", Migration0115],
  [116, "ShellNodesAndRunawayHotQueryIndexes", Migration0116],
  [117, "RecoveryStreamingAndScoutIndexes", Migration0117],
  [118, "RoutingAndShellHotQueryIndexes", Migration0118],
  [119, "LimitRecoveryAndSpendHotQueryIndexes", Migration0119],
  [120, "SettlementArchiveAndPinnedHotQueryIndexes", Migration0120],
  [121, "TurnItemsTimelineCoveringIndex", Migration0121],
  [122, "ProviderTurnsCompletedUsageIndex", Migration0122],
  [123, "PaidAccountSpendAndRoutingMoveIndexes", Migration0123],
  [124, "ShellAnsweringModelIndex", Migration0124],
  [125, "ThreadSearchMessageFtsIndex", Migration0125],
  [126, "DirectorAskRepeatAndSecondRead", Migration0126],
  [127, "DirectorStandingRules", Migration0127],
  [128, "DirectorTriageAndRecommendation", Migration0128],
  [129, "ScheduledTaskJobKind", Migration0129],
  [130, "DirectorConcurrencyCeilings", Migration0130],
  [131, "LinkedPullRequestThreadsIndex", Migration0131],
  [132, "DirectorItemsClosedUpdatedIndex", Migration0132],
  [133, "SubagentResultsRecoveryIndex", Migration0133],
  [134, "ProviderAutoUpdateAndThreadSearchIndexes", Migration0134],
  [135, "RestartStoppedRecoveryIndex", Migration0135],
  [136, "ThreadTurnItemCounts", Migration0136],
  [137, "DeduplicateLinkedPullRequestNumbers", Migration0137],
  [138, "VoiceCallMemories", Migration0138],
  [139, "DirectorRings", Migration0139],
  [140, "DirectorVoiceWork", Migration0140],
  [141, "DirectorUsageLimitHold", Migration0141],
  [142, "DirectorEventsKindAtIndex", Migration0142],
  [143, "DirectorReminders", Migration0143],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

/**
 * Names the other release lines recorded at these ids before they were unified. 091 brings such a
 * database to this build's schema, so these rows are expected history, not divergence.
 */
export const reconciledMigrationNames = new Map<number, ReadonlySet<string>>([
  // Agents-tab line (desktop 97/98, Windows 0.0.67, and its unreleased tip).
  [85, new Set(["RoutingOutcomeEvidence"])],
  [87, new Set(["ReconcileRoutingOutcomeEvidence"])],
  [88, new Set(["WorkbenchTaskCompletions"])],
  [89, new Set(["WorkbenchAgentAccounts"])],
  // Auto-Pilot's own branch numbering on main (85 RoutingOutcomeEvidence, 86 the advice table).
  [86, new Set(["WorkbenchAutoPilotAdvice"])],
]);

const makeMigrationLoader = (throughId?: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      migrationEntries
        .filter(([id]) => throughId === undefined || id <= throughId)
        .map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
  );

/**
 * Migrator run function - no schema dumping needed
 * Uses the base Migrator.make without platform dependencies
 */
const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

/**
 * Run all pending migrations.
 *
 * Creates the migrations tracking table (effect_sql_migrations) if it doesn't exist,
 * then runs any migrations with ID greater than the latest recorded migration.
 *
 * Returns array of [id, name] tuples for migrations that were run.
 *
 * @returns Effect containing array of executed migrations
 */
export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const previewMigrations =
    toMigrationInclusive === undefined || toMigrationInclusive >= 55
      ? yield* reconcileV2PreviewMigration()
      : [];
  const executedMigrations = [
    ...previewMigrations,
    ...(yield* run({ loader: makeMigrationLoader(toMigrationInclusive) })),
  ];
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0
    ? Effect.logDebug("Database schema is current")
    : Effect.log("Migrations ran successfully").pipe(Effect.annotateLogs({ migrations }));

  // The migrator keys on migration_id: a database that recorded a different
  // migration under a shared id (local or fork builds) keeps that id and
  // silently skips this build's migration at it. Surface the divergence so the
  // skipped schema change is diagnosable.
  const sql = yield* SqlClient.SqlClient;
  const recorded = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
  }>`SELECT migration_id, name FROM effect_sql_migrations`;
  const manifestNames = new Map<number, string>(migrationEntries.map(([id, name]) => [id, name]));
  const divergent = recorded.flatMap((row) => {
    const expected = manifestNames.get(row.migration_id);
    if (expected === undefined) {
      return [`${row.migration_id}:${row.name} (unknown to this build)`];
    }
    return expected === row.name || reconciledMigrationNames.get(row.migration_id)?.has(row.name)
      ? []
      : [`${row.migration_id}:${row.name} (this build: ${expected})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return executedMigrations;
});
