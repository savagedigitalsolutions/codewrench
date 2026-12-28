import { createFileRoute } from "@tanstack/react-router";

// The view lives in the `_chat` layout (see ThreadRouteView) so a draft's
// promotion to `/$environmentId/$threadId` keeps the same ChatView mounted.
// No component of its own: one here would be a split chunk, and opening a task
// while the server is away would fail to fetch it and reload the app into nothing.
export const Route = createFileRoute("/_chat/draft/$draftId")({});
