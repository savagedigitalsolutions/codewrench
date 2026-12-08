import { useEffect, useId, useSyncExternalStore } from "react";
import { SquareIcon, Volume2Icon } from "lucide-react";
import { createPlanSpeechController } from "@t3tools/shared/planSpeech";
import { Button } from "../ui/button";

// Keep an utterance alive until its completion event, including long plans.
let utterance: SpeechSynthesisUtterance | null = null;
const reader = createPlanSpeechController({
  stop: () => {
    if (typeof window !== "undefined") window.speechSynthesis?.cancel();
    utterance = null;
  },
  speak: (text, callbacks) => {
    utterance = new SpeechSynthesisUtterance(text);
    const lang = document.documentElement.lang || navigator.language;
    const voices = window.speechSynthesis.getVoices();
    const voice =
      voices.find(
        (item) => item.localService && item.lang.startsWith(lang.split("-")[0] ?? lang),
      ) ?? voices.find((item) => item.localService);
    if (voice) utterance.voice = voice;
    utterance.lang = voice?.lang ?? lang;
    utterance.addEventListener("end", callbacks.onDone, { once: true });
    utterance.addEventListener(
      "error",
      (event) => callbacks.onError(new Error(`Could not read the plan (${event.error}).`)),
      { once: true },
    );
    window.speechSynthesis.speak(utterance);
  },
});

export function PlanSpeakButton({ markdown }: { readonly markdown: string }) {
  const ownerId = useId();
  const state = useSyncExternalStore(
    reader.subscribe,
    reader.getSnapshot,
    reader.getServerSnapshot,
  );
  const speaking = state.ownerId === ownerId && state.status === "speaking";
  const error = state.ownerId === ownerId ? state.error : null;
  const supported =
    typeof window !== "undefined" &&
    "speechSynthesis" in window &&
    typeof SpeechSynthesisUtterance !== "undefined";
  useEffect(() => {
    if (!markdown.trim()) return;
    return () => reader.stop(ownerId);
  }, [markdown, ownerId]);

  return (
    <div className="flex items-center gap-2">
      <Button
        variant="outline"
        size="xs"
        aria-label={speaking ? "Stop reading plan" : "Read plan aloud"}
        aria-pressed={speaking}
        disabled={!supported || !markdown.trim()}
        onClick={() => (speaking ? reader.stop(ownerId) : reader.start(ownerId, markdown))}
      >
        {speaking ? (
          <SquareIcon aria-hidden="true" className="size-3.5" />
        ) : (
          <Volume2Icon aria-hidden="true" className="size-3.5" />
        )}
        {speaking ? "Stop" : "Speak"}
      </Button>
      {!supported ? (
        <span className="text-xs text-muted-foreground">Speech unavailable</span>
      ) : null}
      {error ? (
        <span role="alert" className="text-xs text-destructive">
          {error}
        </span>
      ) : null}
    </div>
  );
}
