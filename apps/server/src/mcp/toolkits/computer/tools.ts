import {
  ComputerAction,
  ComputerActionResult,
  ComputerError,
  ComputerStatus,
} from "@t3tools/contracts";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/unstable/ai";

import * as AgentSecrets from "../../../agents/AgentSecrets.ts";
import * as ComputerActionLog from "../../../computers/ComputerActionLog.ts";
import * as ComputerService from "../../../computers/ComputerService.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as AgentSecretsMcpService from "../../AgentSecretsMcpService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

/**
 * The other half of the note in the preview toolkit: these tools drive the conversation's own
 * computer (`callingAgent`), never the shared browser the preview tools use for web addresses.
 */
const NOT_THE_SHARED_BROWSER =
  "Your own computer's browser is not the shared browser: while the owner's shared browser is on, your preview_* tools open web addresses in that one instead, and each keeps its own sign-ins, so a site signed in there is not signed in here and the reverse. A sign_in_needed card then always opens the shared browser too; check that sign-in with the preview_* tools, not here.";

const HomePath = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)).annotate({
  description:
    "A path inside the computer's home folder, relative to it, for example Downloads/report.pdf.",
});
const ThreadPath = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(2048)).annotate({
  description: "A path inside this conversation's folder, relative to it.",
});

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  ComputerService.ComputerService,
  ComputerActionLog.ComputerActionLog,
  AgentSecrets.AgentSecrets,
];

const annotate = <T extends Tool.Any>(
  tool: T,
  title: string,
  flags: {
    readonly readonly: boolean;
    readonly destructive: boolean;
    readonly idempotent: boolean;
  },
) =>
  tool
    .annotate(Tool.Title, title)
    .annotate(Tool.Readonly, flags.readonly)
    .annotate(Tool.Destructive, flags.destructive)
    .annotate(Tool.Idempotent, flags.idempotent)
    .annotate(Tool.OpenWorld, true) as T;

export const ComputerTool = annotate(
  Tool.make("computer", {
    description:
      'Act on your own desktop computer: a 1280x800 Linux desktop with Chromium and LibreOffice that only you use, which starts on first use and keeps its files and browser sign-ins. Every action returns a fresh screenshot (coordinates are pixels of that screenshot, origin top left) and the window in front. Actions: screenshot, cursor_position, mouse_move, left_click (optional modifiers such as "shift"), right_click, middle_click, double_click, triple_click, left_mouse_down, left_mouse_up, left_click_drag, scroll (direction, amount), type (text), key (xdotool names joined by +, such as "ctrl+l" or "Return"), hold_key, wait (seconds), zoom (a closer look at a region). Never type a password: use vault_fill. ' +
      NOT_THE_SHARED_BROWSER +
      " If the owner has taken control in the live view, actions are refused with human_in_control until they hand it back. Sending messages to clients, buying, and other owner decisions follow the same rules here as everywhere else.",
    parameters: Schema.Struct({ action: ComputerAction }),
    success: ComputerActionResult,
    failure: ComputerError,
    dependencies,
  }),
  "Use my computer",
  { readonly: false, destructive: false, idempotent: false },
);

const ComputerStatusTool = annotate(
  Tool.make("computer_status", {
    description:
      "Whether your own computer is running, when you last used it, and whether the owner is watching or has control. This is the computer the computer tool and vault_fill drive; it says nothing about the shared browser your preview_* tools use for web addresses, which runs separately (preview_status reports on that).",
    success: ComputerStatus,
    failure: ComputerError,
    dependencies,
  }),
  "Computer status",
  { readonly: true, destructive: false, idempotent: true },
);

const ComputerStartTool = annotate(
  Tool.make("computer_start", {
    description:
      "Start your own computer and wait until its desktop answers. The computer tool starts it on its own; use this to warm it up first. It stops by itself after 30 minutes without use. You do not need it for the preview_* tools while the shared browser is on: they open web addresses in the shared browser, a separate browser with its own sign-ins.",
    success: ComputerStatus,
    failure: ComputerError,
    dependencies,
  }),
  "Start my computer",
  { readonly: false, destructive: false, idempotent: true },
);

const ComputerStopTool = annotate(
  Tool.make("computer_stop", {
    description:
      "Stop your own computer when you are done with it. Its files and browser sign-ins are kept.",
    success: ComputerStatus,
    failure: ComputerError,
    dependencies,
  }),
  "Stop my computer",
  { readonly: false, destructive: false, idempotent: true },
);

const fileDependencies = [
  ...dependencies,
  FileSystem.FileSystem,
  Path.Path,
  ThreadManagementService.ThreadManagementService,
  ProjectService.ProjectService,
];

const ComputerFilePutTool = annotate(
  Tool.make("computer_file_put", {
    description:
      "Copy a file from this conversation's folder onto your computer (at most 100 MB), for example to upload it in the browser.",
    parameters: Schema.Struct({ from: ThreadPath, to: HomePath }),
    success: Schema.Struct({ to: Schema.String, bytes: Schema.Int }),
    failure: ComputerError,
    dependencies: fileDependencies,
  }),
  "Copy a file to my computer",
  { readonly: false, destructive: false, idempotent: true },
);

const ComputerFileGetTool = annotate(
  Tool.make("computer_file_get", {
    description:
      "Copy a file from your computer (for example a download) into this conversation's folder.",
    parameters: Schema.Struct({ from: HomePath, to: ThreadPath }),
    success: Schema.Struct({ to: Schema.String, bytes: Schema.Int }),
    failure: ComputerError,
    dependencies: fileDependencies,
  }),
  "Copy a file from my computer",
  { readonly: false, destructive: false, idempotent: true },
);

const VaultFillTool = annotate(
  Tool.make("vault_fill", {
    description:
      "Fill one of your saved passwords into a password field on the page in front in your own computer's browser, the one the computer tool drives. It cannot reach the shared browser your preview_* tools use for web addresses: there, use preview_type with secretName. You name the field and the secret; the server fills it and you never see the value. Only a password field on the page's top frame, only on https (or localhost), and only on the sites the owner allowed for that secret. Then submit the form yourself with the computer tool, and check the result with the computer tool too. If a 2-step code or a new sign-in is needed, call sign_in_needed with computer: true instead: the owner gets a card in this conversation whose live view shows your computer, or, while the shared browser is on, the shared browser. In that case the owner's sign-in lands in the shared browser, not here: read the card's ownerSees and carry on there with preview_open.",
    parameters: Schema.Struct({
      selector: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500)).annotate({
        description:
          "CSS selector of the password field, for example input[type=password] or #password.",
      }),
      secretName: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(120)).annotate({
        description: "The name of one of your saved secrets.",
      }),
      tabId: Schema.optional(
        Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(240)).annotate({
          description:
            'The browser tab to fill, as returned by preview_open or preview_snapshot when their browser field is "computer" (a tab in the shared browser is not on this computer). Name it whenever more than one tab is open: without it the visible web page is used. If that tab was closed the call fails instead of using another tab.',
        }),
      ),
    }),
    success: Schema.Struct({ filled: Schema.Boolean, origin: Schema.String }),
    failure: ComputerError,
    dependencies: [...dependencies, AgentSecretsMcpService.AgentSecretsMcpService],
  }),
  "Fill a saved password",
  { readonly: false, destructive: false, idempotent: true },
);

export const ComputerToolkit = Toolkit.make(
  ComputerStatusTool,
  ComputerStartTool,
  ComputerStopTool,
  ComputerFilePutTool,
  ComputerFileGetTool,
  VaultFillTool,
);
