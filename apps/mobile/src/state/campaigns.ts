import { createCampaignEnvironmentAtoms } from "@t3tools/client-runtime/state/campaigns";

import { connectionAtomRuntime } from "../connection/runtime";

/** The campaigns board per environment, the same live subscription the desktop app reads. */
export const campaignEnvironment = createCampaignEnvironmentAtoms(connectionAtomRuntime);
