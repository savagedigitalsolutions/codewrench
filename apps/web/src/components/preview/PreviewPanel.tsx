"use client";

import type { PreviewAnnotationPayload, ScopedThreadRef } from "@t3tools/contracts";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useEffect } from "react";

import type { ComposerImageAttachment } from "~/composerDraftStore";
import { isPreviewSupportedInRuntime, useThreadPreviewState } from "~/previewStateStore";

import { PanelSurfaceBar } from "./PanelSurfaceBar";
import { PreviewPanelShell, type PreviewPanelMode } from "./PreviewPanelShell";
import { PreviewView } from "./PreviewView";
import { ThreadComputerPanel } from "./ThreadComputerPanel";
import { panelSurface, previewTabUrl } from "./threadPanelSurface.logic";
import { useThreadPanelSurfaceStore } from "./threadPanelSurfaceStore";
import { useThreadComputer } from "./useThreadComputer";

interface Props {
  mode: PreviewPanelMode;
  threadRef: ScopedThreadRef;
  tabId?: string | null;
  configuredUrls?: ReadonlyArray<string> | undefined;
  visible: boolean;
  onSendAnnotation?: (
    annotation: PreviewAnnotationPayload,
    image: ComposerImageAttachment | null,
  ) => void;
}

/**
 * The browser beside a thread. An agent whose browser is on a computer cannot see or drive a
 * browser on the owner's device, so with a computer the panel shows that computer's screen, and
 * the device's browser stays one click away, labelled for what it is.
 */
export function PreviewPanel({
  mode,
  threadRef,
  tabId,
  configuredUrls,
  visible,
  onSendAnnotation,
}: Props) {
  const previewState = useThreadPreviewState(threadRef);
  const activeTabId = tabId ?? previewState.activeTabId;
  const activeTabUrl = previewTabUrl(activeTabId ? previewState.sessions[activeTabId] : null);
  const computer = useThreadComputer(threadRef, visible, activeTabUrl);
  const deviceBrowserAvailable = isPreviewSupportedInRuntime();
  const choice = useThreadPanelSurfaceStore(
    (state) => state.choices[scopedThreadKey(threadRef)] ?? null,
  );
  const surface = computer.deciding
    ? "computer"
    : panelSurface({
        // Without a browser here there is nothing else to show, so a computer not started yet
        // still gets its own state and Start button.
        hasComputer: computer.hasComputer || (!deviceBrowserAvailable && computer.switchedOn),
        deviceBrowserAvailable,
        signInCards: computer.signInCards,
        choice,
        activeTabUrl,
      });

  const showingComputer = surface === "computer";
  useEffect(() => {
    const store = useThreadPanelSurfaceStore.getState();
    store.setComputerShown(threadRef, showingComputer);
    return () => store.setComputerShown(threadRef, false);
  }, [showingComputer, threadRef]);

  return (
    <PreviewPanelShell mode={mode}>
      <PanelSurfaceBar
        threadRef={threadRef}
        computer={computer}
        surface={surface}
        deviceBrowserAvailable={deviceBrowserAvailable}
      />
      {showingComputer ? (
        <ThreadComputerPanel
          environmentId={threadRef.environmentId}
          computer={computer}
          visible={visible}
        />
      ) : deviceBrowserAvailable ? (
        <PreviewView
          threadRef={threadRef}
          {...(tabId !== undefined ? { tabId } : {})}
          configuredUrls={configuredUrls}
          visible={visible}
          {...(onSendAnnotation ? { onSendAnnotation } : {})}
        />
      ) : (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p className="max-w-sm text-sm text-muted-foreground">
            Preview is only available in the CodeWrench desktop app.
          </p>
        </div>
      )}
    </PreviewPanelShell>
  );
}
