import type { AssetResource, EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { DownloadIcon } from "lucide-react";
import { useCallback, useMemo, useState } from "react";

import { useAssetUrlRefresh } from "~/assets/assetUrls";
import { Button } from "~/components/ui/button";
import { stackedThreadToast, toastManager } from "~/components/ui/toast";

import { saveAssetFile } from "./saveAssetFile";

export function workspaceFileName(path: string): string {
  return path.split(/[\\/]/).findLast((segment) => segment.length > 0) ?? path;
}

/** Downloads a file inside the thread's folder through a signed attachment URL. */
export function useWorkspaceFileDownload(input: {
  readonly environmentId: EnvironmentId;
  readonly threadRef: ScopedThreadRef;
  readonly absolutePath: string | null;
}) {
  const resource = useMemo<AssetResource | null>(
    () =>
      input.absolutePath === null
        ? null
        : {
            _tag: "workspace-file",
            threadId: input.threadRef.threadId,
            path: input.absolutePath,
            disposition: "attachment",
          },
    [input.absolutePath, input.threadRef.threadId],
  );
  const prepareUrl = useAssetUrlRefresh(input.environmentId, resource);
  const [saving, setSaving] = useState(false);
  const save = useCallback(() => {
    if (input.absolutePath === null) return;
    const name = workspaceFileName(input.absolutePath);
    setSaving(true);
    void saveAssetFile({ name, prepareUrl })
      .catch((cause: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Could not download file",
            description: cause instanceof Error ? cause.message : "Please try again.",
          }),
        );
      })
      .finally(() => setSaving(false));
  }, [input.absolutePath, prepareUrl]);
  return { save, saving };
}

/** Shown in place of a preview for a file the panel cannot render, such as a spreadsheet. */
export function WorkspaceFileDownloadPanel(props: {
  readonly name: string;
  readonly byteLength: number | null;
  readonly saving: boolean;
  /** False for a file that looks like it holds secrets, or one read from another machine. */
  readonly canDownload: boolean;
  readonly onDownload: () => void;
}) {
  const extension = props.name.includes(".") ? props.name.split(".").at(-1) : undefined;
  return (
    <div
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
      data-workspace-file-download
    >
      <div className="flex flex-col items-center gap-1">
        <p className="max-w-sm text-sm font-medium break-all">{props.name}</p>
        {props.byteLength !== null ? (
          <p className="text-xs text-muted-foreground">{formatAttachmentSize(props.byteLength)}</p>
        ) : null}
      </div>
      <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">
        {props.canDownload
          ? `No preview for this file. Download it to open in an app that supports ${
              extension ? `.${extension}` : "this format"
            } files.`
          : "No preview for this file, and it cannot be downloaded from here."}
      </p>
      {props.canDownload ? (
        <Button size="sm" disabled={props.saving} onClick={props.onDownload}>
          <DownloadIcon />
          {props.saving ? "Preparing Download…" : "Download"}
        </Button>
      ) : null}
    </div>
  );
}
