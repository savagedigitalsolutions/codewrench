import { EyeOff } from "lucide-react";

import { Button } from "~/components/ui/button";

import { maskFileContents } from "./fileAccess";

/**
 * Covers a file that looks like it holds secrets until the person asks to see it. The
 * blurred block is a dotted stand-in for the text, never the text itself, so nothing of
 * the file is on screen (or in the page) before Show.
 */
export function SensitiveFileCover(props: {
  readonly contents: string | null;
  readonly onShow: () => void;
}) {
  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden" data-sensitive-file-cover>
      <pre
        aria-hidden
        className="pointer-events-none min-h-0 flex-1 overflow-hidden px-4 py-3 font-mono text-xs leading-5 text-muted-foreground blur-sm select-none"
      >
        {props.contents === null ? "" : maskFileContents(props.contents)}
      </pre>
      <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background/40 px-6 text-center">
        <EyeOff className="size-5 text-muted-foreground" aria-hidden />
        <p className="max-w-xs text-xs leading-relaxed text-muted-foreground">
          This file looks like it holds passwords or keys. It stays hidden until you show it, and
          its text is never sent to an agent.
        </p>
        <Button type="button" size="sm" variant="outline" onClick={props.onShow}>
          Show
        </Button>
      </div>
    </div>
  );
}
