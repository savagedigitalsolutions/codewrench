import { type CSSProperties, memo } from "react";

import {
  normalizeProviderInstanceIcon,
  providerInstanceInitials,
} from "@t3tools/client-runtime/state/provider-instance-display";

import { ProviderDriverKind, type ProviderInstanceIconId } from "@t3tools/contracts";
import {
  AntigravityIcon,
  ApiEndpointIcon,
  ClaudeAI,
  CursorIcon,
  DeepSeekIcon,
  GeminiIcon,
  GrokIcon,
  Icon,
  LocalServerIcon,
  OpenAI,
  OpenCodeIcon,
  OpenRouterIcon,
  PiAgentIcon,
  QwenIcon,
} from "../Icons";

import { cn } from "~/lib/utils";
import {
  AcpRegistryAgentIcon,
  officialAcpRegistryIconUrlForAgentId,
  resolveOfficialAcpRegistryIconUrl,
} from "../settings/AcpRegistryIcon";

const PROVIDER_ICON_BY_PROVIDER: Partial<Record<ProviderDriverKind, Icon>> = {
  [ProviderDriverKind.make("codex")]: OpenAI,
  [ProviderDriverKind.make("claudeAgent")]: ClaudeAI,
  [ProviderDriverKind.make("opencode")]: OpenCodeIcon,
  [ProviderDriverKind.make("cursor")]: CursorIcon,
  [ProviderDriverKind.make("grok")]: GrokIcon,
  [ProviderDriverKind.make("antigravity")]: AntigravityIcon,
  [ProviderDriverKind.make("pi")]: PiAgentIcon,
};

const PROVIDER_ICON_BY_PRESET: Record<Exclude<ProviderInstanceIconId, "monogram">, Icon> = {
  anthropic: ClaudeAI,
  openai: OpenAI,
  gemini: GeminiIcon,
  antigravity: AntigravityIcon,
  openrouter: OpenRouterIcon,
  qwen: QwenIcon,
  deepseek: DeepSeekIcon,
  grok: GrokIcon,
  local: LocalServerIcon,
  api: ApiEndpointIcon,
};

const PROVIDER_TEXT_COLOR_BY_PROVIDER: Partial<Record<ProviderDriverKind, string>> = {
  [ProviderDriverKind.make("codex")]: "text-black dark:text-white",
  [ProviderDriverKind.make("claudeAgent")]: "text-[#d97757]",
  [ProviderDriverKind.make("cursor")]: "text-[#26251E] dark:text-[#EDECEC]",
  [ProviderDriverKind.make("grok")]: "text-[#0F0F0F] dark:text-[#F5F5F5]",
  [ProviderDriverKind.make("pi")]: "text-[#0F0F0F] dark:text-[#F5F5F5]",
  [ProviderDriverKind.make("opencode")]: "text-[#211E1E] dark:text-[#F1ECEC]",
  [ProviderDriverKind.make("antigravity")]: "text-[#5b87bf]",
};

const PROVIDER_TEXT_COLOR_BY_PRESET: Partial<Record<ProviderInstanceIconId, string>> = {
  anthropic: "text-[#d97757]",
  openai: "text-black dark:text-white",
  gemini: "text-[#4E8CFF]",
  antigravity: "text-[#5b87bf]",
  openrouter: "text-foreground",
  qwen: "text-[#615CED]",
  deepseek: "text-[#4D6BFE]",
  grok: "text-[#0F0F0F] dark:text-[#F5F5F5]",
  local: "text-foreground",
  api: "text-foreground",
  monogram: "text-foreground",
};

export function providerTextColorClassName(
  driverKind: ProviderDriverKind,
  icon?: string | undefined,
): string | undefined {
  const normalizedIcon = normalizeProviderInstanceIcon(icon);
  if (normalizedIcon) {
    return PROVIDER_TEXT_COLOR_BY_PRESET[normalizedIcon];
  }
  return PROVIDER_TEXT_COLOR_BY_PROVIDER[driverKind];
}

export function resolveProviderInstanceAcpRegistryIconUrl(input: {
  readonly driverKind: ProviderDriverKind;
  readonly agentId?: string | undefined;
  readonly iconUrl?: string | undefined;
}): string | null {
  if (input.driverKind !== "acpRegistry") return null;
  return (
    resolveOfficialAcpRegistryIconUrl(input.iconUrl ?? null) ??
    officialAcpRegistryIconUrlForAgentId(input.agentId?.trim() || null)
  );
}

export const ProviderInstanceIcon = memo(function ProviderInstanceIcon(props: {
  driverKind: ProviderDriverKind;
  displayName: string;
  accentColor?: string | undefined;
  icon?: string | undefined;
  acpRegistryAgentId?: string | undefined;
  acpRegistryIconUrl?: string | undefined;
  showBadge?: boolean;
  badgeContent?: "initials" | "none";
  className?: string;
  iconClassName?: string;
  badgeClassName?: string;
  statusDotClassName?: string;
  indicatorBackground?: string;
}) {
  const normalizedIcon = normalizeProviderInstanceIcon(props.icon);
  const PresetIcon =
    normalizedIcon && normalizedIcon !== "monogram"
      ? PROVIDER_ICON_BY_PRESET[normalizedIcon]
      : null;
  const DriverIcon = PROVIDER_ICON_BY_PROVIDER[props.driverKind] ?? null;
  const Icon = normalizedIcon === "monogram" ? null : (PresetIcon ?? DriverIcon);
  const indicatorBackground = props.indicatorBackground ?? "var(--card)";
  const accentStyle = props.accentColor
    ? ({ "--provider-accent": props.accentColor } as CSSProperties)
    : undefined;
  const badgeContent = props.badgeContent ?? "initials";
  const isAcpRegistry = props.driverKind === "acpRegistry" && !normalizedIcon;
  const acpRegistryIconUrl = isAcpRegistry
    ? resolveProviderInstanceAcpRegistryIconUrl({
        driverKind: props.driverKind,
        agentId: props.acpRegistryAgentId,
        iconUrl: props.acpRegistryIconUrl,
      })
    : null;

  return (
    <span
      className={cn(
        "relative isolate z-30 inline-flex shrink-0 items-center justify-center overflow-visible",
        props.className,
      )}
      style={accentStyle}
      data-provider-accent-color={props.accentColor}
      data-provider-icon={normalizedIcon}
    >
      {isAcpRegistry ? (
        <AcpRegistryAgentIcon
          // The search-tile radius would crop most of the glyph at these
          // inline sizes.
          className={cn("size-5 rounded-none bg-transparent", props.iconClassName)}
          fallbackClassName="size-full"
          icon={acpRegistryIconUrl}
        />
      ) : Icon ? (
        <Icon className={cn("size-5 shrink-0", props.iconClassName)} aria-hidden />
      ) : (
        <span
          className={cn(
            "inline-flex size-5 items-center justify-center rounded-md bg-muted text-3xs font-semibold leading-none text-foreground",
            props.iconClassName,
          )}
        >
          {providerInstanceInitials(props.displayName)}
        </span>
      )}
      {props.statusDotClassName ? (
        <span
          className={cn(
            "pointer-events-none absolute -left-0.5 -top-0.5 z-10 size-2 rounded-full",
            props.statusDotClassName,
          )}
          style={{ boxShadow: `0 0 0 2px ${indicatorBackground}` }}
          aria-hidden
        />
      ) : null}
      {props.showBadge ? (
        <span
          className={cn(
            "pointer-events-none absolute right-0 bottom-0 z-10 flex h-3.5 min-w-3.5 items-center justify-center rounded-full border px-0.5 text-4xs font-semibold leading-none shadow-sm",
            props.accentColor
              ? "bg-(--provider-accent) text-white"
              : "bg-card text-muted-foreground",
            props.badgeClassName,
          )}
          style={{ borderColor: indicatorBackground }}
          aria-hidden
        >
          {badgeContent === "initials" ? providerInstanceInitials(props.displayName) : null}
        </span>
      ) : null}
    </span>
  );
});
