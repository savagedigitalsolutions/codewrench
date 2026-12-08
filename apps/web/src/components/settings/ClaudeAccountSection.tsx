import { CopyIcon } from "lucide-react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { suggestClaudeConfigDir } from "./claudeConfigDir.logic";
import { SettingsRow } from "./settingsLayout";

/**
 * Claude Code keeps one login per config directory, and CodeWrench signs in by
 * running that CLI: the account lives in the folder, not in the app. The
 * resolved path is therefore the useful thing to show, and two instances that
 * resolve to the same path are spending one subscription without saying so.
 */
export function ClaudeAccountSection({
  homePath,
  sharedWith,
  platformOs,
  existingConfigDirs,
}: {
  readonly homePath: string;
  /** Display name of another enabled Claude instance on the same directory. */
  readonly sharedWith: string | null;
  readonly platformOs: string | null | undefined;
  readonly existingConfigDirs: ReadonlyArray<string>;
}) {
  const { copyToClipboard, isCopied } = useCopyToClipboard({ target: "Claude config directory" });
  const suggestedDir = suggestClaudeConfigDir({ existingDirs: existingConfigDirs, platformOs });

  return (
    <>
      <SettingsRow
        title="Config directory"
        description="The Claude account signed in above is stored in this folder. Two instances with the same folder share one account and one subscription."
        control={
          <div className="flex min-w-0 items-center gap-1.5">
            <Tooltip>
              <TooltipTrigger
                render={
                  <code className="max-w-64 truncate rounded-md bg-muted/60 px-2 py-1 font-mono text-xs" />
                }
              >
                {homePath}
              </TooltipTrigger>
              <TooltipPopup side="top" variant="code">
                {homePath}
              </TooltipPopup>
            </Tooltip>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label="Copy Claude config directory"
              title={isCopied ? "Copied" : "Copy config directory"}
              onClick={() => copyToClipboard(homePath)}
            >
              <CopyIcon />
            </Button>
          </div>
        }
      />
      {sharedWith ? (
        <div className="px-3 pb-3 sm:px-4">
          <Alert variant="warning" controlAlignment="first-line">
            <AlertTitle>Same Claude login as {sharedWith}</AlertTitle>
            <AlertDescription>
              <p>
                Both instances read the same folder, so they use one Claude account and one
                subscription. Set this folder to <code>{suggestedDir}</code>, save, then use Sign in
                above with the other account.
              </p>
            </AlertDescription>
          </Alert>
        </div>
      ) : null}
    </>
  );
}
