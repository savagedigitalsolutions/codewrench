import type { AgentSecretRequest, EnvironmentId } from "@t3tools/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: () => async () => ({ _tag: "Success" }),
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: [] }) }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    agentSecretRequestsProvide: {},
    agentSecretRequestsDecline: {},
    agentList: () => ({}),
  },
}));

import { SecretRequestDialog } from "./SecretRequestPrompt";

const request = {
  id: "req-1",
  agentId: "agent-1",
  kind: "api_key",
  name: "ELEVENLABS_API_KEY",
  label: "ElevenLabs API key",
  reason: "To read the voices in your wife's ElevenLabs account.",
  replaces: false,
  suggestedOrigin: null,
} as unknown as AgentSecretRequest;

const render = (inline: boolean) =>
  renderToStaticMarkup(
    <SecretRequestDialog
      inline={inline}
      elsewhere={false}
      environmentId={"env-1" as EnvironmentId}
      request={request}
      position={1}
      total={1}
      onDismiss={() => {}}
      isThisDevice
      environmentLabel="this machine"
    />,
  );

describe("secret request above the composer", () => {
  // Owner, 2026-10-24: "It should just have a simple pop up right above the text box."
  it("is one compact bar: label, reason, field and buttons, with the site limit folded away", () => {
    const markup = render(true);
    expect(markup).toContain("data-compact");
    expect(markup).toContain("ElevenLabs API key");
    expect(markup).toContain("To read the voices in your wife");
    expect(markup).toContain('type="password"');
    for (const label of ["Later", "Decline", "Save securely", "Any site · Change"])
      expect(markup).toContain(label);
    expect(markup).not.toContain("data-wb-secret-reason");
    expect(markup).not.toContain('name="agent-secret-sites"');
    expect(markup).not.toContain("An agent with shell access");
  });
});
