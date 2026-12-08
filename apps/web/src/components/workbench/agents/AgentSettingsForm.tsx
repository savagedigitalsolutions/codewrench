import type { ModelSelection } from "@t3tools/contracts";

import type { ProviderInstanceEntry } from "../../../providerInstances";
import { Switch } from "../../ui/switch";
import { AgentAvatarEditor } from "../AgentAvatar";
import { TOOL_ACCESS_OPTIONS, withToolGroup } from "../agentToolAccess";
import { AGENT_COLORS, projectKey, type AgentProfile } from "../workbenchPreferences";

/**
 * Create or change one agent: name, purpose, instructions, project, permissions, model, look,
 * tool access and pin. Used from an agent's details in both Agents tab layouts.
 */
export function AgentSettingsForm({
  editing,
  isNew,
  projects,
  providerEntries,
  onChange,
  onSubmit,
  onCancel,
}: {
  editing: AgentProfile;
  isNew: boolean;
  /** Projects in the agent's environment. */
  projects: ReadonlyArray<{
    readonly environmentId: string;
    readonly id: string;
    readonly title: string;
    readonly workspaceRoot: string;
  }>;
  providerEntries: ReadonlyArray<ProviderInstanceEntry>;
  onChange: (agent: AgentProfile) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const setEditing = onChange;
  return (
    <form
      data-wb-agent-form=""
      onSubmit={(e) => {
        e.preventDefault();
        if (!editing.name.trim()) return;
        onSubmit();
      }}
    >
      <h2>{isNew ? "Create An Agent" : "Agent Settings"}</h2>
      <label>
        Name
        <input
          required
          maxLength={80}
          autoFocus
          value={editing.name}
          onChange={(e) => setEditing({ ...editing, name: e.target.value })}
        />
      </label>
      <label>
        Purpose
        <input
          maxLength={240}
          placeholder="What this agent helps you do"
          value={editing.description}
          onChange={(e) => setEditing({ ...editing, description: e.target.value })}
        />
      </label>
      <label>
        Instructions
        <textarea
          rows={7}
          maxLength={16000}
          placeholder="Role, goals, working style, and any rules this agent should follow."
          value={editing.instructions}
          onChange={(e) => setEditing({ ...editing, instructions: e.target.value })}
        />
      </label>
      <label>
        Project
        <select
          value={editing.projectKey}
          onChange={(e) =>
            setEditing({ ...editing, projectKey: e.target.value, modelSelection: null })
          }
        >
          <option value="">Personal Workspace</option>
          {projects.map((p) => (
            <option
              key={projectKey(p.environmentId, p.id)}
              value={projectKey(p.environmentId, p.id)}
            >
              {p.title} · {p.workspaceRoot}
            </option>
          ))}
        </select>
      </label>
      {!projects.length && (
        <p>
          Your personal workspace is prepared automatically. You can attach a code project later.
        </p>
      )}
      <label>
        Permissions
        <select
          value={editing.runtimeMode}
          onChange={(e) =>
            setEditing({
              ...editing,
              runtimeMode: e.target.value as AgentProfile["runtimeMode"],
            })
          }
        >
          <option value="inherit">Use Project Defaults</option>
          <option value="approval-required">Ask For Approval</option>
          <option value="auto-accept-edits">Accept File Edits</option>
          <option value="auto">Auto</option>
          <option value="full-access">Full Access</option>
        </select>
      </label>
      <label>
        Model
        <select
          value={
            editing.modelSelection
              ? JSON.stringify([editing.modelSelection.instanceId, editing.modelSelection.model])
              : ""
          }
          onChange={(e) => {
            if (!e.target.value) {
              setEditing({ ...editing, modelSelection: null });
              return;
            }
            const [instanceId, model] = JSON.parse(e.target.value) as [
              ModelSelection["instanceId"],
              string,
            ];
            setEditing({ ...editing, modelSelection: { instanceId, model } });
          }}
        >
          <option value="">Workspace Default</option>
          {providerEntries.map((p) => (
            <optgroup key={p.instanceId} label={p.displayName}>
              {p.models.map((m) => (
                <option
                  key={m.slug}
                  disabled={!p.enabled || p.status !== "ready"}
                  value={JSON.stringify([p.instanceId, m.slug])}
                >
                  {m.name ?? m.slug}
                </option>
              ))}
            </optgroup>
          ))}
        </select>
      </label>
      <AgentAvatarEditor
        agent={editing}
        onChange={(avatar) => setEditing({ ...editing, avatar, color: avatar.color })}
      />
      <fieldset>
        <legend>Quick Colors</legend>
        <div data-wb-color-options="">
          {AGENT_COLORS.map((color, i) => (
            <button
              type="button"
              key={color}
              style={{ background: color }}
              aria-label={`Agent Color ${i + 1}`}
              aria-pressed={color === editing.color}
              onClick={() =>
                setEditing({
                  ...editing,
                  color,
                  ...(editing.avatar ? { avatar: { ...editing.avatar, color } } : {}),
                })
              }
            />
          ))}
        </div>
      </fieldset>
      <fieldset data-wb-tool-access="">
        <legend>Tool Access</legend>
        <small>
          Switch off groups of built-in tools for this agent. A change applies to its next tool
          call.
        </small>
        {TOOL_ACCESS_OPTIONS.map(({ group, label, description }) => (
          <div key={group} data-wb-tool-switch="">
            <span>
              <strong id={`wb-tool-${group}-label`}>{label}</strong>
              <small id={`wb-tool-${group}-description`}>{description}</small>
            </span>
            <Switch
              aria-labelledby={`wb-tool-${group}-label`}
              aria-describedby={`wb-tool-${group}-description`}
              checked={!editing.blockedToolGroups?.includes(group)}
              onCheckedChange={(on) =>
                setEditing({
                  ...editing,
                  blockedToolGroups: withToolGroup(editing.blockedToolGroups, group, on),
                })
              }
            />
          </div>
        ))}
      </fieldset>
      <label data-wb-checkbox="">
        <input
          type="checkbox"
          checked={editing.pinned}
          onChange={(e) => setEditing({ ...editing, pinned: e.target.checked })}
        />
        Pin This Agent
      </label>
      <div data-wb-actions="">
        <button type="submit" data-wb-primary="">
          Save Agent
        </button>
        <button type="button" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
