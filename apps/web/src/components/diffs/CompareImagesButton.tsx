import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { ImageIcon } from "lucide-react";
import { useEffect, useState } from "react";

import { useAssetUrlRefresh } from "../../assets/assetUrls";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import type { ImageComparison } from "./CompareImages.logic";

type SideState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly url: string }
  | { readonly status: "failed" };

function ComparisonSide({
  environmentId,
  label,
  path,
  resource,
  missing,
}: {
  environmentId: EnvironmentId;
  label: string;
  path: string;
  resource: AssetResource | null;
  missing: string;
}) {
  // Asked for again on every opening: the file or the branch may have moved since the last one.
  const refresh = useAssetUrlRefresh(environmentId, resource);
  const [state, setState] = useState<SideState>({ status: "loading" });
  const [size, setSize] = useState<string | null>(null);
  useEffect(() => {
    if (resource === null) return;
    let current = true;
    refresh().then(
      (url) => {
        if (current && url !== null) setState({ status: "ready", url });
      },
      () => {
        if (current) setState({ status: "failed" });
      },
    );
    return () => {
      current = false;
    };
  }, [refresh, resource]);

  return (
    <figure className="flex min-w-0 flex-1 flex-col gap-2">
      <figcaption className="flex items-baseline justify-between gap-3 text-sm">
        <span className="font-medium">{label}</span>
        {size ? <span className="text-muted-foreground tabular-nums">{size}</span> : null}
      </figcaption>
      <div className="flex min-h-40 items-center justify-center rounded-lg border bg-muted/40 p-2">
        {resource === null ? (
          <p className="text-muted-foreground text-sm">{missing}</p>
        ) : state.status === "failed" ? (
          <p role="alert" className="text-center text-muted-foreground text-sm">
            This version could not be loaded.
          </p>
        ) : state.status === "loading" ? (
          <p className="text-muted-foreground text-sm">Loading…</p>
        ) : (
          <img
            src={state.url}
            alt={`${label}: ${path}`}
            className="max-h-[60dvh] max-w-full object-contain"
            onLoad={(event) =>
              setSize(`${event.currentTarget.naturalWidth} × ${event.currentTarget.naturalHeight}`)
            }
            onError={() => setState({ status: "failed" })}
          />
        )}
      </div>
    </figure>
  );
}

/** Opens both versions of a changed image, which the diff itself can only call a binary change. */
export function CompareImagesButton({
  environmentId,
  comparison: currentComparison,
  versionLabels,
}: {
  environmentId: EnvironmentId;
  comparison: ImageComparison;
  versionLabels: { readonly before: string; readonly after: string };
}) {
  const [open, setOpen] = useState(false);
  // Held for as long as the dialog is open, so a diff that redraws behind it does not reload both.
  const [comparison, setComparison] = useState(currentComparison);
  return (
    <>
      <Tooltip>
        <TooltipTrigger
          render={
            <Button
              size="icon-micro"
              variant="ghost-muted"
              aria-label={`Compare Images: ${currentComparison.path}`}
              aria-haspopup="dialog"
              onClick={() => {
                setComparison(currentComparison);
                setOpen(true);
              }}
            />
          }
        >
          <ImageIcon className="size-3" />
        </TooltipTrigger>
        <TooltipPopup>Compare Images</TooltipPopup>
      </Tooltip>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup className="sm:max-w-5xl">
          <DialogHeader>
            <DialogTitle>Compare Images</DialogTitle>
            <DialogDescription className="wrap-anywhere">
              {comparison.previousPath
                ? `${comparison.previousPath} → ${comparison.path}`
                : comparison.path}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4 sm:flex-row">
              <ComparisonSide
                environmentId={environmentId}
                label={`Before · ${versionLabels.before}`}
                path={comparison.previousPath ?? comparison.path}
                resource={comparison.before}
                missing="New image. There is no earlier version."
              />
              <ComparisonSide
                environmentId={environmentId}
                label={`After · ${versionLabels.after}`}
                path={comparison.path}
                resource={comparison.after}
                missing="This image was deleted."
              />
            </div>
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </>
  );
}
