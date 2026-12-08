import { useState } from "react";
import { KeyRound } from "lucide-react";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { Dialog, DialogPopup, DialogHeader, DialogTitle } from "../ui/dialog";
import { AgentSecretsPanel } from "./AgentSecretsPanel";

export function SessionCredentials({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const [open, setOpen] = useState(false);
  const query = useEnvironmentQuery(
    open ? serverEnvironment.agentSecretsQuery({ environmentId, input: { threadId } }) : null,
  );
  return (
    <>
      <Button
        variant="ghost"
        size="icon"
        aria-label="Session credentials"
        title="Session credentials"
        onClick={() => setOpen(true)}
      >
        <KeyRound size={16} />
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogPopup>
          <DialogHeader>
            <DialogTitle>Session Credentials</DialogTitle>
          </DialogHeader>
          {query.data?.ownerId ? (
            <AgentSecretsPanel
              environmentId={environmentId}
              connected
              agent={{
                profile: { id: query.data.ownerId, name: "This session" },
                ...(query.data.ownerArchived ? { archivedAt: "archived" } : {}),
              }}
            />
          ) : (
            <p role="status">
              {query.error || query.data
                ? "Unable to load credentials. Check the connection and server version."
                : "Loading credentials…"}
            </p>
          )}
        </DialogPopup>
      </Dialog>
    </>
  );
}
