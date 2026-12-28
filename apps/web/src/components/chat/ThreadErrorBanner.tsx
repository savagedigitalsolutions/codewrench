import type { OrchestrationV2ProviderFailureClass } from "@t3tools/contracts";
import { memo } from "react";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { CircleAlertIcon, XIcon } from "lucide-react";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { OpenAI } from "../Icons";
import { ChatGptUsageButton } from "../settings/ChatGptUsageButton";
import {
  threadFailureReason,
  WORKTREE_NOT_CREATED_TITLE,
} from "@t3tools/shared/orchestrationV2ThreadError";

export function getThreadErrorBannerKey(threadKey: string, error: string | null): string | null {
  return error === null ? null : `${threadKey}\u0000${error}`;
}

export function shouldShowThreadErrorBanner(
  threadKey: string,
  error: string | null,
  isDismissed: boolean,
): boolean {
  return getThreadErrorBannerKey(threadKey, error) !== null && !isDismissed;
}

// Session-scoped (module-level so it survives ChatView remounts, e.g. route
// changes between threads). Mirrors the branch-mismatch banner: a dismissal
// is remembered per thread key plus message, so navigating away to a thread
// with no error cannot resurrect the banner, while a different error message
// on the same thread still appears.
const sessionDismissedThreadErrorBannerKeys = new Set<string>();

export function dismissThreadErrorBannerForSession(bannerKey: string | null): void {
  if (bannerKey !== null) {
    sessionDismissedThreadErrorBannerKeys.add(bannerKey);
  }
}

export function isThreadErrorBannerDismissedForSession(bannerKey: string | null): boolean {
  return bannerKey !== null && sessionDismissedThreadErrorBannerKeys.has(bannerKey);
}

export const ThreadErrorBanner = memo(function ThreadErrorBanner({
  error,
  onDismiss,
  onContinue,
  onRetryWorktree,
  onSignIn,
  signInLabel = "Sign in",
  errorClass,
  chatGptUsageLimit = false,
}: {
  error: string | null;
  errorClass?: OrchestrationV2ProviderFailureClass | null;
  onDismiss?: () => void;
  /** Picks the failed run back up; omitted when there is nothing to continue. */
  onContinue?: () => void;
  /** Set when the thread's own worktree was never created; opens the message in a new thread. */
  onRetryWorktree?: () => void;
  /** Opens the provider's sign-in, offered when the error says it is signed out. */
  onSignIn?: () => void;
  /** "Sign in" where the app can sign the provider in; otherwise it opens its settings. */
  signInLabel?: string;
  chatGptUsageLimit?: boolean;
}) {
  if (!error) return null;
  const variant = errorClass === "usage_limit" ? "warning" : "error";
  const reason = onRetryWorktree
    ? { title: WORKTREE_NOT_CREATED_TITLE, signIn: false }
    : threadFailureReason(errorClass, error);
  const signIn = reason.signIn && onSignIn !== undefined;
  return (
    <div className="mx-auto w-full max-w-3xl px-3 pt-3 pb-2 sm:px-4">
      <Alert variant={variant} controlAlignment="first-line" data-variant={variant}>
        {chatGptUsageLimit ? (
          <OpenAI className="size-4 text-foreground!" aria-hidden="true" />
        ) : (
          <CircleAlertIcon />
        )}
        <AlertDescription>
          {chatGptUsageLimit ? (
            <div className="space-y-1">
              <p className="font-medium">ChatGPT usage limit reached</p>
              <p>Review your usage settings in ChatGPT to continue.</p>
            </div>
          ) : (
            <div className="space-y-1">
              <p className="font-medium">{reason.title}</p>
              <Tooltip>
                <TooltipTrigger render={<div className="line-clamp-2 text-foreground/80" />}>
                  {error}
                </TooltipTrigger>
                <TooltipPopup side="top" className="whitespace-pre-wrap">
                  {error}
                </TooltipPopup>
              </Tooltip>
            </div>
          )}
        </AlertDescription>
        {(chatGptUsageLimit || onDismiss || onContinue || onRetryWorktree || signIn) && (
          <AlertAction>
            {chatGptUsageLimit ? <ChatGptUsageButton variant="default" size="sm" /> : null}
            {signIn ? (
              <Button variant="default" size="xs" onClick={onSignIn}>
                {signInLabel}
              </Button>
            ) : null}
            {onContinue ? (
              <Button variant={signIn ? "outline" : "default"} size="xs" onClick={onContinue}>
                Continue
              </Button>
            ) : null}
            {onRetryWorktree ? (
              <Button variant="default" size="xs" onClick={onRetryWorktree}>
                Try Again
              </Button>
            ) : null}
            {onDismiss ? (
              <Button variant="ghost" size="icon-xs" aria-label="Dismiss error" onClick={onDismiss}>
                <XIcon />
              </Button>
            ) : null}
          </AlertAction>
        )}
      </Alert>
    </div>
  );
});
