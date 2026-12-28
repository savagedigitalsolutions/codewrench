import { type ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { memo, useState, type ReactNode } from "react";
import { InfoIcon, XIcon } from "lucide-react";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button, InlineButton } from "../ui/button";
import { formatProviderDriverKindLabel } from "../../providerModels";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

/** Unsupported and broken versions fail mid-turn, so they warn even when ready. */
function getIncompatibleVersion(status: ServerProvider) {
  const compatibility = status.compatibilityAdvisory;
  if (status.status === "error" && status.auth.status === "unauthenticated") return null;
  return compatibility?.status === "broken" ||
    (status.status === "ready" && compatibility?.status === "unsupported")
    ? compatibility
    : null;
}

export function getProviderStatusBannerKey(status: ServerProvider | null): string | null {
  if (!status || status.status === "disabled") return null;
  const incompatible = getIncompatibleVersion(status);
  if (incompatible) {
    return [
      status.instanceId,
      incompatible.status,
      status.version ?? "",
      incompatible.message ?? "",
    ].join("\u0000");
  }
  if (status.status === "ready") return null;
  // Antigravity checks saved credentials when a session starts. Its local
  // health check leaves auth unknown after a restart, which is not a failure.
  if (
    status.driver === "antigravity" &&
    status.installed &&
    status.status === "warning" &&
    status.auth.status === "unknown"
  ) {
    return null;
  }
  return [status.instanceId, status.status, status.auth.status, status.message ?? ""].join(
    "\u0000",
  );
}

export function shouldShowProviderStatusBanner(
  status: ServerProvider | null,
  dismissedBannerKey: string | null,
): boolean {
  const bannerKey = getProviderStatusBannerKey(status);
  return bannerKey !== null && bannerKey !== dismissedBannerKey;
}

export function hasProviderSetup(status: ServerProvider): boolean {
  return (
    status.driver === "antigravity" ||
    status.setup?.canAuthenticate === true ||
    status.setup?.canInstall === true
  );
}

/** Broken-version guidance takes precedence over startup failures it can cause. */
export function getProviderStatusMessage(status: ServerProvider): string {
  if (
    status.auth.status !== "unauthenticated" &&
    status.compatibilityAdvisory?.status === "broken" &&
    status.compatibilityAdvisory.message
  ) {
    return status.compatibilityAdvisory.message;
  }
  if (status.message) return status.message;
  const providerName = status.displayName?.trim() || formatProviderDriverKindLabel(status.driver);
  if (!status.installed && hasProviderSetup(status)) {
    return `Open provider setup to install ${formatProviderDriverKindLabel(status.driver)} on this environment.`;
  }
  if (status.auth.status === "unauthenticated") {
    if (hasProviderSetup(status)) {
      return status.driver === "antigravity"
        ? "Open provider setup to sign in with Google."
        : "Open provider setup to sign in.";
    }
    return "Signed out. Sign it in again on this machine to keep working.";
  }
  return status.status === "ready"
    ? "No models are available for this provider."
    : status.status === "error"
      ? `${providerName} provider is unavailable.`
      : `${providerName} provider has limited availability.`;
}

/** Signed out or stopped by a limit: states that may be stale once the owner fixes the account. */
export function canCheckProviderAgain(status: ServerProvider): boolean {
  return (
    status.enabled &&
    status.installed &&
    (status.auth.status === "unauthenticated" || status.status === "error")
  );
}

export const ProviderStatusBanner = memo(function ProviderStatusBanner({
  onDismiss,
  onOpenProviderSetup,
  onCheckAgain,
  renderSignIn,
  status,
}: {
  onDismiss: () => void;
  onOpenProviderSetup?: (instanceId: ProviderInstanceId) => void;
  /** Drops a stale sign-in mark or limit block and probes the account again. */
  onCheckAgain?: (instanceId: ProviderInstanceId) => Promise<void>;
  /** The sign-in steps for this account, shown in place instead of a trip to Settings. */
  renderSignIn?: (status: ServerProvider) => ReactNode;
  status: ServerProvider | null;
}) {
  const [checking, setChecking] = useState(false);
  if (!status || getProviderStatusBannerKey(status) === null) {
    return null;
  }

  const providerName = status.displayName?.trim() || formatProviderDriverKindLabel(status.driver);
  const isUnauthenticated = status.status === "error" && status.auth.status === "unauthenticated";
  const incompatible = getIncompatibleVersion(status);
  const isWarning =
    incompatible?.status !== "broken" && (status.status === "warning" || incompatible !== null);
  const title = isUnauthenticated
    ? `${providerName} is unauthenticated`
    : incompatible
      ? `${providerName} ${status.version ?? ""} is ${incompatible.status === "broken" ? "known to be broken" : "unsupported"}`
      : isWarning
        ? `${providerName} provider status`
        : `${providerName} is unavailable`;
  const message = incompatible?.message ?? getProviderStatusMessage(status);

  return (
    <div className="mx-auto w-full max-w-3xl px-3 pt-3 pb-2 sm:px-4">
      <Alert
        variant={isWarning ? "warning" : "error"}
        role={incompatible && incompatible.status !== "broken" ? "status" : "alert"}
        controlAlignment="first-line"
      >
        <InfoIcon />
        <AlertTitle>{title}</AlertTitle>
        <AlertDescription>
          <Tooltip>
            <TooltipTrigger render={<div className="line-clamp-2 text-foreground/80" />}>
              {message}
            </TooltipTrigger>
            <TooltipPopup side="top" className="whitespace-pre-wrap">
              {message}
            </TooltipPopup>
          </Tooltip>
          {isUnauthenticated && status.setup?.canAuthenticate === true && renderSignIn ? (
            <Popover>
              <PopoverTrigger render={<InlineButton />}>Sign in</PopoverTrigger>
              <PopoverPopup side="bottom" align="start" className="w-[min(28rem,90vw)]">
                {renderSignIn(status)}
              </PopoverPopup>
            </Popover>
          ) : onOpenProviderSetup && (hasProviderSetup(status) || isUnauthenticated) ? (
            <InlineButton onClick={() => onOpenProviderSetup(status.instanceId)}>
              {isUnauthenticated && hasProviderSetup(status)
                ? "Sign in"
                : isUnauthenticated
                  ? "Provider settings"
                  : "Open provider setup"}
            </InlineButton>
          ) : null}
          {onCheckAgain && canCheckProviderAgain(status) ? (
            <InlineButton
              disabled={checking}
              onClick={() => {
                setChecking(true);
                void onCheckAgain(status.instanceId).finally(() => setChecking(false));
              }}
            >
              {checking ? "Checking…" : "Check again"}
            </InlineButton>
          ) : null}
        </AlertDescription>
        <AlertAction>
          <Button
            aria-label={`Dismiss ${providerName} provider ${status.status}`}
            onClick={onDismiss}
            size="icon-xs"
            variant="ghost-muted"
          >
            <XIcon />
          </Button>
        </AlertAction>
      </Alert>
    </div>
  );
});
