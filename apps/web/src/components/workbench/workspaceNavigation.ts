import { getClientSettings } from "../../hooks/useSettings";
import { useWorkbenchStore } from "./workbenchStore";

/**
 * Brings a page the user just asked for to the front. The workspace sidebar stays beside Agents and
 * Code, so a session, draft or project opened from it would otherwise load behind them. Call it for
 * what the user chose, never for navigation that follows on its own.
 */
export function showRoutedPage() {
  if (getClientSettings().workspaceInboxEnabled) useWorkbenchStore.getState().setMode("thread");
}
