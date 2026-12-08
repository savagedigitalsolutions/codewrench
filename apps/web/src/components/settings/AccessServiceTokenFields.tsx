import { Input } from "../ui/input";

export function AccessServiceTokenFields({
  clientId,
  clientSecret,
  secretIsSaved = false,
  disabled = false,
  idPrefix,
  onClientIdChange,
  onClientSecretChange,
}: {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly secretIsSaved?: boolean;
  readonly disabled?: boolean;
  readonly idPrefix: string;
  readonly onClientIdChange: (value: string) => void;
  readonly onClientSecretChange: (value: string) => void;
}) {
  return (
    <div className="space-y-3">
      <p className="text-xs text-muted-foreground">
        Optional. Non-browser clients send these as Cloudflare Access service-token headers to reach
        an environment behind Access.
      </p>
      <label className="block">
        <span className="mb-1.5 block text-xs font-medium text-foreground">
          Cloudflare Access client ID
        </span>
        <Input
          id={`${idPrefix}-access-client-id`}
          value={clientId}
          onChange={(event) => onClientIdChange(event.target.value)}
          placeholder="Access client ID"
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
        />
      </label>
      <label className="block">
        <span className="mb-1.5 block text-xs font-medium text-foreground">
          Cloudflare Access client secret
        </span>
        <Input
          id={`${idPrefix}-access-client-secret`}
          type="password"
          value={clientSecret}
          onChange={(event) => onClientSecretChange(event.target.value)}
          placeholder={
            secretIsSaved ? "Stored secret, enter a new value to replace" : "Access client secret"
          }
          disabled={disabled}
          autoComplete="off"
          spellCheck={false}
        />
      </label>
    </div>
  );
}
