import type { DesktopAppBranding } from "@t3tools/contracts";
import { formatAppDisplayName } from "./branding.logic";

function readInjectedDesktopAppBranding(): DesktopAppBranding | null {
  if (typeof window === "undefined") {
    return null;
  }

  return window.desktopBridge?.getAppBranding?.() ?? null;
}

const injectedDesktopAppBranding = readInjectedDesktopAppBranding();
const hostedAppChannel = import.meta.env.VITE_HOSTED_APP_CHANNEL?.trim().toLowerCase();

export const HOSTED_APP_CHANNEL =
  hostedAppChannel === "latest" || hostedAppChannel === "nightly" ? hostedAppChannel : null;
export const HOSTED_APP_CHANNEL_LABEL =
  HOSTED_APP_CHANNEL === "nightly" ? "Nightly" : HOSTED_APP_CHANNEL === "latest" ? "Latest" : null;
export const APP_BASE_NAME = injectedDesktopAppBranding?.baseName ?? "CodeWrench";
export const APP_STAGE_LABEL =
  injectedDesktopAppBranding?.stageLabel ??
  HOSTED_APP_CHANNEL_LABEL ??
  (import.meta.env.DEV ? "Dev" : "");
export const APP_DISPLAY_NAME =
  injectedDesktopAppBranding?.displayName ??
  formatAppDisplayName({ baseName: APP_BASE_NAME, stageLabel: APP_STAGE_LABEL });
export const APP_VERSION = import.meta.env.APP_VERSION || "0.0.0";
/**
 * The commit these screens were built from, or null for a build made without git. The Mac and
 * Windows apps ship them, so this is how far behind the server such an app can be.
 */
export const APP_BUILD: { readonly commit: string; readonly committedAt: string } | null =
  import.meta.env.APP_BUILD_COMMIT && import.meta.env.APP_BUILD_COMMITTED_AT
    ? {
        commit: import.meta.env.APP_BUILD_COMMIT,
        committedAt: import.meta.env.APP_BUILD_COMMITTED_AT,
      }
    : null;

/** Where a person without the app gets it: the page with the Mac and Windows installers. */
export const APP_DOWNLOAD_URL = "https://savagesolutions.io/codewrench/download";

/** How to give a server its own model, listening and speaking for Director calls. */
export const DIRECTOR_SPEECH_GUIDE_URL =
  "https://github.com/savagedigitalsolutions/codewrench/blob/HEAD/docs/user/director-speech-linux.md";
