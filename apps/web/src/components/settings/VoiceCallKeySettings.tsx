import { useState } from "react";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  announceVoiceKeyChanged,
  useVoiceKeyStatus,
  voiceCommands,
} from "../../voice/voiceKeyStatus";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsRow } from "./settingsLayout";
import { searchableSetting } from "./settingsSearch";

const PROVIDERS = {
  gemini: "Gemini Live",
  elevenlabs: "ElevenLabs",
  openai: "OpenAI (GPT-Live)",
} as const;
type Provider = keyof typeof PROVIDERS;

/**
 * Local Voice (Kokoro GPU + Faster-Whisper) works automatically at $0 when running on the machine.
 * Optional cloud voice keys can also be saved here on the selected machine's server.
 */
export function VoiceCallKeySettings() {
  const { environment } = useSettingsScope();
  const environmentId = environment?.environmentId ?? null;
  const keys = useVoiceKeyStatus(environmentId);
  const configure = useAtomCommand(voiceCommands.configure, {
    reportFailure: false,
    reportDefect: false,
  });
  const [provider, setProvider] = useState<Provider>("gemini");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const saved = keys?.[provider] ?? false;
  const save = async (value: string) => {
    if (!environmentId) return;
    setBusy(true);
    setMessage("");
    const result = await configure({ environmentId, input: { apiKey: value, provider } });
    setBusy(false);
    setKey("");
    if (result._tag === "Failure") {
      setMessage("Could not save the key. An administrator must configure voice on this machine.");
      return;
    }
    setMessage(value ? "Saved." : "Removed.");
    announceVoiceKeyChanged();
  };
  return (
    <SettingsRow
      {...searchableSetting("voice-calls")}
      description={
        !environmentId
          ? "Connect to a machine to configure voice."
          : keys === null
            ? "Checking voice providers on this machine."
            : `${keys.local ? "Local Voice (Kokoro GPU + Faster-Whisper): active ($0, default). " : ""}${PROVIDERS[provider]}: ${saved ? "key saved" : "no key"}. Optional cloud voice providers may bill by usage. ${message}`
      }
      control={
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void save(key.trim());
          }}
        >
          <Select
            value={provider}
            onValueChange={(value) => {
              if (value === "gemini" || value === "elevenlabs" || value === "openai")
                setProvider(value);
              setMessage("");
            }}
          >
            <SelectTrigger size="sm" className="w-44" aria-label="Voice provider">
              <SelectValue>{PROVIDERS[provider]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {Object.entries(PROVIDERS).map(([value, label]) => (
                <SelectItem key={value} hideIndicator value={value}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
          <Input
            size="sm"
            className="w-48"
            type="password"
            autoComplete="off"
            aria-label={`${PROVIDERS[provider]} API key`}
            placeholder={saved ? "Replace key" : "API key"}
            value={key}
            disabled={busy || !environmentId}
            onChange={(event) => setKey(event.target.value)}
          />
          <Button type="submit" size="sm" disabled={busy || !key.trim() || !environmentId}>
            Save
          </Button>
          {saved && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void save("")}
            >
              Remove
            </Button>
          )}
        </form>
      }
    />
  );
}
