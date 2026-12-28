import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabels";
import {
  FileDiffIcon,
  FileIcon,
  FilesIcon,
  Globe2Icon,
  type LucideIcon,
  MessageSquareDashedIcon,
  SmartphoneIcon,
  TerminalSquareIcon,
} from "lucide-react";

import { setActivePreviewTab, useThreadPreviewState } from "../previewStateStore";
import {
  type RightPanelKind,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "../rightPanelStore";
import { useKnownTerminalSessions } from "../state/terminalSessions";
import { type CommandPaletteActionItem, ITEM_ICON_CLASS } from "./CommandPalette.logic";
import { useThreadPanelSurfaceStore } from "./preview/threadPanelSurfaceStore";
import { PullRequestGlyph } from "./pullRequest/pullRequestIcons";
import { surfaceTitle } from "./RightPanelTabs";

const KIND: Record<
  RightPanelKind,
  { readonly label: string; readonly Icon: LucideIcon | typeof PullRequestGlyph.link }
> = {
  diff: { label: "Diff", Icon: FileDiffIcon },
  files: { label: "Files", Icon: FilesIcon },
  file: { label: "File", Icon: FileIcon },
  preview: { label: "Browser", Icon: Globe2Icon },
  device: { label: "Device", Icon: SmartphoneIcon },
  terminal: { label: "Terminal", Icon: TerminalSquareIcon },
  "pull-request": { label: "Pull Request", Icon: PullRequestGlyph.link },
  "pull-requests": { label: "Pull Requests", Icon: PullRequestGlyph.link },
  "side-chat": { label: "Side Chat", Icon: MessageSquareDashedIcon },
};

/** The thread's side panel tabs as palette items, without the one already on screen. */
export function useOpenTabPaletteItems(
  threadRef: ScopedThreadRef | null,
): CommandPaletteActionItem[] {
  const panel = useRightPanelStore((state) =>
    selectThreadRightPanelState(state.byThreadKey, threadRef),
  );
  const { sessions } = useThreadPreviewState(threadRef);
  // While an agent computer is shown, the local browser's page is not the one in the tab.
  const computerShown = useThreadPanelSurfaceStore((state) =>
    threadRef ? state.computerShown[scopedThreadKey(threadRef)] === true : false,
  );
  const terminals = useKnownTerminalSessions({
    environmentId: threadRef?.environmentId ?? null,
    threadId: threadRef?.threadId ?? null,
  });
  if (threadRef === null) return [];

  const terminalLabels = new Map(
    terminals.map(({ state, target }) => [
      target.terminalId,
      resolveTerminalSessionLabel(target.terminalId, state.summary),
    ]),
  );
  return panel.surfaces
    .filter((surface) => !(panel.isOpen && surface.id === panel.activeSurfaceId))
    .map((surface) => {
      const { label, Icon } = KIND[surface.kind];
      const title = surfaceTitle(surface, computerShown ? {} : sessions, terminalLabels);
      const detail = surface.kind === "file" ? surface.relativePath : label;
      return {
        kind: "action",
        value: `open-tab:${surface.id}`,
        searchTerms: [title, detail, label, "open tab"],
        title,
        ...(detail === title ? {} : { description: detail }),
        icon: <Icon className={ITEM_ICON_CLASS} />,
        run: async () => {
          useRightPanelStore.getState().activateSurface(threadRef, surface.id);
          if (surface.kind === "preview" && surface.resourceId) {
            setActivePreviewTab(threadRef, surface.resourceId);
          }
        },
      };
    });
}
