import * as DirectorSessions from "./director/DirectorSessions.ts";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as ProviderQuotaStore from "./provider/ProviderQuotaStore.ts";
import * as DictationPolish from "./voice/DictationPolish.ts";
import * as DictationPolishContext from "./voice/DictationPolishContext.ts";
import * as DictationPolishCredentials from "./voice/DictationPolishCredentials.ts";
import * as ComputerPlannerSend from "./voice/ComputerPlannerSend.ts";
import * as VoiceComputer from "./voice/VoiceComputer.ts";
import * as VoiceConversation from "./voice/VoiceConversation.ts";
import { voiceHttpApiLayer } from "./voice/http.ts";
import * as VoiceDirectorLlm from "./voice/VoiceDirectorLlm.ts";
import * as VoiceDirectorStream from "./voice/VoiceDirectorStream.ts";
import * as VoiceBusinessFacts from "./voice/voiceBusinessFacts.ts";
import { openCallsRouteLayer } from "./voice/openCallsRoute.ts";
import * as VoiceCallQuality from "./voice/voiceCallQuality.ts";
import * as VoiceDirectorApps from "./voice/VoiceDirectorApps.ts";
import * as VoiceDirectorReminders from "./voice/VoiceDirectorReminders.ts";
import * as VoiceDirectorTools from "./voice/VoiceDirectorTools.ts";
import * as VoiceLock from "./voice/VoiceLock.ts";
import * as VoiceOwnNames from "./voice/VoiceOwnNames.ts";
import * as VoiceSelfCheck from "./voice/VoiceSelfCheck.ts";
import * as VoiceTurnEnd from "./voice/VoiceTurnEnd.ts";
import * as VoiceWorkReports from "./voice/VoiceWorkReports.ts";
import * as AccountSync from "./cloud/AccountSync.ts";
import * as AgentBrief from "./agents/AgentBrief.ts";
import * as AgentGoalFallback from "./agents/AgentGoalFallback.ts";
import * as AgentReplies from "./agents/AgentReplies.ts";
import * as CampaignConnection from "./campaigns/CampaignConnection.ts";
import * as CampaignPublisher from "./campaigns/CampaignPublisher.ts";
import * as CampaignService from "./campaigns/CampaignService.ts";
import * as StudioStore from "./campaigns/studio/StudioStore.ts";
import * as StudioAssetFiles from "./campaigns/studio/StudioAssetFiles.ts";
import * as StudioService from "./campaigns/studio/StudioService.ts";
import * as StudioMedia from "./campaigns/studio/StudioMedia.ts";
import * as CampaignStore from "./campaigns/CampaignStore.ts";
import * as CampaignMediaLinks from "./campaigns/storage/CampaignMediaLinks.ts";
import { campaignMediaRouteLayer } from "./campaigns/storage/campaignMediaHttp.ts";
import * as CampaignStorage from "./campaigns/storage/CampaignStorage.ts";
import * as CampaignThreadNotifier from "./campaigns/CampaignThreadNotifier.ts";
import * as GenerationService from "./campaigns/generation/GenerationService.ts";
import * as GenerationStore from "./campaigns/generation/GenerationStore.ts";
import * as DirectorDispatch from "./director/DirectorDispatch.ts";
import * as DirectorKernel from "./director/DirectorKernel.ts";
import * as DirectorAskPush from "./director/DirectorAskPush.ts";
import * as DirectorHealthPush from "./director/DirectorHealthPush.ts";
import * as DirectorOpsAlert from "./director/DirectorOpsAlert.ts";
import * as OpsAlert from "./director/OpsAlert.ts";
import * as DirectorTurnSpend from "./director/DirectorTurnSpend.ts";
import * as OrgLoader from "./director/OrgLoader.ts";
import * as AccountRebalance from "./director/AccountRebalance.ts";
import * as ModelGuide from "./director/ModelGuide.ts";
import * as DirectorScout from "./director/DirectorScout.ts";
import * as ScoutWorld from "./director/ScoutWorld.ts";
import * as DirectorStore from "./director/DirectorStore.ts";
import * as Evidence from "./director/Evidence.ts";
import * as KnowledgeBaseService from "./knowledge/KnowledgeBaseService.ts";
import * as AgentGoals from "./agents/AgentGoals.ts";
import * as AgentTasks from "./agents/AgentTasks.ts";
import * as AgentApprovals from "./agents/AgentApprovals.ts";
import * as AgentSecrets from "./agents/AgentSecrets.ts";
import * as ScheduledTaskRuns from "./scheduledTasks/ScheduledTaskRuns.ts";
import * as AgentWorkspace from "./agents/AgentWorkspace.ts";
import * as DevicePush from "./push/DevicePush.ts";
import * as DirectorRing from "./push/DirectorRing.ts";
import * as RunAttemptObservation from "./routing/RunAttemptObservation.ts";
import type { RelayManagedEndpointRuntimeConfig } from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Random from "effect/Random";
import * as Semaphore from "effect/Semaphore";
import * as StorageCleanup from "./storageCleanup.ts";
import * as ProviderAutoUpdate from "./provider/providerAutoUpdate.ts";
import * as ProviderMaintenanceRunner from "./provider/providerMaintenanceRunner.ts";
import * as PullRequestSyncReactor from "./orchestration-v2/PullRequestSyncReactor.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentHttpApi, type RepositoryIdentity } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Schedule from "effect/Schedule";
import { FetchHttpClient, HttpRouter, HttpServer } from "effect/unstable/http";
import * as HttpApiBuilder from "effect/unstable/httpapi/HttpApiBuilder";

import * as BackgroundPolicy from "./background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "./background/HostPowerMonitor.ts";
import * as ServerConfig from "./config.ts";
import {
  otlpTracesProxyRouteLayer,
  assetRouteLayer,
  attachmentUploadRouteLayer,
  serverEnvironmentHttpApiLayer,
  staticAndDevRouteLayer,
  browserApiCorsLayer,
  httpCompressionLayer,
  untracedRequestsLayer,
} from "./http.ts";
import { guardHttpResponseWriteErrors } from "./httpResponseErrorGuard.ts";
import { fixPath } from "./os-jank.ts";
import { websocketRpcRouteLayer } from "./ws.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as NodePtyAdapter from "./terminal/NodePtyAdapter.ts";
import { pullRequestHttpApiLayer } from "./pullRequest/http.ts";
import * as PullRequestProviderRegistry from "./pullRequest/PullRequestProviderRegistry.ts";
import * as PullRequestService from "./pullRequest/PullRequestService.ts";
import * as SqlitePersistence from "./persistence/Layers/Sqlite.ts";
import * as PullRequestFilesViewed from "./persistence/PullRequestFilesViewed.ts";
import * as ServerLifecycleEvents from "./serverLifecycleEvents.ts";
import * as AnalyticsService from "./telemetry/AnalyticsService.ts";
import * as EffectOutbox from "./orchestration-v2/EffectOutbox.ts";
import * as ProviderEventIngestor from "./orchestration-v2/ProviderEventIngestor.ts";
import * as ModelManifest from "./provider/ModelManifest.ts";
import { modelShareProxyRouteLayer } from "./provider/ModelShareProxy.ts";
import { modelSharesHttpApiLayer } from "./provider/modelShareHttp.ts";
import * as ModelShareInviteRelay from "./provider/ModelShareInviteRelay.ts";
import * as ModelShares from "./provider/ModelShares.ts";
import * as ResetCreditCoordinator from "./provider/Layers/resetCreditCoordinator.ts";
import * as ProviderEventLoggers from "./provider/Layers/ProviderEventLoggers.ts";
import * as OpenCodeRuntime from "./provider/opencodeRuntime.ts";
import * as OpenCodeServerLedger from "./provider/OpenCodeServerLedger.ts";
import { AcpRegistryCatalogLive } from "./provider/Layers/AcpRegistryCatalog.ts";
import * as CheckpointDiffQuery from "./checkpointing/CheckpointDiffQuery.ts";
import * as CheckpointStore from "./checkpointing/CheckpointStore.ts";
import * as AzureDevOpsCli from "./sourceControl/AzureDevOpsCli.ts";
import * as BitbucketApi from "./sourceControl/BitbucketApi.ts";
import * as GitHubCli from "./sourceControl/GitHubCli.ts";
import * as GitLabCli from "./sourceControl/GitLabCli.ts";
import * as ForgejoCli from "./sourceControl/ForgejoCli.ts";
import * as TextGeneration from "./textGeneration/TextGeneration.ts";
import { ProviderInstanceRegistryHydrationLive } from "./provider/Layers/ProviderInstanceRegistryHydration.ts";
import * as TerminalManager from "./terminal/Manager.ts";
import * as McpHttpServer from "./mcp/McpHttpServer.ts";
import * as McpSessionRegistry from "./mcp/McpSessionRegistry.ts";
import * as PreviewAutomationBroker from "./mcp/PreviewAutomationBroker.ts";
import * as HostComputerBroker from "./mcp/HostComputerBroker.ts";
import * as DeviceService from "./device/DeviceService.ts";
import { deviceHubProxyRouteLayer } from "./device/DeviceHubProxy.ts";
import * as PreviewManager from "./preview/Manager.ts";
import * as PortScanner from "./preview/PortScanner.ts";
import * as MediaEdit from "./media/MediaEdit.ts";
import * as MediaService from "./media/MediaService.ts";
import { computerThreadTitle, signInHolds } from "./computers/ComputerHolds.ts";
import * as ComputerService from "./computers/ComputerService.ts";
import { computerClipboardRouteLayer } from "./computers/ComputerClipboardRoute.ts";
import { computerLiveViewRouteLayer } from "./computers/ComputerLiveViewRoute.ts";
import * as Podman from "./computers/Podman.ts";
import * as ComputerActionLog from "./computers/ComputerActionLog.ts";
import * as ComputerPreviewHost from "./computers/ComputerPreviewHost.ts";
import * as SignInWatcher from "./computers/SignInWatcher.ts";
import * as ProcessRunner from "./processRunner.ts";
import * as GitManager from "./git/GitManager.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import * as Keybindings from "./keybindings.ts";
import * as ServerRuntimeStartup from "./serverRuntimeStartup.ts";
import * as AgentAwarenessRelay from "./relay/AgentAwarenessRelay.ts";
import { hasCloudPublicConfig } from "./cloud/publicConfig.ts";
import { ProviderRegistryLive } from "./provider/Layers/ProviderRegistry.ts";
import * as ServerSettings from "./serverSettings.ts";
import * as ProjectEnrichmentService from "./project/ProjectEnrichmentService.ts";
import * as NativeAppIconResolver from "./assets/NativeAppIconResolver.ts";
import * as AntigravityInstallation from "./provider/AntigravityInstallation.ts";
import * as CodexInstallation from "./provider/CodexInstallation.ts";
import * as ProviderInstanceRegistry from "./provider/Services/ProviderInstanceRegistry.ts";
import * as ProviderAdapterRegistry from "./orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "./provider/Services/ProviderRegistry.ts";
import { ProviderUsageLimitsIngestionLive } from "./provider/Layers/ProviderUsageLimitsIngestion.ts";
import * as UsageLimitSources from "./usage/UsageLimitSources.ts";
import * as ProjectFaviconResolver from "./project/ProjectFaviconResolver.ts";
import * as T3ProjectFileLoader from "./project/T3ProjectFileLoader.ts";
import * as RepositoryIdentityResolver from "./project/RepositoryIdentityResolver.ts";
import * as WorkspaceEntries from "./workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./workspace/WorkspacePaths.ts";
import * as GitVcsDriver from "./vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "./vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "./vcs/VcsProjectConfig.ts";
import * as VcsProcess from "./vcs/VcsProcess.ts";
import * as VcsProvisioningService from "./vcs/VcsProvisioningService.ts";
import * as VcsStatusBroadcaster from "./vcs/VcsStatusBroadcaster.ts";
import * as ProjectCloneTracker from "./project/ProjectCloneTracker.ts";
import * as GitWorkflowService from "./git/GitWorkflowService.ts";
import { directorHttpApiLayer } from "./director/http.ts";
import { reviewHttpApiLayer } from "./review/http.ts";
import * as ReviewService from "./review/ReviewService.ts";
import * as ThreadChanges from "./review/ThreadChanges.ts";
import * as SourceControlProviderRegistry from "./sourceControl/SourceControlProviderRegistry.ts";
import * as PullRequestReadCache from "./pullRequest/PullRequestReadCache.ts";
import * as SourceControlRateLimit from "./sourceControl/SourceControlRateLimit.ts";
import * as SourceControlRepositoryService from "./sourceControl/SourceControlRepositoryService.ts";
import * as WorktreeSetupTracker from "./project/WorktreeSetupTracker.ts";
import { ObservabilityLive } from "./observability/Layers/Observability.ts";
import * as HeapSnapshot from "./observability/HeapSnapshot.ts";
import * as EventLoopMonitor from "./observability/EventLoopMonitor.ts";
import * as ServerEnvironment from "./environment/ServerEnvironment.ts";
import * as RemoteOpenTargets from "./environment/RemoteOpenTargets.ts";
import * as AccountSignIn from "./auth/AccountSignIn.ts";
import { authHttpApiLayer, environmentAuthenticatedAuthLayer } from "./auth/http.ts";
import * as ReplayMarkers from "./auth/replayMarkers.ts";
import * as AuthRecordPruning from "./auth/authRecordPruning.ts";
import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import {
  connectHttpApiLayer,
  pendingServiceUpdateExists,
  reconcileDesiredCloudLinkIfStillDesired,
  recoverManagedCloudTunnel,
  registerManagedCloudTunnelRecovery,
  startManagedCloudTunnelIfOriginConfirmed,
  releaseManagedTunnelOnShutdown,
} from "./cloud/http.ts";
import { serverRelayBrokerTracingLayer } from "./cloud/relayTracing.ts";
import { shouldRetryCloudLink } from "./cloud/relayResponse.ts";
import * as CloudManagedEndpointRuntime from "./cloud/ManagedEndpointRuntime.ts";
import {
  MANAGED_TUNNEL_FIRST_REGISTRATION_JITTER,
  MANAGED_TUNNEL_RECOVERY_COOLDOWN,
  managedTunnelStartupAction,
  retryManagedTunnelRegistration,
} from "./cloud/managedTunnelStartup.ts";
import * as CloudCliTokenManager from "./cloud/CliTokenManager.ts";
import * as CloudCliState from "./cloud/CliState.ts";
import * as ServerSelfUpdate from "./cloud/selfUpdate.ts";
import * as DesktopAppUpdate from "./desktopUpdate/DesktopAppUpdate.ts";
import * as ServiceLauncherClient from "./cloud/serviceLauncherClient.ts";
import * as ProcessDiagnostics from "./diagnostics/ProcessDiagnostics.ts";
import * as IdAllocatorV2 from "./orchestration-v2/IdAllocator.ts";
import * as RunAdmission from "./orchestration-v2/RunAdmission.ts";
import * as HostResources from "./resourceTelemetry/HostResources.ts";
import * as ProcessResourceMonitor from "./diagnostics/ProcessResourceMonitor.ts";
import * as TraceDiagnostics from "./diagnostics/TraceDiagnostics.ts";
import * as DesktopTelemetryReceiver from "./resourceTelemetry/DesktopTelemetryReceiver.ts";
import * as NativeTelemetryClient from "./resourceTelemetry/NativeTelemetryClient.ts";
import * as ResourceAttribution from "./resourceTelemetry/ResourceAttribution.ts";
import * as ResourceMonitorBinary from "./resourceTelemetry/ResourceMonitorBinary.ts";
import * as ResourceTelemetry from "./resourceTelemetry/ResourceTelemetry.ts";
import * as ThreadCosts from "./usage/ThreadCosts.ts";
import * as UsageService from "./usage/UsageService.ts";
import {
  OrchestrationEventInfrastructureLayerLive,
  OrchestrationV2EventSinkLayerLive,
  OrchestrationV2ProductionLayerLive,
  ProjectServiceLayerLive,
  ProjectSetupScriptRunnerLayerLive,
} from "./orchestration-v2/runtimeLayer.ts";
import * as ProjectStore from "./orchestration-v2/ProjectStore.ts";
import * as JevAdvisor from "./routing/JevAdvisor.ts";
import * as ManagedSkillCatalog from "./skills/ManagedSkillCatalog.ts";
import * as SkillPackDownloader from "./skills/SkillPackDownloader.ts";
import * as SkillPackInstaller from "./skills/SkillPackInstaller.ts";
import * as RoutingService from "./routing/RoutingService.ts";
import * as ReplySuggestionService from "./orchestration-v2/ReplySuggestionService.ts";
import * as ThreadTransfer from "./orchestration-v2/ThreadTransfer.ts";
import * as RoutingDecisionStore from "./routing/RoutingDecisionStore.ts";
import * as RouteQualificationService from "./routing/RouteQualificationService.ts";
import * as RouteQualificationStore from "./routing/RouteQualificationStore.ts";
import * as AutoPilotEndpoints from "./routing/AutoPilotEndpoints.ts";
import * as SelectionBudgetStore from "./routing/SelectionBudgetStore.ts";
import * as ThreadSearch from "./orchestration-v2/ThreadSearch.ts";
import * as ResourceCleanupService from "./orchestration-v2/ResourceCleanupService.ts";
import * as SettlementKnowledgeBase from "./orchestration-v2/SettlementKnowledgeBase.ts";
import * as ThreadSettlementService from "./orchestration-v2/ThreadSettlementService.ts";
import * as ThreadPullRequestService from "./orchestration-v2/ThreadPullRequestService.ts";
import * as RunFinalizationService from "./orchestration-v2/RunFinalizationService.ts";
import * as ProjectionStoreV2 from "./orchestration-v2/ProjectionStore.ts";
import {
  clearPersistedServerRuntimeState,
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "./serverRuntimeState.ts";
import { orchestrationHttpApiLayer } from "./orchestration-v2/http.ts";
import { projectHttpApiLayer } from "./project/http.ts";
import * as NetService from "@t3tools/shared/Net";
import * as RelayClient from "@t3tools/shared/relayClient";
import { disableTailscaleServe, ensureTailscaleServe } from "@t3tools/tailscale";
import * as ServerActivation from "./serverActivation.ts";

// MCP handoff thread IDs include escaped provenance and can exceed find-my-way's
// 100-character default for one path segment.
const HTTP_ROUTER_CONFIG = {
  maxParamLength: 512,
} as const;

// Effect's default preemptive shutdown waits 20s before finalizing request scopes.
// T3's primary transport is long-lived WebSocket RPC, whose Effect scope finalizer
// already closes the websocket gracefully. Do not add an artificial drain before
// those finalizers get a chance to run.
const HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS = 0;
const ResourceAttributionLayerLive = ResourceAttribution.layer;
const ApplicationObservabilityLive = EventLoopMonitor.layer.pipe(
  Layer.provideMerge(ObservabilityLive),
  Layer.provideMerge(ResourceAttributionLayerLive),
);

const PtyAdapterLive = NodePtyAdapter.layer;

const ServerSettingsLayerLive = ServerSettings.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
  Layer.provideMerge(SqlitePersistence.layerConfig),
);

const NativeTelemetryLayerLive = NativeTelemetryClient.layer.pipe(
  Layer.provide(ResourceMonitorBinary.layer),
);
const DesktopTelemetryReceiverLayerLive = DesktopTelemetryReceiver.layer.pipe(
  Layer.provideMerge(ServerSettingsLayerLive),
);

const ResourceTelemetryLayerLive = ResourceTelemetry.layer.pipe(
  Layer.provideMerge(NativeTelemetryLayerLive),
  Layer.provideMerge(DesktopTelemetryReceiverLayerLive),
);

const HostPowerMonitorLayerLive = HostPowerMonitor.layer.pipe(
  Layer.provide(DesktopTelemetryReceiverLayerLive),
);

// Reuses DesktopTelemetryReceiverLayerLive: a fresh receiver layer here
// would open a second reader on the desktop telemetry fd.
const DesktopAppUpdateLayerLive = DesktopAppUpdate.layer.pipe(
  Layer.provide(DesktopTelemetryReceiverLayerLive),
);

const BackgroundLayerLive = BackgroundPolicy.layer.pipe(
  Layer.provide(HostPowerMonitorLayerLive),
  Layer.provideMerge(ServerSettingsLayerLive),
);

const UsageLayerLive = UsageService.layer.pipe(Layer.provide(ServerSettingsLayerLive));

const ResourceDiagnosticsLayerLive = Layer.mergeAll(
  HostResources.layer,
  ResourceTelemetryLayerLive,
  ProcessDiagnostics.layer.pipe(Layer.provide(ResourceTelemetryLayerLive)),
  ProcessResourceMonitor.layer.pipe(Layer.provide(ResourceTelemetryLayerLive)),
);

const RelayClientLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return RelayClient.layerCloudflared({ baseDir: config.baseDir });
  }),
);

const HttpServerLive = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    return NodeHttpServer.layer(() => guardHttpResponseWriteErrors(NodeHttp.createServer()), {
      host: config.host ?? "127.0.0.1",
      port: config.port,
      gracefulShutdownTimeout: HTTP_PREEMPTIVE_SHUTDOWN_GRACE_MS,
      // Negotiate permessage-deflate with clients that offer it; clients
      // that don't still get uncompressed frames on their connection.
      // Context takeover stays enabled (ws default) so the compression
      // window is shared across frames — that also makes small frames cheap
      // to compress, so no size threshold is set (ws only honors
      // `threshold` when context takeover is disabled).
      websocket: { perMessageDeflate: true },
    });
  }),
);

const PlatformServicesLive = NodeServices.layer;

const PersistenceLayerLive = Layer.empty.pipe(Layer.provideMerge(SqlitePersistence.layerConfig));

const VcsDriverRegistryLayerLive = VcsDriverRegistry.layer.pipe(
  Layer.provide(VcsProjectConfig.layer),
);

const SourceControlProviderRegistryLayerLive = SourceControlProviderRegistry.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      AzureDevOpsCli.layer,
      BitbucketApi.layer,
      GitHubCli.layer,
      GitLabCli.layer,
      ForgejoCli.layer,
    ),
  ),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsDriverRegistryLayerLive),
);

const RepositoryIdentityResolverLayerLive = Layer.effect(
  RepositoryIdentityResolver.RepositoryIdentityResolver,
  Effect.gen(function* () {
    const registry = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
    return yield* RepositoryIdentityResolver.make({
      refine: Effect.fn(function* (identity: RepositoryIdentity) {
        const remote = ForgejoCli.parseForgejoRemote(identity.locator.remoteUrl);
        if (
          !remote ||
          !identity.rootPath ||
          (identity.provider !== undefined &&
            identity.provider !== "unknown" &&
            identity.provider !== "forgejo")
        )
          return identity;
        const handle = yield* registry.resolveHandle({
          cwd: identity.rootPath,
          context: {
            provider: { kind: "unknown", name: "Unknown", baseUrl: "" },
            remoteName: identity.locator.remoteName,
            remoteUrl: identity.locator.remoteUrl,
          },
        });
        if (handle.context?.provider.kind !== "forgejo") return identity;
        const baseUrl = handle.context.provider.baseUrl.replace(/\/+$/, "");
        const basePath = new URL(baseUrl).pathname.replace(/^\/+|\/+$/g, "");
        const path =
          !remote.ssh && basePath && remote.path.startsWith(`${basePath}/`)
            ? remote.path.slice(basePath.length + 1)
            : remote.path;
        return { ...identity, provider: "forgejo", webUrl: `${baseUrl}/${path}` };
      }),
    });
  }),
).pipe(Layer.provide(SourceControlProviderRegistryLayerLive), Layer.provide(ProcessRunner.layer));

const PullRequestServiceLive = PullRequestService.layer.pipe(
  Layer.provide(PullRequestProviderRegistry.layer),
  // Where the viewed-file marks live for a host that keeps none of its own.
  Layer.provide(PullRequestFilesViewed.layer),
  Layer.provide(PullRequestReadCache.layer),
  Layer.provide(SourceControlProviderRegistryLayerLive),
  Layer.provide(SourceControlRateLimit.layer),
);

const GitManagerLayerLive = GitManager.layer.pipe(
  // Per-project git settings resolve the acting thread's project.
  Layer.provide(Layer.merge(ProjectionStoreV2.layer, ProjectStore.layer)),
  Layer.provideMerge(ProjectSetupScriptRunnerLayerLive),
  Layer.provideMerge(WorktreeSetupTracker.layer),
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(SourceControlProviderRegistryLayerLive),
  Layer.provideMerge(
    TextGeneration.layer.pipe(Layer.provide(SourceControlProviderRegistryLayerLive)),
  ),
);

const GitLayerLive = Layer.empty.pipe(
  Layer.provideMerge(GitManagerLayerLive),
  Layer.provideMerge(GitVcsDriver.layer),
);

const GitWorkflowLayerLive = GitWorkflowService.layer.pipe(
  Layer.provideMerge(VcsDriverRegistryLayerLive),
  Layer.provideMerge(GitLayerLive),
);

const SourceControlRepositoryServiceLayerLive = SourceControlRepositoryService.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(SourceControlProviderRegistryLayerLive),
);

const ProjectCloneTrackerLayerLive = ProjectCloneTracker.layer.pipe(
  Layer.provide(SourceControlRepositoryServiceLayerLive),
);

const ReviewLayerLive = ReviewService.layer.pipe(
  Layer.provideMerge(GitVcsDriver.layer),
  Layer.provideMerge(VcsDriverRegistryLayerLive),
);

const VcsLayerLive = Layer.empty.pipe(
  Layer.provideMerge(VcsProjectConfig.layer),
  Layer.provideMerge(VcsDriverRegistryLayerLive),
  Layer.provideMerge(VcsProvisioningService.layer.pipe(Layer.provide(VcsDriverRegistryLayerLive))),
  Layer.provideMerge(GitWorkflowLayerLive),
  Layer.provideMerge(ReviewLayerLive),
  Layer.provideMerge(SourceControlRepositoryServiceLayerLive),
  Layer.provideMerge(ProjectCloneTrackerLayerLive),
  Layer.provideMerge(
    VcsStatusBroadcaster.layer.pipe(
      Layer.provide(GitWorkflowLayerLive),
      // Auto-pull reads the project row. The orchestration runtime also
      // consumes the broadcaster (run finalization), so the policy cannot read
      // the store from the runtime's output.
      Layer.provide(
        VcsStatusBroadcaster.autoPullPolicyLayer.pipe(Layer.provide(ProjectStore.layer)),
      ),
    ),
  ),
);

const CheckpointStoreLayerLive = CheckpointStore.layer.pipe(
  Layer.provide(VcsDriverRegistryLayerLive),
);

const PortScannerLayerLive = PortScanner.layer.pipe(Layer.provide(ProcessRunner.layer));

const TerminalLayerLive = TerminalManager.layer.pipe(
  Layer.provide(PtyAdapterLive),
  Layer.provide(PortScannerLayerLive),
  Layer.provide(NativeTelemetryLayerLive),
);

const PreviewLayerLive = Layer.empty.pipe(
  Layer.provideMerge(PreviewManager.layer),
  Layer.provideMerge(PortScannerLayerLive),
);

const DeviceLayerLive = DeviceService.layer.pipe(
  Layer.provide(ServerSettingsLayerLive),
  Layer.provide(ProcessRunner.layer),
  Layer.provide(NetService.layer),
);

const WorkspaceEntriesLayerLive = WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer));

const WorkspaceFileSystemLayerLive = WorkspaceFileSystem.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(WorkspaceEntriesLayerLive),
);

const MediaServiceLayerLive = MediaService.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(ProcessRunner.layer),
);

const MediaEditLayerLive = MediaEdit.layer.pipe(
  Layer.provide(MediaServiceLayerLive),
  Layer.provide(ProcessRunner.layer),
);

const WorkspaceLayerLive = Layer.mergeAll(
  WorkspacePaths.layer,
  WorkspaceEntriesLayerLive,
  WorkspaceFileSystemLayerLive,
  MediaServiceLayerLive,
  MediaEditLayerLive,
);

// Agent computers follow the owner's `director2.computers` switch, read on every start and sweep.
const ComputerLayerLive = Layer.merge(
  Layer.unwrap(
    Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const sql = yield* SqlClient.SqlClient;
      const isEnabled = settings.getSettings.pipe(
        Effect.map((current) => current.director2.computers),
        Effect.orElseSucceed(() => false),
      );
      const sharedBrowserEnabled = settings.getSettings.pipe(
        Effect.map((current) => current.director2.sharedBrowser),
        Effect.orElseSucceed(() => false),
      );
      return ComputerService.layer({
        isEnabled,
        sharedBrowserEnabled,
        signInHolds: signInHolds(sql, { computers: isEnabled, shared: sharedBrowserEnabled }),
        threadTitle: computerThreadTitle(sql),
      });
    }),
  ).pipe(
    Layer.provide(Podman.layer.pipe(Layer.provide(ProcessRunner.layer))),
    Layer.provide(ServerSettingsLayerLive),
    Layer.provide(PersistenceLayerLive),
  ),
  ComputerActionLog.layer,
);

const ProjectFaviconResolverLayerLive = ProjectFaviconResolver.layer.pipe(
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(T3ProjectFileLoader.layer),
);

const ServerEnvironmentLayerLive = ServerEnvironment.layer.pipe(
  Layer.provide(ServerSecretStore.layer),
);

const AuthLayerLive = EnvironmentAuth.layer.pipe(
  Layer.provideMerge(PersistenceLayerLive),
  Layer.provide(ServerEnvironmentLayerLive),
  Layer.provide(ServerSecretStore.layer),
);

const CloudManagedEndpointRuntimeLive = Layer.mergeAll(
  RelayClientLive,
  CloudManagedEndpointRuntime.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(RelayClientLive),
  ),
);

const OrchestrationV2RuntimeLayerLive = OrchestrationV2ProductionLayerLive.pipe(
  Layer.provide(ProviderEventIngestor.analyticsLive),
  // The cap on runs at once (maxConcurrentRuns). The effect worker holds starts through it.
  // It also writes the reason a held run shows, through the same guarded event writes as a start.
  Layer.provide(
    RunAdmission.layer.pipe(
      Layer.provide(OrchestrationV2EventSinkLayerLive),
      Layer.provide(ProjectionStoreV2.layer),
      Layer.provide(IdAllocatorV2.layer),
    ),
  ),
  Layer.provide(CheckpointStoreLayerLive),
  Layer.provide(GitWorkflowLayerLive),
  Layer.provide(ResourceCleanupService.live),
  Layer.provide(
    RunFinalizationService.observerLive.pipe(
      Layer.provide(ProjectionStoreV2.layer),
      Layer.provide(PullRequestServiceLive),
      Layer.provide(ProjectServiceLayerLive),
    ),
  ),
);

const OrchestrationApplicationLayerLive = CheckpointDiffQuery.layer.pipe(
  Layer.provideMerge(CheckpointStoreLayerLive),
  Layer.provideMerge(OrchestrationV2RuntimeLayerLive),
);

// Automatic thread settlement (#8600): a server-owned sweep evaluates
// inactivity and merged pull requests, then settles through the orchestrator
// so every client sees the same shelf.
const ThreadSettlementWorkerLive = Layer.effectDiscard(
  ThreadSettlementService.make.pipe(
    Effect.flatMap((service) => service.start()),
    Effect.provide(SettlementKnowledgeBase.layer.pipe(Layer.provide(ProcessRunner.layer))),
  ),
).pipe(Layer.provide(PullRequestServiceLive), Layer.provide(ProjectionStoreV2.layer));

const ThreadPullRequestWorkerLive = Layer.effectDiscard(
  ThreadPullRequestService.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provide(PullRequestServiceLive));

// One update runner for the whole server, so the daily auto-update and the Update buttons of
// every client queue behind the same per-installer lock.
const ProviderAutoUpdateLive = Layer.effectDiscard(
  ProviderAutoUpdate.make.pipe(Effect.flatMap((service) => service.start())),
).pipe(Layer.provideMerge(ProviderMaintenanceRunner.layer));

const ProviderInstallationRefreshLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const antigravity = yield* AntigravityInstallation.AntigravityInstallation;
    const codex = yield* CodexInstallation.CodexInstallation;
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    yield* Stream.merge(
      antigravity.changes.pipe(
        Stream.changesWith((a, b) => a.installedVersion === b.installedVersion),
        Stream.drop(1),
      ),
      codex.changes.pipe(
        Stream.changesWith((a, b) => a.installedVersion === b.installedVersion),
        Stream.drop(1),
      ),
    ).pipe(
      Stream.runForEach((state) =>
        instances.listInstances.pipe(
          Effect.flatMap((entries) =>
            Effect.forEach(
              entries.filter((instance) => instance.driverKind === state.driver),
              (instance) => providers.refreshInstance(instance.instanceId),
              { discard: true },
            ),
          ),
        ),
      ),
      Effect.forkScoped,
    );
  }),
);

// One store, notifier and connection for the whole server, so the board, the agents' tools and
// the publisher all see the same state and the same change feed.
const CampaignStoreLayerLive = CampaignStore.layer.pipe(
  Layer.provide(CampaignThreadNotifier.layer),
  Layer.provide(PersistenceLayerLive),
);

// Jobs that make images and video. Started with the publisher below so a restart picks up what was running.
const GenerationStoreLayerLive = GenerationStore.layer.pipe(
  Layer.provide(CampaignStoreLayerLive),
  Layer.provide(PersistenceLayerLive),
);

// One instance: model shares and Auto-Pilot share the credential helper cache.
const ModelSharesLive = ModelShares.layer.pipe(
  Layer.provide(PersistenceLayerLive),
  Layer.provide(ProcessRunner.layer),
  // Speaks to the relay as this linked machine, so it needs the server secret store.
  Layer.provide(ModelShareInviteRelay.layer),
);

// One board for the kernel and the scout: layers are shared by reference, so both get the same
// store and its change feed (a second instance would not wake the kernel).
// It also carries the one model guide: the organisation loader sets it, items and dispatch read it.
const DirectorStoreLive = DirectorStore.layer.pipe(
  Layer.provide(PersistenceLayerLive),
  Layer.provideMerge(ModelGuide.layer),
);

const AgentSecretsLive = AgentSecrets.layer.pipe(Layer.provide(PersistenceLayerLive));

// One instance: its change feed is in memory, and both the approval cards and the Tasks list read it.
const AgentApprovalsLive = AgentApprovals.layer.pipe(
  Layer.provide(PersistenceLayerLive),
  Layer.provide(ServerSettingsLayerLive),
  Layer.provide(AgentSecretsLive),
);

// One instance: the Tasks list and the phone's icon count read the same Needs you, and the Tasks
// list shares the goals' change feed, so it sits on the same goals instance.
const AgentTasksLive = AgentTasks.layer.pipe(
  Layer.provide(PersistenceLayerLive),
  Layer.provide(AgentApprovalsLive),
  // The same model guide instance the organisation loader sets (layers are shared by reference).
  Layer.provideMerge(
    AgentGoals.layer.pipe(Layer.provide(PersistenceLayerLive), Layer.provide(ModelGuide.layer)),
  ),
);

// One instance: the per-thread alerts and the Agents tab's summary alerts share devices and token.
const DevicePushLive = DevicePush.layer.pipe(
  Layer.provide(PersistenceLayerLive),
  Layer.provide(AgentTasksLive),
  Layer.provide(ServerSettingsLayerLive),
);

const RuntimeCoreDependenciesBaseLive = Layer.mergeAll(
  AgentAwarenessRelay.layer,
  KnowledgeBaseService.layer,
  DevicePushLive,
  // Agents tab > Updates: keeps the brief's task in step with its setting and sends the headline
  // and brief alerts. Creates nothing while the brief is off.
  Layer.effectDiscard(AgentBrief.AgentBrief.pipe(Effect.flatMap((brief) => brief.start()))).pipe(
    // Summary alerts go through the relay too; layers are shared by reference, so this is the
    // same publisher as above.
    Layer.provideMerge(
      AgentBrief.layer.pipe(Layer.provide([DevicePushLive, AgentAwarenessRelay.layer])),
    ),
  ),
  // Goals build on the scheduler and the agent store, which sit further down this stack.
  AgentGoalFallback.layer.pipe(Layer.provideMerge(AgentTasksLive)),
  // Director 2.0: the board (initiatives, items, lanes, timeline) and the kernel that schedules it.
  // The kernel does nothing until a `director2` switch is on.
  (() => {
    const DirectorEvidenceLive = Evidence.layer.pipe(
      Layer.provide(ProcessRunner.layer),
      Layer.provide(PullRequestServiceLive),
      // The scout's ledger, for `source_cleared` evidence.
      Layer.provide(PersistenceLayerLive),
    );
    const DirectorDispatchLive = DirectorDispatch.layer.pipe(Layer.provide(PersistenceLayerLive));
    return Layer.mergeAll(
      Layer.effectDiscard(
        DirectorKernel.DirectorKernel.pipe(Effect.flatMap((kernel) => kernel.start)),
      ).pipe(
        Layer.provideMerge(DirectorKernel.layer),
        Layer.provide(EffectOutbox.layer.pipe(Layer.provide(PersistenceLayerLive))),
        Layer.provide(DirectorDispatchLive),
        Layer.provideMerge(DirectorEvidenceLive),
        Layer.provideMerge(DirectorStoreLive),
      ),
      // The Director's scout: on the same heartbeat, turns what each switched-on source finds
      // (stalled work, leads, health problems, goals) into Director items. Off until a
      // `director2.scout*` switch is on, and in its dry run until `scoutDryRun` is turned off.
      Layer.effectDiscard(
        DirectorScout.DirectorScout.pipe(Effect.flatMap((scout) => scout.start)),
      ).pipe(
        Layer.provideMerge(DirectorScout.layer),
        Layer.provideMerge(DirectorSessions.layer),
        Layer.provide(DirectorDispatchLive),
        Layer.provide(DirectorEvidenceLive),
        Layer.provide(AgentTasksLive),
        Layer.provide(ScoutWorld.layer.pipe(Layer.provide(ProcessRunner.layer))),
        Layer.provide(PersistenceLayerLive),
        Layer.provideMerge(DirectorStoreLive),
      ),
    );
  })(),
  // Charges goal wakes and Director planner turns to the board's daily total and the agent's
  // lane share, so the lane budget hold sees them. Records nothing for other runs.
  Layer.effectDiscard(
    DirectorTurnSpend.DirectorTurnSpend.pipe(Effect.flatMap((spend) => spend.start())),
  ).pipe(Layer.provideMerge(DirectorTurnSpend.layer), Layer.provideMerge(DirectorStoreLive)),
  // Applies `<userdata>/org/org.json` (departments, charters, models, organisation goals) on start
  // and when its content changes. Does nothing while the file is absent; never archives an agent.
  Layer.effectDiscard(OrgLoader.OrgLoader.pipe(Effect.flatMap((loader) => loader.start()))).pipe(
    Layer.provideMerge(OrgLoader.layer),
    // The same goals instance as the Tasks list, so its change feed sees the goals it saves.
    Layer.provide(AgentTasksLive),
    Layer.provideMerge(DirectorStoreLive),
  ),
  // Moves department owners off a Claude or ChatGPT account past 80% of its weekly limit, to the
  // same-family account with room, and back once it has room. `director2.accountRebalance`.
  Layer.effectDiscard(
    AccountRebalance.AccountRebalance.pipe(Effect.flatMap((rebalance) => rebalance.start())),
  ).pipe(
    Layer.provideMerge(AccountRebalance.layer),
    Layer.provide(AgentTasksLive),
    Layer.provideMerge(DirectorStoreLive),
  ),
  // Alerts the owner's phone once for each urgent question on the Director's board, and once
  // for each daily digest, which lists the rest.
  Layer.effectDiscard(
    DirectorAskPush.DirectorAskPush.pipe(Effect.flatMap((alerts) => alerts.start)),
  ).pipe(
    Layer.provideMerge(DirectorAskPush.layer),
    Layer.provide(DevicePushLive),
    Layer.provideMerge(DirectorStoreLive),
  ),
  // Alerts the owner's phone once when work asked for on a Director call ends, and keeps the
  // result for the next call. Does nothing until `director2.voiceDirectorReportsBack` is on.
  Layer.effectDiscard(
    VoiceWorkReports.VoiceWorkReports.pipe(Effect.flatMap((reports) => reports.start)),
  ).pipe(
    Layer.provideMerge(VoiceWorkReports.layer),
    Layer.provide(PersistenceLayerLive),
    Layer.provide(DevicePushLive),
    Layer.provideMerge(DirectorStoreLive),
  ),
  // Alerts the owner's phone at the time they asked to be reminded on a Director call.
  Layer.effectDiscard(
    VoiceDirectorReminders.VoiceDirectorReminders.pipe(
      Effect.flatMap((reminders) => reminders.start),
    ),
  ).pipe(
    Layer.provideMerge(VoiceDirectorReminders.layer),
    Layer.provide(PersistenceLayerLive),
    Layer.provide(DevicePushLive),
  ),
  // Alerts the owner's phone once when work stops silently: a goal paused or past its wake,
  // or a model provider signed out or failing.
  Layer.effectDiscard(
    DirectorHealthPush.DirectorHealthPush.pipe(Effect.flatMap((alerts) => alerts.start)),
  ).pipe(
    Layer.provideMerge(DirectorHealthPush.layer),
    Layer.provide(ScoutWorld.layer.pipe(Layer.provide(ProcessRunner.layer))),
    Layer.provide(PersistenceLayerLive),
    Layer.provide(DevicePushLive),
  ),
  // Posts normal-severity Mission Control ops alerts (never phone pushes) when work stays parked
  // for capacity over two hours or an account's sign-in is nearing expiry / unauthenticated, and
  // sends one clear when each condition resolves.
  Layer.effectDiscard(
    DirectorOpsAlert.DirectorOpsAlert.pipe(Effect.flatMap((alerts) => alerts.start)),
  ).pipe(
    Layer.provideMerge(DirectorOpsAlert.layer),
    Layer.provide(OpsAlert.layer.pipe(Layer.provide(ProcessRunner.layer))),
    Layer.provideMerge(DirectorStoreLive),
  ),
  // Carries an agent's final message back to the agent that asked, once the run has settled.
  Layer.effectDiscard(
    AgentReplies.AgentReplies.pipe(Effect.flatMap((replies) => replies.start())),
  ).pipe(Layer.provideMerge(AgentReplies.layer.pipe(Layer.provide(PersistenceLayerLive)))),
  // Sends what a person approved, at its time. Does nothing until the `campaignPublishing`
  // setting is "on", and fails anything a restart interrupted instead of sending it again.
  Layer.effectDiscard(
    CampaignPublisher.CampaignPublisher.pipe(Effect.flatMap((publisher) => publisher.start())),
  ).pipe(
    Layer.provideMerge(CampaignService.layer),
    Layer.provideMerge(
      StudioService.layer.pipe(
        Layer.provide(StudioAssetFiles.layer.pipe(Layer.provide(WorkspacePaths.layer))),
        Layer.provideMerge(
          StudioStore.layer.pipe(
            Layer.provide(CampaignStoreLayerLive),
            Layer.provide(PersistenceLayerLive),
          ),
        ),
        Layer.provide(
          StudioMedia.layer.pipe(
            Layer.provide(MediaServiceLayerLive),
            Layer.provide(ProcessRunner.layer),
            Layer.provide(WorkspacePaths.layer),
          ),
        ),
        Layer.provide(MediaServiceLayerLive),
        Layer.provide(WorkspacePaths.layer),
      ),
    ),
    Layer.provideMerge(
      Layer.effectDiscard(
        GenerationService.GenerationService.pipe(Effect.flatMap((service) => service.begin())),
      ).pipe(Layer.provideMerge(GenerationService.layer.pipe(Layer.provide(ProcessRunner.layer)))),
    ),
    Layer.provideMerge(GenerationStoreLayerLive),
    Layer.provideMerge(CampaignPublisher.layer),
    Layer.provideMerge(CampaignStorage.layer),
    Layer.provideMerge(CampaignMediaLinks.layer),
    Layer.provideMerge(CampaignConnection.layer),
    Layer.provideMerge(CampaignStoreLayerLive),
    Layer.provideMerge(CampaignThreadNotifier.layer),
  ),
  // Secrets need the agent store and the server secret store, both provided further down this stack.
  // The approval cards share the secrets' instance, whose use requests they show.
  // An agent's preview tools use its own computer's browser, which needs the same secrets instance.
  // The sign-in watcher closes cards through both once their browser is past the sign-in page.
  SignInWatcher.layer.pipe(
    Layer.provideMerge(
      Layer.merge(
        AgentApprovalsLive,
        ComputerPreviewHost.layer.pipe(Layer.provide(ServerSettingsLayerLive)),
      ),
    ),
    Layer.provideMerge(AgentSecretsLive),
  ),
  ScheduledTaskRuns.layer.pipe(Layer.provide(PersistenceLayerLive)),
  ModelSharesLive,
  ThreadSettlementWorkerLive,
  Layer.effectDiscard(StorageCleanup.make.pipe(Effect.flatMap((service) => service.start()))).pipe(
    Layer.provide(ProjectionStoreV2.layer),
  ),
  ThreadPullRequestWorkerLive,
  Layer.effectDiscard(
    Effect.gen(function* () {
      const service = yield* PullRequestSyncReactor.PullRequestSyncReactor;
      yield* service.start();
    }),
  ).pipe(
    Layer.provideMerge(PullRequestSyncReactor.live),
    Layer.provide(PullRequestServiceLive),
    Layer.provide(ProjectionStoreV2.layer),
  ),
  // Subscribes to `account.rate-limits.updated` so usage bars track live
  // telemetry instead of waiting for the next status probe.
  ProviderUsageLimitsIngestionLive,
  ProviderInstallationRefreshLive,
  ProviderAutoUpdateLive,
  ReplayMarkers.layer,
  AuthRecordPruning.layer,
  ReplySuggestionService.layer,
  // Writes imported history through the same event sink the orchestrator commits to.
  ThreadTransfer.layer.pipe(Layer.provide(OrchestrationV2EventSinkLayerLive)),
).pipe(
  // Core Services
  Layer.provideMerge(OrchestrationApplicationLayerLive),
  Layer.provideMerge(RunAttemptObservation.observerLive),
  Layer.provideMerge(OrchestrationEventInfrastructureLayerLive),
  Layer.provideMerge(Layer.merge(ProjectStore.layer, ThreadSearch.layer)),
  Layer.provideMerge(ServerSettingsLayerLive),
  // The asset route uses the registry's GitHub credential for private PR media.
  Layer.provideMerge(Layer.mergeAll(SourceControlProviderRegistryLayerLive, GitHubCli.layer)),
  Layer.provideMerge(GitLayerLive),
  Layer.provideMerge(VcsLayerLive),
  Layer.provideMerge(Layer.mergeAll(TerminalLayerLive, PreviewLayerLive, DeviceLayerLive)),
  Layer.provideMerge(PersistenceLayerLive),
  // Both read a user-owned file out of the state directory and stream changes
  // to clients; neither depends on the other.
  Layer.provideMerge(
    Layer.mergeAll(Keybindings.layer, EnvironmentTheme.layer, UsageLimitSources.layer),
  ),
  Layer.provideMerge(
    RoutingService.layer.pipe(
      Layer.provide(
        RouteQualificationService.layer.pipe(Layer.provide(RouteQualificationStore.layer)),
      ),
      Layer.provide(ManagedSkillCatalog.layer),
      Layer.provide(UsageLayerLive),
      Layer.provide(JevAdvisor.layer),
      Layer.provide(SelectionBudgetStore.layer),
      Layer.provide(RoutingDecisionStore.layer),
      // Reads paid accounts' prices and checks their models through the same endpoint and
      // credentials a model share uses.
      Layer.provide(AutoPilotEndpoints.layer.pipe(Layer.provide(ModelSharesLive))),
      Layer.provide(PersistenceLayerLive),
    ),
  ),
  Layer.provideMerge(
    SkillPackInstaller.layer.pipe(
      Layer.provide(SkillPackDownloader.layer),
      Layer.provide(ManagedSkillCatalog.layer),
      Layer.provide(ProcessRunner.layer),
      Layer.provide(PersistenceLayerLive),
    ),
  ),
  Layer.provideMerge(AgentWorkspace.layer.pipe(Layer.provide(PersistenceLayerLive))),
  Layer.provideMerge(ProviderRegistryLive),
  Layer.provideMerge(
    ProviderQuotaStore.live.pipe(
      Layer.provide(PersistenceLayerLive),
      Layer.provide(ServerSettingsLayerLive),
    ),
  ),
  Layer.provideMerge(RoutingDecisionStore.layer.pipe(Layer.provide(PersistenceLayerLive))),
  // The instance registry is the new routing keystone — text generation,
  // adapter lookup, and runtime ingestion all resolve `ProviderInstanceId`
  // through this layer. Built-in drivers come from `BUILT_IN_DRIVERS`;
  // `providerInstances` hydration merges `settings.providers.<kind>`
  // with explicit `providerInstances` entries on boot.
  Layer.provideMerge(ProviderInstanceRegistryHydrationLive),
  Layer.provideMerge(
    Layer.mergeAll(
      AntigravityInstallation.AntigravityInstallation.layer,
      CodexInstallation.CodexInstallation.layer,
    ),
  ),
);

const RuntimeCoreDependenciesLive = RuntimeCoreDependenciesBaseLive.pipe(
  Layer.provideMerge(PtyAdapterLive),
  // Search, prepare, status inspection, and turn launch share one registry
  // cache so every client and provider instance sees the same prepared agents.
  Layer.provideMerge(AcpRegistryCatalogLive),
  // Shared native/canonical NDJSON writers used by both the per-instance
  // V2 drivers and the orchestration runtime. Provide resource attribution so
  // the rewritten telemetry pipeline can account for logical NDJSON writes.
  // Provided once at the runtime level so every consumer sees the same
  // logger instances.
  // `ModelManifest.layer` is the legacy-model classification data, refreshed
  // from the repo's `model-manifest.json` on `main` and applied by the
  // Codex/Claude drivers.
  Layer.provideMerge(
    Layer.mergeAll(ProviderEventLoggers.layer, ModelManifest.layer, ResetCreditCoordinator.layer),
  ),
  // `OpenCodeDriver.create()` yields `OpenCodeRuntime`; previously the old
  // `ProviderRegistryLive` pulled `OpenCodeRuntimeLive` in for itself, but
  // the rewritten registry reads snapshots off the instance registry and
  // no longer transitively provides it. Exposing it at the runtime level
  // keeps a single Live for all opencode consumers.
  Layer.provideMerge(
    OpenCodeRuntime.OpenCodeRuntimeLive.pipe(Layer.provide(OpenCodeServerLedger.layer)),
  ),
  Layer.provideMerge(WorkspaceLayerLive),
  Layer.provideMerge(ComputerLayerLive),
  Layer.provideMerge(ProjectEnrichmentService.layer),
  Layer.provideMerge(Layer.mergeAll(NativeAppIconResolver.layer, ProjectFaviconResolverLayerLive)),
  Layer.provideMerge(RepositoryIdentityResolverLayerLive),
  Layer.provideMerge(ServerEnvironmentLayerLive),
  Layer.provideMerge(AccountSignIn.layer),
  Layer.provideMerge(AuthLayerLive),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      CloudCliTokenManager.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ExternalLauncher.layer),
      ),
      CloudManagedEndpointRuntimeLive,
    ),
  ),
);

const RuntimeDependenciesLive = RuntimeCoreDependenciesLive.pipe(
  // Misc.
  Layer.provideMerge(BackgroundLayerLive),
  Layer.provideMerge(ResourceDiagnosticsLayerLive),
  // The Usage page's summary with each thread's estimated cost, on the same usage instance.
  Layer.provideMerge(ThreadCosts.layer.pipe(Layer.provide(PersistenceLayerLive))),
  Layer.provideMerge(UsageLayerLive),
  Layer.provideMerge(TraceDiagnostics.layer),
  Layer.provideMerge(AnalyticsService.layer),
  Layer.provideMerge(ExternalLauncher.layer),
  Layer.provideMerge(ProcessRunner.layer),
  Layer.provideMerge(RemoteOpenTargets.layer),
  Layer.provideMerge(ServerLifecycleEvents.layer),
  Layer.provide(NetService.layer),
);

const commandReadinessLayer = HttpRouter.middleware(
  (httpEffect) =>
    Effect.flatMap(ServerRuntimeStartup.ServerRuntimeStartup, (startup) =>
      startup.awaitCommandReady.pipe(Effect.orDie, Effect.andThen(httpEffect)),
    ),
  { global: true },
);

/** One list of the owner's names for both halves of a call. */
const voiceOwnNamesLayer = VoiceOwnNames.layer.pipe(Layer.provide(VoiceBusinessFacts.layer));

const makeRoutesLayer = Layer.mergeAll(
  Layer.mergeAll(
    HttpApiBuilder.layer(EnvironmentHttpApi).pipe(
      Layer.provide(authHttpApiLayer),
      Layer.provide(
        connectHttpApiLayer.pipe(
          Layer.provide(AccountSync.layer.pipe(Layer.provide(ManagedSkillCatalog.layer))),
        ),
      ),
      Layer.provide(orchestrationHttpApiLayer),
      Layer.provide(pullRequestHttpApiLayer),
      Layer.provide(reviewHttpApiLayer.pipe(Layer.provide(ThreadChanges.layer))),
      Layer.provide(directorHttpApiLayer),
      Layer.provide(projectHttpApiLayer),
      Layer.provide(serverEnvironmentHttpApiLayer),
      Layer.provide(modelSharesHttpApiLayer),
      Layer.provide(
        Layer.merge(voiceHttpApiLayer, Layer.effectDiscard(VoiceSelfCheck.start)).pipe(
          Layer.provide(VoiceTurnEnd.layer),
          Layer.provide(DirectorRing.layer),
          Layer.provide(VoiceDirectorStream.layer),
          Layer.provide(VoiceComputer.layer.pipe(Layer.provide(ComputerPlannerSend.layer))),
          Layer.provide(VoiceConversation.layer.pipe(Layer.provide(voiceOwnNamesLayer))),
          Layer.provide(VoiceCallQuality.layer),
          Layer.provide(VoiceLock.layer),
          Layer.provide(
            VoiceDirectorTools.layer.pipe(
              Layer.provide(VoiceBusinessFacts.layer),
              Layer.provide(voiceOwnNamesLayer),
              Layer.provide(VoiceDirectorApps.layer),
              Layer.provide(VoiceCallQuality.layer),
              Layer.provide(VoiceLock.layer),
            ),
          ),
          Layer.provide(
            VoiceDirectorLlm.VoiceDirectorLlm.layer.pipe(
              Layer.provide(DictationPolishCredentials.layer),
              Layer.provide(ModelSharesLive),
            ),
          ),
          Layer.provide(
            DictationPolish.layer.pipe(
              Layer.provide(DictationPolishContext.layer),
              Layer.provide(DictationPolishCredentials.layer),
            ),
          ),
        ),
      ),
      Layer.provide(environmentAuthenticatedAuthLayer),
    ),
    otlpTracesProxyRouteLayer,
    assetRouteLayer,
    campaignMediaRouteLayer,
    attachmentUploadRouteLayer,
    deviceHubProxyRouteLayer,
    computerClipboardRouteLayer,
    computerLiveViewRouteLayer,
    modelShareProxyRouteLayer,
    openCallsRouteLayer.pipe(Layer.provide(VoiceCallQuality.layer)),
    staticAndDevRouteLayer,
    websocketRpcRouteLayer,
  ),
  // The MCP session registry is provided globally (shared with V2 provider
  // sessions) rather than inline here. The orchestrator toolkit resolves
  // delegation targets through the same live adapter facade the V2
  // orchestrator uses, so MCP capability reporting can never drift from
  // what dispatch can actually serve.
  McpHttpServer.layer.pipe(
    Layer.provide(ProviderAdapterRegistry.layerFromProviderInstanceRegistry),
  ),
  // Last, so no route layer can replace the server's one TracerDisabledWhen.
  untracedRequestsLayer,
).pipe(
  // Both transports consume the same service instance, so caches single-flight across clients
  // and mutations observed on WebSocket invalidate patches subsequently read over HTTP.
  Layer.provide(PullRequestServiceLive),
  Layer.provide(PreviewAutomationBroker.layer),
  Layer.provide(HostComputerBroker.layer),
  Layer.provide(ServerSelfUpdate.layer.pipe(Layer.provide(DesktopAppUpdateLayerLive))),
  Layer.provide(commandReadinessLayer),
  Layer.provide(browserApiCorsLayer),
  Layer.provide(httpCompressionLayer),
);

const makeServerLayer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const activation = yield* Deferred.make<void>();
    const awaitActivation = Deferred.await(activation);
    const activationLayer = Layer.succeed(ServerActivation.ServerActivation, awaitActivation);
    const runtimeStateParked = yield* Deferred.make<void>();
    const tailscaleParked = yield* Deferred.make<void>();
    const cloudLinkParked = yield* Deferred.make<void>();
    const routesReady = yield* Deferred.make<void>();
    const launcherLayer = ServiceLauncherClient.layer;

    yield* fixPath();

    const httpListeningLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        yield* HttpServer.HttpServer;
        const startup = yield* ServerRuntimeStartup.ServerRuntimeStartup;
        yield* startup.markHttpListening;
      }),
    );
    const runtimeStateLayer = Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.gen(function* () {
          yield* Deferred.succeed(runtimeStateParked, undefined).pipe(Effect.orDie);
          yield* awaitActivation;
          const server = yield* HttpServer.HttpServer;
          const address = server.address;
          if (typeof address === "string" || !("port" in address)) {
            return;
          }

          const launcher = yield* ServiceLauncherClient.ServiceLauncherClient;
          const state = yield* makePersistedServerRuntimeState({
            config,
            port: address.port,
            serviceManaged: launcher.managed,
          });
          yield* persistServerRuntimeState({
            path: config.serverRuntimeStatePath,
            state,
          }).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to persist server runtime state", { cause }),
            ),
          );
        }),
        () =>
          clearPersistedServerRuntimeState(config.serverRuntimeStatePath).pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Failed to clear server runtime state", { cause }),
            ),
          ),
      ),
    );
    const tailscaleServeLayer = config.tailscaleServeEnabled
      ? Layer.effectDiscard(
          Effect.acquireRelease(
            Effect.gen(function* () {
              yield* Deferred.succeed(tailscaleParked, undefined).pipe(Effect.orDie);
              yield* awaitActivation;
              const server = yield* HttpServer.HttpServer;
              const address = server.address;
              if (typeof address === "string" || !("port" in address)) {
                return null;
              }

              const localPort = address.port;
              return yield* ensureTailscaleServe({
                localPort,
                servePort: config.tailscaleServePort,
                localHost: "127.0.0.1",
              }).pipe(
                Effect.as({ localPort, servePort: config.tailscaleServePort }),
                Effect.tap(() =>
                  Effect.logInfo("Tailscale Serve configured", {
                    localPort,
                    servePort: config.tailscaleServePort,
                  }),
                ),
                Effect.catch((cause) =>
                  Effect.logWarning("Failed to configure Tailscale Serve", {
                    cause,
                    localPort,
                    servePort: config.tailscaleServePort,
                  }).pipe(Effect.as(null)),
                ),
              );
            }),
            (configured) =>
              configured
                ? disableTailscaleServe({ servePort: configured.servePort }).pipe(
                    Effect.tap(() =>
                      Effect.logInfo("Tailscale Serve disabled", {
                        servePort: configured.servePort,
                      }),
                    ),
                    Effect.catch((cause) =>
                      Effect.logWarning("Failed to disable Tailscale Serve", {
                        cause,
                        servePort: configured.servePort,
                      }),
                    ),
                  )
                : Effect.void,
          ),
        )
      : Layer.empty;
    const cloudDesiredLinkReconcileLayer = Layer.effectDiscard(
      Effect.gen(function* () {
        const releaseManagedTunnel = releaseManagedTunnelOnShutdown().pipe(
          Effect.timeout("10 seconds"),
          Effect.tap((released) =>
            released ? Effect.logInfo("Released the managed tunnel on shutdown") : Effect.void,
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning(
              "Failed to release the managed tunnel on shutdown; the next link reuses it",
              { errors: Cause.prettyErrors(cause).map((error) => error.message) },
            ),
          ),
          Effect.asVoid,
        );
        // A launcher trial can be stopped before activation. The previous
        // server is already gone, so the trial owns cleanup immediately; the
        // pending-state check keeps the tunnel for normal commit or rollback,
        // while the launcher's explicit-stop marker allows it to be released.
        // Other runtimes wait for activation so a failed standby cannot tear
        // down the active runtime's tunnel.
        const cleanupBeforeActivation = yield* pendingServiceUpdateExists;
        if (cleanupBeforeActivation) {
          yield* Effect.addFinalizer(() => releaseManagedTunnel);
        }
        yield* ServerActivation.forkParked(
          Effect.gen(function* () {
            if (!cleanupBeforeActivation) {
              yield* Effect.addFinalizer(() => releaseManagedTunnel);
            }
            const server = yield* HttpServer.HttpServer;
            const address = server.address;
            if (typeof address === "string" || !("port" in address)) return;
            const localOrigin = `http://127.0.0.1:${address.port}`;
            const endpointRuntime = yield* CloudManagedEndpointRuntime.CloudManagedEndpointRuntime;
            const recoveryLock = yield* Semaphore.make(1);
            let lastRecoveryAtMillis = 0;
            const recoverManagedTunnel = (config: RelayManagedEndpointRuntimeConfig) =>
              recoveryLock.withPermits(1)(
                Effect.gen(function* () {
                  const elapsed = (yield* Clock.currentTimeMillis) - lastRecoveryAtMillis;
                  const wait = Duration.toMillis(MANAGED_TUNNEL_RECOVERY_COOLDOWN) - elapsed;
                  if (wait > 0) yield* Effect.sleep(Duration.millis(wait));
                  lastRecoveryAtMillis = yield* Clock.currentTimeMillis;
                }).pipe(
                  Effect.andThen(
                    recoverManagedCloudTunnel(localOrigin, config, {
                      retryRuntimeFailures: true,
                    }),
                  ),
                  Effect.retry({
                    while: (error) =>
                      shouldRetryCloudLink(error) &&
                      error._tag !== "EnvironmentCloudEndpointUnavailableError",
                    schedule: Schedule.exponential("1 second").pipe(
                      Schedule.modifyDelay(({ duration }) =>
                        Effect.succeed(Duration.min(duration, Duration.seconds(30))),
                      ),
                      Schedule.jittered,
                    ),
                  }),
                  Effect.tap((recovered) =>
                    recovered
                      ? Effect.logInfo("CodeWrench Connect managed tunnel recovered")
                      : Effect.void,
                  ),
                  Effect.catchCause((cause) =>
                    Cause.hasInterrupts(cause)
                      ? Effect.interrupt
                      : Effect.logWarning(
                          "Failed to recover the CodeWrench Connect managed tunnel",
                          {
                            cause,
                          },
                        ),
                  ),
                ),
              );
            yield* endpointRuntime.recoveryRequests.pipe(
              Stream.runForEach(recoverManagedTunnel),
              Effect.forkScoped,
            );
            // No settling delay before the first attempt: routes are already
            // serving by the time activation opens this gate (the startup
            // sequence awaits routesReady), and the retry schedule below
            // covers anything this sleep used to hedge against. Every
            // millisecond here is dead time on the path to remote
            // reachability after a restart.
            const wantsCliLink = hasCloudPublicConfig
              ? yield* CloudCliState.readCliDesiredCloudLink.pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("Failed to read the desired CodeWrench Connect link", {
                      cause,
                    }).pipe(Effect.as(false)),
                  ),
                )
              : false;
            // A failed read must not end this fiber before it registers
            // recovery and starts consuming recovery requests. "managed" is
            // what a missing value means, so it is the safe fallback.
            const desiredCliLinkMode = wantsCliLink
              ? yield* CloudCliState.readCliDesiredLinkMode.pipe(
                  Effect.catch((cause) =>
                    Effect.logWarning("Failed to read the desired CodeWrench Connect link mode", {
                      cause,
                    }).pipe(Effect.as("managed" as const)),
                  ),
                )
              : null;
            // A publish-only link must not expose the host, even if a managed
            // config from an earlier link is still stored.
            const startedConfirmed =
              desiredCliLinkMode === "publish_only"
                ? false
                : yield* startManagedCloudTunnelIfOriginConfirmed(localOrigin).pipe(
                    Effect.catch((cause) =>
                      Effect.logWarning("Failed to start the confirmed CodeWrench Connect tunnel", {
                        cause,
                      }).pipe(Effect.as(false)),
                    ),
                  );
            const startStoredManagedTunnel = startManagedCloudTunnelIfOriginConfirmed(localOrigin, {
              requireConfirmedOrigin: false,
            }).pipe(
              Effect.tap((started) =>
                started
                  ? Effect.logWarning(
                      "CodeWrench Connect started the stored tunnel without relay confirmation",
                    )
                  : Effect.void,
              ),
              Effect.catch((cause) =>
                Effect.logWarning("Failed to start the stored CodeWrench Connect tunnel", {
                  cause,
                }),
              ),
              Effect.asVoid,
            );
            const registerManagedTunnel = retryManagedTunnelRegistration(
              registerManagedCloudTunnelRecovery(localOrigin, {
                retryRuntimeFailures: true,
              }),
              (error) =>
                shouldRetryCloudLink(error) &&
                error._tag !== "EnvironmentCloudEndpointUnavailableError",
              startedConfirmed ? Effect.void : startStoredManagedTunnel,
            ).pipe(
              Effect.tap((result) =>
                result.status === "ready"
                  ? Effect.logInfo("CodeWrench Connect managed tunnel recovery registered")
                  : Effect.void,
              ),
              Effect.catchCause((cause) =>
                Cause.hasInterrupts(cause)
                  ? Effect.interrupt
                  : Effect.logWarning(
                      "Failed to register CodeWrench Connect managed tunnel recovery",
                      {
                        cause,
                      },
                    ).pipe(Effect.as({ status: "unavailable" as const })),
              ),
            );
            // A host without a confirmed marker is on its first boot after the
            // upgrade. Spread those registrations so an auto-update wave does
            // not hit the relay all at once.
            if (!startedConfirmed && desiredCliLinkMode !== "publish_only") {
              const jitter = yield* Random.nextIntBetween(
                0,
                Duration.toMillis(MANAGED_TUNNEL_FIRST_REGISTRATION_JITTER),
              );
              yield* Effect.sleep(Duration.millis(jitter));
            }
            const registration =
              desiredCliLinkMode === "publish_only"
                ? { status: "not_linked" as const }
                : yield* registerManagedTunnel;
            // A terminal registration failure also allows the stored config
            // to start. Transient outages use the fallback above and keep
            // registration retrying in this scoped startup fiber.
            if (registration.status === "unavailable" && !startedConfirmed) {
              yield* startStoredManagedTunnel;
            }
            const startupAction = managedTunnelStartupAction({ wantsCliLink, registration });
            if (startupAction.action === "request_recovery") {
              yield* endpointRuntime.requestRecovery(startupAction.config);
            }
            if (startupAction.action === "reconcile_link") {
              const reconciledMode = yield* reconcileDesiredCloudLinkIfStillDesired(
                localOrigin,
              ).pipe(
                Effect.retry({
                  while: shouldRetryCloudLink,
                  schedule: Schedule.exponential("1 second").pipe(
                    Schedule.modifyDelay(({ duration }) =>
                      Effect.succeed(Duration.min(duration, Duration.seconds(30))),
                    ),
                    Schedule.upTo({ duration: "10 minutes" }),
                  ),
                }),
                Effect.tap((mode) =>
                  mode === null
                    ? Effect.void
                    : Effect.logInfo("CodeWrench Connect desired link reconciled on startup"),
                ),
                Effect.catch((cause) =>
                  Effect.logWarning(
                    "Failed to reconcile CodeWrench Connect desired link on startup",
                    {
                      cause,
                    },
                  ).pipe(Effect.as(null)),
                ),
              );
              if (reconciledMode === "managed") {
                const afterReconcile = yield* registerManagedTunnel;
                if (afterReconcile.status === "recovery_required") {
                  yield* endpointRuntime.requestRecovery(afterReconcile.config);
                }
              }
            }
          }),
        );
        yield* Deferred.succeed(cloudLinkParked, undefined).pipe(Effect.orDie);
      }),
    );

    const runtimeServicesLive = ServerRuntimeStartup.layerWithOptions({
      activate: Deferred.succeed(activation, undefined).pipe(Effect.asVoid),
      abort: (error) => Deferred.die(activation, error).pipe(Effect.asVoid),
      awaitAuxiliaryParked: Effect.all(
        [
          Deferred.await(runtimeStateParked),
          Deferred.await(cloudLinkParked),
          Deferred.await(routesReady),
          ...(config.tailscaleServeEnabled ? [Deferred.await(tailscaleParked)] : []),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.asVoid),
    }).pipe(Layer.provideMerge(RuntimeDependenciesLive), Layer.provide(launcherLayer));

    const routesLayer = HttpRouter.serve(makeRoutesLayer.pipe(Layer.provide(launcherLayer)), {
      disableLogger: !config.logWebSocketEvents,
      routerConfig: HTTP_ROUTER_CONFIG,
    }).pipe(Layer.tap(() => Deferred.succeed(routesReady, undefined).pipe(Effect.orDie)));
    const serverApplicationLayer = Layer.mergeAll(
      routesLayer,
      httpListeningLayer,
      runtimeStateLayer.pipe(Layer.provide(launcherLayer)),
      tailscaleServeLayer,
      cloudDesiredLinkReconcileLayer,
      HeapSnapshot.layer,
    );

    return serverApplicationLayer.pipe(
      Layer.provideMerge(runtimeServicesLive),
      Layer.provideMerge(
        McpSessionRegistry.layer.pipe(
          Layer.provide(ServerEnvironment.layer.pipe(Layer.provide(ServerSecretStore.layer))),
        ),
      ),
      Layer.provide(activationLayer),
      Layer.provideMerge(serverRelayBrokerTracingLayer),
      Layer.provideMerge(HttpServerLive),
      Layer.provide(ApplicationObservabilityLive),
      Layer.provideMerge(FetchHttpClient.layer),
      // PR reads, Git operations, and WebSocket discovery share one process limiter.
      Layer.provide(VcsProcess.layer),
      Layer.provideMerge(PlatformServicesLive),
    );
  }),
);

// The CLI supplies configuration.
export const runServer = Layer.launch(makeServerLayer);
