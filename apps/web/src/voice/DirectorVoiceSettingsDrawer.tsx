import { Volume2, X } from "lucide-react";
import {
  DIRECTOR_SPEECH_SPEEDS,
  DIRECTOR_VOICE_PRESETS,
  type DirectorVoicePrefs,
} from "./directorVoicePrefs";
import { NO_VOICE_KEY_MESSAGE } from "./voiceKeyStatus";

export type VoiceProviderId = "local" | "elevenlabs" | "openai" | "gemini";

export interface DirectorVoiceSettingsDrawerProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly voiceProvider: VoiceProviderId;
  readonly onSelectProvider: (provider: VoiceProviderId) => void;
  readonly prefs: DirectorVoicePrefs;
  readonly onChangeVoiceId: (voiceId: string) => void;
  readonly onChangeSpeechSpeed: (speed: number) => void;
  readonly onPreviewVoice?: (voiceId: string, speed: number) => void;
  readonly previewingVoiceId: string | null;
  /** Only during a call with sound: starts playback again when the browser held it back. */
  readonly onRestartSound?: (() => void) | undefined;
  readonly active: boolean;
  readonly busy: boolean;
  readonly configured: boolean | null;
  readonly toDirector: boolean;
  /** The provider picked to answer calls. Absent whenever a local model answers them. */
  readonly answeredBy?: string | undefined;
  readonly onChangeAnsweredBy?: (() => void) | undefined;
  readonly apiKey: string;
  readonly onChangeApiKey: (value: string) => void;
  readonly onSaveApiKey: (value: string) => void;
}

export function DirectorVoiceSettingsDrawer({
  open,
  onClose,
  voiceProvider,
  onSelectProvider,
  prefs,
  onChangeVoiceId,
  onChangeSpeechSpeed,
  onPreviewVoice,
  previewingVoiceId,
  onRestartSound,
  active,
  busy,
  configured,
  toDirector,
  answeredBy,
  onChangeAnsweredBy,
  apiKey,
  onChangeApiKey,
  onSaveApiKey,
}: DirectorVoiceSettingsDrawerProps) {
  if (!open) return null;

  return (
    <section data-voice-sheet="" data-voice-settings-drawer="" aria-label="Call Options">
      <div data-voice-sheet-head="">
        <strong>Call Options</strong>
        <button
          type="button"
          data-voice-icon-btn=""
          aria-label="Close Call Options"
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>

      {voiceProvider === "local" && (
        <>
          {/* The Director has one voice. A chat thread can still use another. */}
          {!toDirector && (
            <div data-voice-settings-group="">
              <span data-voice-settings-label="">Voice</span>
              <div data-voice-preset-grid="">
                {DIRECTOR_VOICE_PRESETS.map((preset) => {
                  const selected = prefs.voiceId === preset.id;
                  const previewing = previewingVoiceId === preset.id;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      data-voice-preset-pill=""
                      data-selected={selected ? "true" : "false"}
                      aria-pressed={selected}
                      onClick={() => {
                        onChangeVoiceId(preset.id);
                        onPreviewVoice?.(preset.id, prefs.speechSpeed);
                      }}
                    >
                      <span data-voice-preset-name="">{preset.label}</span>
                      <span data-voice-preset-vibe="">{preset.vibe}</span>
                      {previewing && <Volume2 size={11} aria-hidden />}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div data-voice-settings-group="">
            <span data-voice-settings-label="">Speaking Speed</span>
            <div data-voice-speed-row="">
              {DIRECTOR_SPEECH_SPEEDS.map((speed) => {
                const selected = Math.abs(prefs.speechSpeed - speed) < 0.01;
                return (
                  <button
                    key={speed}
                    type="button"
                    data-voice-speed-pill=""
                    data-selected={selected ? "true" : "false"}
                    aria-pressed={selected}
                    onClick={() => onChangeSpeechSpeed(speed)}
                  >
                    {speed}x
                  </button>
                );
              })}
            </div>
          </div>
        </>
      )}

      {answeredBy && (
        <div data-voice-settings-group="">
          <span data-voice-settings-label="">Answered By</span>
          <div data-voice-answered-by="">
            <span>{answeredBy}</span>
            <button type="button" data-voice-text-btn="" onClick={onChangeAnsweredBy}>
              Change
            </button>
          </div>
        </div>
      )}

      {!toDirector && (
        <div data-voice-settings-group="">
          <label htmlFor="voice-provider" data-voice-settings-label="">
            Voice Provider
          </label>
          <select
            id="voice-provider"
            value={voiceProvider}
            disabled={active || busy}
            onChange={(event) => onSelectProvider(event.target.value as VoiceProviderId)}
          >
            <option value="local">This Server’s Own Voice (Free)</option>
            <option value="gemini">Gemini Live (2.5 Flash Native Audio)</option>
            <option value="elevenlabs">ElevenLabs V4 Turbo</option>
            <option value="openai">GPT-Live-1</option>
          </select>
          <p data-voice-price="">
            {voiceProvider === "local"
              ? "Free. The sound of your call stays on this server."
              : voiceProvider === "elevenlabs"
                ? "V4 Turbo speech + Scribe realtime listening. Standard rates apply; audio sent to ElevenLabs."
                : voiceProvider === "gemini"
                  ? "Gemini 2.5 Flash Native Audio Live API · Audio sent to Google Gemini Live."
                  : "GPT-Live-1 · $0.05/min + agent usage · Audio sent to OpenAI."}
          </p>
        </div>
      )}

      {onRestartSound && (
        <button type="button" data-voice-text-btn="" onClick={onRestartSound}>
          No Sound? Restart It
        </button>
      )}

      {configured === false && voiceProvider === "local" && !toDirector && (
        <p role="alert" data-voice-alert="">
          Voice is not set up on this server. Choose another provider, or type instead.
        </p>
      )}
      {configured === false && voiceProvider !== "local" && toDirector && (
        <p role="alert" data-voice-alert="">
          {NO_VOICE_KEY_MESSAGE}
        </p>
      )}
      {configured === false && voiceProvider !== "local" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            onSaveApiKey(apiKey);
          }}
        >
          <label htmlFor="voice-api-key" data-voice-settings-label="">
            {voiceProvider === "elevenlabs"
              ? "ElevenLabs"
              : voiceProvider === "gemini"
                ? "Gemini"
                : "OpenAI"}{" "}
            API key
          </label>
          <input
            id="voice-api-key"
            type="password"
            autoComplete="off"
            value={apiKey}
            onChange={(e) => onChangeApiKey(e.target.value)}
            placeholder="Saved securely on this machine"
          />
          <button type="submit" disabled={busy || !apiKey.trim()}>
            Connect Voice
          </button>
        </form>
      )}
      {configured && !active && voiceProvider !== "local" && (
        <button
          type="button"
          data-voice-secondary-btn=""
          disabled={busy}
          onClick={() => onSaveApiKey("")}
        >
          Disconnect Voice Key
        </button>
      )}
    </section>
  );
}
