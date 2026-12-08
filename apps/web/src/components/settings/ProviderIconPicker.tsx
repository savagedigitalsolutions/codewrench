"use client";

import { CheckIcon, SparklesIcon } from "lucide-react";
import {
  PROVIDER_INSTANCE_ICON_IDS,
  type ProviderDriverKind,
  type ProviderInstanceIconId,
} from "@t3tools/contracts";

import { normalizeProviderInstanceIcon } from "../../providerInstances";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../ui/popover";

const PROVIDER_ICON_LABEL: Record<ProviderInstanceIconId, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Gemini",
  antigravity: "Antigravity",
  openrouter: "OpenRouter",
  qwen: "Qwen",
  deepseek: "DeepSeek",
  grok: "Grok",
  local: "Local",
  api: "Custom API",
  monogram: "Initials",
};

export function ProviderIconPicker(props: {
  readonly driverKind: ProviderDriverKind;
  readonly displayName: string;
  readonly value: string | undefined;
  readonly resolvedIcon?: string | undefined;
  readonly accentColor?: string | undefined;
  readonly acpRegistryAgentId?: string | undefined;
  readonly acpRegistryIconUrl?: string | undefined;
  readonly onCommit: (value: ProviderInstanceIconId | undefined) => void;
  readonly disabled?: boolean;
}) {
  const explicit = normalizeProviderInstanceIcon(props.value);
  const resolved = normalizeProviderInstanceIcon(props.resolvedIcon);
  const activeIcon = explicit ?? resolved;

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="icon-sm"
            variant="ghost-muted"
            disabled={props.disabled}
            aria-label={`Change icon for ${props.displayName}`}
          >
            <ProviderInstanceIcon
              driverKind={props.driverKind}
              icon={activeIcon}
              displayName={props.displayName}
              accentColor={props.accentColor}
              acpRegistryAgentId={props.acpRegistryAgentId}
              acpRegistryIconUrl={props.acpRegistryIconUrl}
              showBadge={false}
              className="size-4"
              iconClassName="size-4"
            />
          </Button>
        }
      />
      <PopoverPopup side="bottom" align="start" sideOffset={6} padding="none">
        <div className="grid w-64 gap-1 p-1.5">
          <PopoverClose
            render={
              <Button
                type="button"
                size="compact"
                variant={explicit === undefined ? "secondary" : "ghost"}
                className="w-full justify-start"
                onClick={() => props.onCommit(undefined)}
              >
                <SparklesIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                <span className="truncate">Auto</span>
                {resolved ? (
                  <span className="text-xs text-muted-foreground">
                    ({PROVIDER_ICON_LABEL[resolved]})
                  </span>
                ) : null}
                {explicit === undefined ? (
                  <CheckIcon className="ms-auto size-3.5 shrink-0" aria-hidden />
                ) : null}
              </Button>
            }
          />
          <div className="my-0.5 h-px bg-border/60" />
          <div className="grid grid-cols-2 gap-1">
            {PROVIDER_INSTANCE_ICON_IDS.map((iconId) => {
              const selected = explicit === iconId;
              return (
                <PopoverClose
                  key={iconId}
                  render={
                    <Button
                      type="button"
                      size="compact"
                      variant={selected ? "secondary" : "ghost"}
                      className="w-full justify-start"
                      onClick={() => props.onCommit(iconId)}
                    >
                      <ProviderInstanceIcon
                        driverKind={props.driverKind}
                        icon={iconId}
                        displayName={props.displayName}
                        accentColor={props.accentColor}
                        showBadge={false}
                        className="size-3.5 shrink-0"
                        iconClassName="size-3.5"
                      />
                      <span className="truncate">{PROVIDER_ICON_LABEL[iconId]}</span>
                    </Button>
                  }
                />
              );
            })}
          </div>
        </div>
      </PopoverPopup>
    </Popover>
  );
}
