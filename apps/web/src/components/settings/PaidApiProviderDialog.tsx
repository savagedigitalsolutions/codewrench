"use client";

import { Radio as RadioPrimitive } from "@base-ui/react/radio";
import { CheckIcon } from "lucide-react";
import { useState } from "react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  ProviderInstanceId,
  type EnvironmentId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";

import { usePersistEnvironmentProviderInstanceMutation } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { RadioGroup } from "../ui/radio-group";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import {
  PAID_API_BILLING_NOTE,
  PAID_API_SERVICES,
  buildPaidApiInstance,
  derivePaidApiInstanceId,
  hasPaidApiErrors,
  initialPaidApiDraft,
  switchPaidApiService,
  validatePaidApiDraft,
  type PaidApiDraft,
  type PaidApiErrors,
  type PaidApiServiceId,
} from "./PaidApiProvider.logic";

const FIELD_CLASS = "grid gap-1.5";
const HINT_CLASS = "text-xs text-muted-foreground";
const ERROR_CLASS = "text-xs text-destructive";

/** The form itself, free of hooks so it renders on its own. */
export function PaidApiProviderFields({
  draft,
  errors,
  disabled = false,
  onChange,
  onServiceChange,
}: {
  readonly draft: PaidApiDraft;
  readonly errors: PaidApiErrors;
  readonly disabled?: boolean;
  readonly onChange: (update: Partial<PaidApiDraft>) => void;
  readonly onServiceChange: (service: PaidApiServiceId) => void;
}) {
  const isOther = draft.service === "other";
  return (
    <div className="grid gap-5">
      <div className={FIELD_CLASS}>
        <div id="paid-api-service-label" className="text-sm font-medium text-foreground">
          Service
        </div>
        <RadioGroup
          aria-labelledby="paid-api-service-label"
          className="grid grid-cols-1 sm:grid-cols-3"
          disabled={disabled}
          value={draft.service}
          onValueChange={(value) => onServiceChange(value as PaidApiServiceId)}
        >
          {PAID_API_SERVICES.map((service) => (
            <RadioPrimitive.Root
              key={service.id}
              value={service.id}
              className="relative flex min-h-11 cursor-pointer items-center gap-2 rounded-lg bg-card px-3 py-2 text-left text-muted-foreground outline-none ring-1 ring-black/5 hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring data-checked:bg-primary/8 data-checked:text-foreground data-checked:ring-2 data-checked:ring-primary dark:bg-white/3 dark:ring-white/5 dark:hover:bg-white/5 dark:data-checked:bg-primary/15"
            >
              <span className="min-w-0 flex-1 text-sm font-medium text-foreground">
                {service.label}
              </span>
              <RadioPrimitive.Indicator
                className="grid size-5 shrink-0 place-items-center rounded-full bg-primary text-primary-foreground"
                aria-hidden
              >
                <CheckIcon className="size-3.5 shrink-0" />
              </RadioPrimitive.Indicator>
            </RadioPrimitive.Root>
          ))}
        </RadioGroup>
      </div>

      {isOther ? (
        <div className={FIELD_CLASS}>
          <Label htmlFor="paid-api-url">Endpoint Address</Label>
          <Input
            id="paid-api-url"
            type="url"
            inputMode="url"
            autoComplete="off"
            spellCheck={false}
            placeholder="https://api.example.com"
            value={draft.baseUrl}
            disabled={disabled}
            aria-invalid={errors.baseUrl !== undefined}
            aria-describedby={
              errors.baseUrl ? "paid-api-url-hint paid-api-url-error" : "paid-api-url-hint"
            }
            onChange={(event) => onChange({ baseUrl: event.target.value })}
          />
          <p id="paid-api-url-hint" className={HINT_CLASS}>
            The service must speak the Anthropic Messages API. It must start with https://, unless
            it runs on this computer or your local network.
          </p>
          {errors.baseUrl ? (
            <p id="paid-api-url-error" role="alert" className={ERROR_CLASS}>
              {errors.baseUrl}
            </p>
          ) : null}
        </div>
      ) : (
        <p className={HINT_CLASS}>Endpoint: {draft.baseUrl}</p>
      )}

      <div className={FIELD_CLASS}>
        <Label htmlFor="paid-api-name">Display Name</Label>
        <Input
          id="paid-api-name"
          autoComplete="off"
          value={draft.displayName}
          disabled={disabled}
          aria-invalid={errors.displayName !== undefined}
          aria-describedby={errors.displayName ? "paid-api-name-error" : undefined}
          onChange={(event) => onChange({ displayName: event.target.value })}
        />
        {errors.displayName ? (
          <p id="paid-api-name-error" role="alert" className={ERROR_CLASS}>
            {errors.displayName}
          </p>
        ) : null}
      </div>

      <div className={FIELD_CLASS}>
        <Label htmlFor="paid-api-key">API Key</Label>
        <Input
          id="paid-api-key"
          type="password"
          autoComplete="new-password"
          spellCheck={false}
          value={draft.apiKey}
          disabled={disabled}
          aria-invalid={errors.apiKey !== undefined}
          aria-describedby={
            errors.apiKey ? "paid-api-key-hint paid-api-key-error" : "paid-api-key-hint"
          }
          onChange={(event) => onChange({ apiKey: event.target.value })}
        />
        <p id="paid-api-key-hint" className={HINT_CLASS}>
          Stored on the CodeWrench server and never shown again after you save.
        </p>
        {errors.apiKey ? (
          <p id="paid-api-key-error" role="alert" className={ERROR_CLASS}>
            {errors.apiKey}
          </p>
        ) : null}
      </div>

      <div className={FIELD_CLASS}>
        <Label htmlFor="paid-api-models">Models</Label>
        <Textarea
          id="paid-api-models"
          spellCheck={false}
          placeholder="model-id"
          value={draft.modelsText}
          disabled={disabled}
          aria-invalid={errors.models !== undefined}
          aria-describedby={
            errors.models ? "paid-api-models-hint paid-api-models-error" : "paid-api-models-hint"
          }
          onChange={(event) => onChange({ modelsText: event.target.value })}
        />
        <p id="paid-api-models-hint" className={HINT_CLASS}>
          One model ID per line. You can add more models later from the Auto-Pilot panel.
        </p>
        {errors.models ? (
          <p id="paid-api-models-error" role="alert" className={ERROR_CLASS}>
            {errors.models}
          </p>
        ) : null}
      </div>

      <p className="rounded-lg bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
        {PAID_API_BILLING_NOTE}
      </p>
    </div>
  );
}

export function PaidApiProviderDialog({
  open,
  environmentId,
  existingIds,
  onOpenChange,
  onBack,
  onCreated,
}: {
  readonly open: boolean;
  readonly environmentId: EnvironmentId;
  readonly existingIds: ReadonlySet<string>;
  readonly onOpenChange: (open: boolean) => void;
  readonly onBack: () => void;
  readonly onCreated?: (instanceId: ProviderInstanceId) => void;
}) {
  const persistProviderInstance = usePersistEnvironmentProviderInstanceMutation(environmentId);
  const [draft, setDraft] = useState<PaidApiDraft>(() => initialPaidApiDraft("openrouter"));
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  const allErrors = validatePaidApiDraft(draft);
  const errors = hasAttemptedSubmit ? allErrors : {};

  const handleSave = async () => {
    if (isSaving) return;
    setHasAttemptedSubmit(true);
    if (hasPaidApiErrors(allErrors)) return;
    const instance: ProviderInstanceConfig = buildPaidApiInstance(draft);
    const instanceId = ProviderInstanceId.make(
      derivePaidApiInstanceId(draft.displayName, existingIds),
    );
    setIsSaving(true);
    const result = await persistProviderInstance({ operation: "create", instanceId, instance });
    if (result._tag === "Failure") {
      const error = squashAtomCommandFailure(result);
      setIsSaving(false);
      toastManager.add({
        type: "error",
        title: "Could not add the API",
        description: error instanceof Error ? error.message : "The settings update failed.",
      });
      return;
    }
    // The key is not kept anywhere in this component after a successful save.
    setDraft(initialPaidApiDraft("openrouter"));
    setIsSaving(false);
    onCreated?.(instanceId);
    toastManager.add({
      type: "success",
      title: "Pay-per-use API added",
      description: `${draft.displayName.trim()} is ready. Turn it on for Auto-Pilot under Paid Models.`,
    });
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <WizardPopup size="default">
        <WizardHeader
          title="Add Pay-Per-Use API"
          description="Connect a service that bills you for each request, such as OpenRouter or CheaperInference."
        />
        <WizardPanel>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void handleSave();
            }}
            noValidate
          >
            <PaidApiProviderFields
              draft={draft}
              errors={errors}
              disabled={isSaving}
              onChange={(update) => setDraft((existing) => ({ ...existing, ...update }))}
              onServiceChange={(service) =>
                setDraft((existing) => switchPaidApiService(existing, service))
              }
            />
          </form>
        </WizardPanel>
        <WizardFooter>
          <Button variant="outline" size="sm" disabled={isSaving} onClick={onBack}>
            Back
          </Button>
          <Button size="sm" disabled={isSaving} onClick={() => void handleSave()}>
            {isSaving ? "Adding..." : "Add API"}
          </Button>
        </WizardFooter>
      </WizardPopup>
    </Dialog>
  );
}
