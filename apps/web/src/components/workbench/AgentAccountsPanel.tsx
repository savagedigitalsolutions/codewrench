import {
  AGENT_SECRET_KIND_LABELS,
  type AgentAccountSecret,
  type AgentSecretGrantee,
  type AgentSecretUsePolicy,
  type EnvironmentId,
} from "@t3tools/contracts";
import { SERVER_UPDATE_NEEDED_MESSAGE } from "@t3tools/client-runtime/errors";
import { secretErrorMessage } from "@t3tools/client-runtime/operations/agent-secrets";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { KeyRound } from "lucide-react";
import { useEffect, useEffectEvent, useId, useState } from "react";

import { useAgentTasksSupport } from "../../hooks/useAgentTasksSupport";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { useAgentApprovals } from "./AgentApprovalCards";
import { describeUse } from "./agentAccounts.logic";
import { secretRequestKey, useSecretPromptStore } from "./secretPromptStore";

const POLICY_LABEL: Readonly<Record<AgentSecretUsePolicy, string>> = {
  always: "Always allowed for these agents",
  ask: "Ask me each time",
};

function grantLabel(kind: AgentSecretGrantee["kind"]): string {
  return kind === "owner" ? "Saved for" : kind === "project" ? "Project" : "Agent";
}

function SecretAccount({
  environmentId,
  secret,
  agents,
  projects,
  connected,
  run,
  busy,
  notice,
}: {
  environmentId: EnvironmentId;
  secret: AgentAccountSecret;
  agents: ReadonlyArray<{ id: string; label: string }>;
  projects: ReadonlyArray<{ id: string; label: string }>;
  connected: boolean;
  run: (
    scope: string,
    call: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) => Promise<unknown>;
  busy: string | null;
  notice: { scope: string; message: string } | null;
}) {
  const setPolicy = useAtomCommand(serverEnvironment.agentAccountsSetPolicy, {
    reportFailure: false,
  });
  const grant = useAtomCommand(serverEnvironment.agentAccountsGrant, { reportFailure: false });
  const revoke = useAtomCommand(serverEnvironment.agentAccountsRevoke, { reportFailure: false });
  const rotate = useAtomCommand(serverEnvironment.agentAccountsRotate, { reportFailure: false });
  const reopen = useSecretPromptStore((state) => state.reopen);
  const [adding, setAdding] = useState("");
  const policyId = useId();
  const addId = useId();
  const locked = !connected || busy !== null;
  const ownerHasAccess = secret.grants.some((entry) => entry.kind === "owner");
  const granted = new Set(secret.grants.map((entry) => `${entry.kind}:${entry.id}`));
  const choices = [
    ...agents
      .filter((agent) => agent.id !== secret.ownerAgentId && !granted.has(`agent:${agent.id}`))
      .map((agent) => ({ value: `agent:${agent.id}`, label: agent.label, group: "Agents" })),
    ...projects
      .filter((project) => !granted.has(`project:${project.id}`))
      .map((project) => ({
        value: `project:${project.id}`,
        label: project.label,
        group: "Projects",
      })),
  ];
  const scope = secret.id;
  return (
    <li data-wb-account="" aria-label={secret.name}>
      <div data-wb-account-head="">
        <span data-wb-task-avatar="">
          <KeyRound size={16} aria-hidden />
        </span>
        <span data-wb-board-text="">
          <strong>
            <code>{secret.name}</code>
          </strong>
          <small>
            {secret.label} · {AGENT_SECRET_KIND_LABELS[secret.kind]} ·{" "}
            {secret.lastUse
              ? `Last used ${formatRelativeTimeLabel(secret.lastUse.createdAt)} by ${secret.lastUse.agentLabel}`
              : "Never used"}
          </small>
        </span>
        <Button
          size="sm"
          variant="outline"
          disabled={locked}
          onClick={async () => {
            const result = await run(`${scope}:rotate`, () =>
              rotate({ environmentId, input: { secretId: secret.id } }),
            );
            if (result && typeof result === "object" && "id" in result)
              reopen([secretRequestKey(environmentId, String(result.id))]);
          }}
        >
          Rotate
        </Button>
      </div>

      <div data-wb-account-policy="">
        <label htmlFor={policyId}>Use</label>
        <select
          id={policyId}
          value={secret.policy}
          disabled={locked}
          onChange={(event) =>
            void run(`${scope}:policy`, () =>
              setPolicy({
                environmentId,
                input: { secretId: secret.id, policy: event.target.value as AgentSecretUsePolicy },
              }),
            )
          }
        >
          {(Object.keys(POLICY_LABEL) as AgentSecretUsePolicy[]).map((policy) => (
            <option key={policy} value={policy}>
              {POLICY_LABEL[policy]}
            </option>
          ))}
        </select>
      </div>

      <div data-wb-account-grants="">
        <h4>Who may use it</h4>
        <ul>
          {secret.grants.map((entry) => (
            <li key={`${entry.kind}:${entry.id}`}>
              <span>
                <small>{grantLabel(entry.kind)}</small> {entry.label}
              </span>
              <Button
                size="xs"
                variant="ghost"
                disabled={locked}
                aria-label={`Revoke ${entry.label}'s access to ${secret.name}`}
                onClick={() =>
                  void run(`${scope}:revoke`, () =>
                    revoke({
                      environmentId,
                      input: { secretId: secret.id, grantee: { kind: entry.kind, id: entry.id } },
                    }),
                  )
                }
              >
                Revoke
              </Button>
            </li>
          ))}
          {!ownerHasAccess && (
            <li>
              <span>
                <small>Saved for</small> {secret.ownerLabel} <small>(access revoked)</small>
              </span>
              <Button
                size="xs"
                variant="ghost"
                disabled={locked}
                onClick={() =>
                  void run(`${scope}:restore`, () =>
                    grant({
                      environmentId,
                      input: {
                        secretId: secret.id,
                        grantee: { kind: "owner", id: secret.ownerAgentId },
                      },
                    }),
                  )
                }
              >
                Restore
              </Button>
            </li>
          )}
          {secret.grants.length === 0 && <li data-wb-task-hint="">No agent may use it.</li>}
        </ul>
        {choices.length > 0 && (
          <form
            data-wb-account-add=""
            onSubmit={(event) => {
              event.preventDefault();
              const [kind, ...rest] = adding.split(":");
              const id = rest.join(":");
              if ((kind !== "agent" && kind !== "project") || !id) return;
              void run(`${scope}:grant`, () =>
                grant({ environmentId, input: { secretId: secret.id, grantee: { kind, id } } }),
              ).then(() => setAdding(""));
            }}
          >
            <label htmlFor={addId}>Also allow</label>
            <select
              id={addId}
              value={adding}
              disabled={locked}
              onChange={(event) => setAdding(event.target.value)}
            >
              <option value="">Choose an agent or project</option>
              {(["Agents", "Projects"] as const).map((group) =>
                choices.some((choice) => choice.group === group) ? (
                  <optgroup key={group} label={group}>
                    {choices
                      .filter((choice) => choice.group === group)
                      .map((choice) => (
                        <option key={choice.value} value={choice.value}>
                          {choice.label}
                        </option>
                      ))}
                  </optgroup>
                ) : null,
              )}
            </select>
            <Button type="submit" size="sm" variant="outline" disabled={locked || adding === ""}>
              Allow
            </Button>
          </form>
        )}
      </div>

      {notice?.scope.startsWith(scope) && (
        <p role="alert" data-wb-error="">
          {notice.message}
        </p>
      )}

      <details data-wb-account-log="">
        <summary>
          Activity <span data-wb-task-count="">{secret.recentUses.length}</span>
        </summary>
        {secret.recentUses.length === 0 ? (
          <p data-wb-task-hint="">Nothing yet.</p>
        ) : (
          <ol>
            {secret.recentUses.map((use) => (
              <li key={use.id} data-wb-account-use={use.outcome}>
                <span>{describeUse(use)}</span>
                <small>
                  <time dateTime={use.createdAt}>{formatRelativeTimeLabel(use.createdAt)}</time>
                  {use.purpose ? (
                    <>
                      {" · "}
                      <q>{use.purpose}</q>
                    </>
                  ) : null}
                </small>
              </li>
            ))}
          </ol>
        )}
      </details>
    </li>
  );
}

/**
 * Accounts & keys: every stored secret by name, who may use it, how each use is allowed, when it
 * was last used and by whom, and every use, allowed or refused. Values never reach this page.
 */
export function AgentAccountsPanel({
  environmentId,
  connected,
}: {
  environmentId: EnvironmentId;
  connected: boolean;
}) {
  // An older server has no accounts list; it is never asked, and the page says to update it.
  const support = useAgentTasksSupport(environmentId);
  const unsupported = support === "unsupported";
  const query = useEnvironmentQuery(
    connected && support === "supported"
      ? serverEnvironment.agentAccountsQuery({ environmentId, input: {} })
      : null,
  );
  // An answered card or a new request changes the log; read it again then.
  const approvalsUpdatedAt = useAgentApprovals(environmentId, connected).updatedAt;
  const refresh = useEffectEvent(() => query.refresh());
  useEffect(() => {
    if (approvalsUpdatedAt > 0) refresh();
  }, [approvalsUpdatedAt]);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ scope: string; message: string } | null>(null);
  const run = async (scope: string, call: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    setBusy(scope);
    setNotice(null);
    const result = await call();
    setBusy(null);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result))
        setNotice({ scope, message: secretErrorMessage(squashAtomCommandFailure(result)) });
      return null;
    }
    query.refresh();
    return result.value;
  };
  const data = query.data;
  return (
    <section data-wb-accounts="" aria-label="Accounts and keys">
      <header data-wb-view-heading="">
        <div>
          <h2>Accounts &amp; keys</h2>
          <p>
            Every key and password your agents can use, by name only; values never show here. Give
            access per agent or per project, choose whether each use needs your OK, and see every
            use.
          </p>
        </div>
      </header>
      {!connected && (
        <p data-wb-board-summary="">Connect to your agent workspace to see its keys.</p>
      )}
      {connected && unsupported && (
        <p data-wb-board-summary="" role="status" data-wb-server-update="">
          The CodeWrench server is too old to list keys here. {SERVER_UPDATE_NEEDED_MESSAGE}
        </p>
      )}
      {connected && query.error && (
        <div role="alert" data-wb-error="">
          Could not load the keys. {query.error}{" "}
          <button type="button" onClick={() => query.refresh()}>
            Try again
          </button>
        </div>
      )}
      {connected && !unsupported && !query.error && data === null && (
        <p data-wb-board-summary="" role="status">
          Loading keys…
        </p>
      )}
      {data && data.secrets.length === 0 && (
        <div data-wb-goals-empty="">
          <strong>No keys yet</strong>
          <p>
            When an agent asks for a key you enter it in a private prompt, or add one in an agent's
            settings. It is listed here by name.
          </p>
        </div>
      )}
      {data && data.secrets.length > 0 && (
        <ul data-wb-account-list="">
          {data.secrets.map((secret) => (
            <SecretAccount
              key={secret.id}
              environmentId={environmentId}
              secret={secret}
              agents={data.agents}
              projects={data.projects}
              connected={connected}
              run={run}
              busy={busy}
              notice={notice}
            />
          ))}
        </ul>
      )}
      {!unsupported && (
        <p data-wb-task-hint="">
          CodeWrench doesn't store card numbers or government ID. Agents ask before spending money,
          and approving only records your yes.
        </p>
      )}
    </section>
  );
}
