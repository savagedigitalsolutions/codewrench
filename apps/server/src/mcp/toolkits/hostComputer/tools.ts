import {
  HostComputerError,
  HostComputerToolInput,
  HostComputerToolResult,
  McpCapabilityUnavailableError,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Tool, Toolkit } from "effect/unstable/ai";

import * as AgentWorkspace from "../../../agents/AgentWorkspace.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as HostComputerBroker from "../../HostComputerBroker.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const dependencies = [
  McpInvocationContext.McpInvocationContext,
  HostComputerBroker.HostComputerBroker,
  AgentWorkspace.AgentWorkspace,
  ThreadManagement.ThreadManagementService,
];

export const HostComputerTool = Tool.make("host_computer", {
  description: [
    "Use the owner's own Mac or Windows PC, the way a person at it would: screenshots, clicks, typing and keys, with the same actions as an agent computer.",
    "Start with list_devices, then list_apps to see what is running, then start_session with the apps you need and why: the owner approves it in a dialog on that computer, for 15 minutes unless you ask for fewer or more (up to 60).",
    "Then take a screenshot first: coordinates are pixels of the latest screenshot, and only the approved apps' windows are drawn, the rest is black.",
    "Mail, messaging, password managers, banking, payment pages, system settings and CodeWrench itself are always refused; client messages are never sent this way. Terminals need the owner's tick in the dialog.",
    "If the owner moves the mouse or presses a key the session pauses (human_in_control): wait and check session_status, never fight them. Esc ends it. Call end_session when done.",
  ].join(" "),
  parameters: HostComputerToolInput,
  success: HostComputerToolResult,
  failure: Schema.Union([HostComputerError, McpCapabilityUnavailableError]),
  dependencies,
})
  .annotate(Tool.Title, "Use the owner's computer")
  .annotate(Tool.Readonly, false)
  .annotate(Tool.Destructive, true)
  .annotate(Tool.Idempotent, false)
  .annotate(Tool.OpenWorld, true);

export const HostComputerToolkit = Toolkit.make(HostComputerTool);
