import type {
  DesktopSnapShotState,
  DesktopVoiceKeyStatus,
  SnapShotKeyChord,
  VoiceKey,
  VoiceKeyMode,
} from "@t3tools/contracts";
import { CheckIcon, ArrowUpRightIcon } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { formatShortcutLabel } from "../../keybindings";
import { MacAccessibilityIcon, MacScreenRecordingIcon } from "../Icons";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogTrigger,
  DialogPopup,
  DialogTitle,
  DialogDescription,
  DialogClose,
} from "../ui/dialog";
import { MacKeyboard } from "./MacKeyboard";
import { VOICE_KEY_LABELS, globeKeyWarning } from "./VoiceKeySettings.logic";

interface VoiceProps {
  voiceKey: VoiceKey;
  mode: VoiceKeyMode;
  shortcut: SnapShotKeyChord;
  status: DesktopVoiceKeyStatus | null;
}

const permissions = [
  {
    id: "accessibility",
    title: "Accessibility",
    description: "Lets agents click and type when you approve a task.",
    icon: MacAccessibilityIcon,
    action: "allow-accessibility",
  },
  {
    id: "screenRecording",
    title: "Screen Recording",
    description: "Lets agents see the screen during a task.",
    icon: MacScreenRecordingIcon,
    action: "allow-screen-recording",
  },
] as const;
type Permission = (typeof permissions)[number];

function focusTitle(title: HTMLElement | null) {
  title?.focus();
}

function MacAccess({ onNext }: { onNext: () => void }) {
  const [access, setAccess] = useState<DesktopSnapShotState["macPermissions"] | null>(null);
  const [handoff, setHandoff] = useState<Permission | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const request = useRef(0);
  const refresh = useCallback(async () => {
    const id = ++request.current;
    try {
      const state = await window.desktopBridge?.getSnapShotState?.();
      if (id !== request.current) return;
      setAccess(state?.macPermissions);
      setFailed(false);
      if (state?.macPermissions)
        setHandoff((current) => (current && state.macPermissions?.[current.id] ? null : current));
    } catch {
      if (id === request.current) setAccess(undefined);
    }
  }, []);
  useEffect(() => {
    queueMicrotask(() => void refresh());
    window.addEventListener("focus", refresh);
    return () => {
      request.current++;
      window.removeEventListener("focus", refresh);
    };
  }, [refresh]);
  async function open(item: Permission) {
    const setup = window.desktopBridge?.setupSnapShot;
    if (!setup || busy) return;
    setBusy(true);
    setFailed(false);
    setHandoff(item);
    try {
      await setup(item.action);
      await refresh();
    } catch {
      setFailed(true);
      setHandoff(null);
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <DialogTitle tabIndex={-1} ref={focusTitle}>
        Mac Control
      </DialogTitle>
      <DialogDescription>
        Mac control is optional. You can skip to your voice key or keep typing in chat.
      </DialogDescription>
      <div className="space-y-3" aria-live="polite">
        {access ? (
          permissions.map((item) => {
            const selected = handoff?.id === item.id;
            return (
              <div
                key={item.id}
                className="rounded-xl border"
                data-mac-handoff={selected ? "" : undefined}
              >
                <div className="flex items-center gap-3 rounded-xl p-3">
                  <item.icon className="size-9 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium">{item.title}</p>
                    <p data-mac-detail="" className="text-sm">
                      {item.description}
                    </p>
                  </div>
                  {access[item.id] ? (
                    <span className="flex items-center gap-1 text-sm text-success">
                      <CheckIcon className="size-4" />
                      Allowed
                    </span>
                  ) : (
                    <Button
                      variant="outline"
                      disabled={busy}
                      aria-label={`Open ${item.title} Settings`}
                      onClick={() => void open(item)}
                    >
                      Open <ArrowUpRightIcon />
                    </Button>
                  )}
                </div>
              </div>
            );
          })
        ) : (
          <p className="text-sm">
            {access === null
              ? "Checking permissions…"
              : "Couldn’t check Mac permissions. Try again in the Mac app."}
          </p>
        )}
        <div className="min-h-25 text-sm sm:min-h-15" data-mac-detail="">
          {failed ? (
            <p role="alert">
              Couldn’t open System Settings. Open Privacy &amp; Security on your Mac and select the
              permission there.
            </p>
          ) : handoff ? (
            <p>
              Turn on CodeWrench in {handoff.title}. If it’s missing, drag it from the helper or use
              + to add it from Applications. Reopen the app if prompted.
            </p>
          ) : !access ? null : access.accessibility && access.screenRecording ? (
            <p>
              Both permissions are allowed. This check doesn’t test screen capture or start a
              control session.
            </p>
          ) : (
            <p>
              Open a permission to review it in System Settings. Only you can turn it on. CodeWrench
              checks again when you return.
            </p>
          )}
        </div>
      </div>
      <div className="flex flex-wrap justify-between">
        <Button variant="ghost" disabled={busy} onClick={() => void refresh()}>
          Check Again
        </Button>
        <Button onClick={onNext}>View Voice Key</Button>
      </div>
    </>
  );
}

function VoiceGuide({ voiceKey, mode, shortcut, status }: VoiceProps) {
  const custom = voiceKey === "shortcut";
  const label = custom ? formatShortcutLabel(shortcut) : VOICE_KEY_LABELS[voiceKey];
  const warning = globeKeyWarning(voiceKey, status?.globeKeyAction);
  return (
    <>
      <MacKeyboard voiceKey={voiceKey} shortcut={shortcut} />
      <div className="space-y-3 px-6 text-center">
        <DialogTitle tabIndex={-1} ref={focusTitle}>
          {voiceKey === "off" ? "Voice Key Off" : <>Voice Key · {label}</>}
        </DialogTitle>
        <DialogDescription>
          {voiceKey === "off"
            ? "Choose a voice key in Voice Input to use dictation from other apps."
            : !status
              ? "Key status unconfirmed. Check Voice Input in Settings."
              : !status.active
                ? "This key is unavailable. Choose another key in Voice Input."
                : custom
                  ? "Press once to start listening and again to finish."
                  : mode === "hold"
                    ? "Hold to speak. Release to finish."
                    : "Tap to start and tap again to finish, or hold while you speak."}
        </DialogDescription>
        {warning ? <p className="text-sm">{warning}</p> : null}
        <p className="text-pretty text-sm">
          The voice key dictates into an open draft here. From another app, it starts a new thread.
          Director calls are separate.
        </p>
      </div>
    </>
  );
}

export function MacSetup(props: VoiceProps) {
  const [voice, setVoice] = useState(false);
  return (
    <Dialog
      onOpenChange={(open) => {
        if (open) setVoice(false);
      }}
    >
      <DialogTrigger render={<Button variant="outline" />}>View Setup</DialogTrigger>
      <DialogPopup
        data-mac-setup=""
        bottomStickOnMobile={false}
        showCloseButton={!voice}
        className="overflow-y-auto"
      >
        {voice ? (
          <div className="space-y-6">
            <VoiceGuide {...props} />
            <div className="flex justify-between px-6 pb-6">
              <Button variant="ghost" onClick={() => setVoice(false)}>
                Back
              </Button>
              <DialogClose render={<Button variant="glass" size="lg" />}>
                <CheckIcon aria-hidden="true" strokeWidth={2.25} />
                Done
              </DialogClose>
            </div>
          </div>
        ) : (
          <div className="space-y-5 p-5 sm:p-6">
            <MacAccess onNext={() => setVoice(true)} />
          </div>
        )}
      </DialogPopup>
    </Dialog>
  );
}
