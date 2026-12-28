import { createVoiceConversationAtoms } from "@t3tools/client-runtime/state/voice-conversation";

import { connectionAtomRuntime } from "../../connection/runtime";
import { streamingRequest } from "../../connection/streamingRequest";

export const voiceCommands = createVoiceConversationAtoms(connectionAtomRuntime, {
  streaming: streamingRequest,
});
