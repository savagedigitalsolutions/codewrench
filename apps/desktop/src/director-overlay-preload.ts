import type { DesktopDirectorOverlayState, DirectorCallAction } from "@t3tools/contracts";
import { ipcRenderer } from "electron";
import { DIRECTOR_ACTION_CHANNEL, DIRECTOR_OVERLAY_CHANNEL } from "./ipc/channels.ts";
import { fasterOrb } from "./voice/fasterOrb.ts";

import directorOrb from "../../mobile/assets/director/director-sky-compact.webp";
import directorStill from "../../mobile/assets/director/director-sky-still.webp";

const labels = {
  listening: "Listening",
  hearing: "Hearing You",
  transcribing: "Thinking",
  working: "Thinking",
  speaking: "Speaking",
} satisfies Record<DesktopDirectorOverlayState["phase"], string>;

// This isolated page gets no desktop bridge. The main process binds every action to its call.
window.addEventListener("DOMContentLoaded", () => {
  const send = (
    action: DirectorCallAction | "ready" | "expand" | "collapse" | "pass" | "capture",
  ) => ipcRenderer.send(DIRECTOR_ACTION_CHANNEL, action);
  const orb = document.querySelector<HTMLButtonElement>("#orb")!;
  const status = document.querySelector<HTMLButtonElement>("#status")!;
  const mic = document.querySelector<HTMLButtonElement>("#mic")!;
  const draft = document.querySelector<HTMLInputElement>("#draft")!;
  const submit = document.querySelector<HTMLButtonElement>("#send")!;
  const notice = document.querySelector("aside")!;
  const layer = (name: string) => {
    const image = new Image();
    image.alt = "";
    image.draggable = false;
    image.dataset.layer = name;
    orb.append(image);
    return image;
  };
  const artwork = layer("normal");
  // The orb keeps its size. Only this faster copy shows while the Director thinks.
  const fast = layer("fast");
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  let failed = false;
  const fasterCopy = () => {
    try {
      return fasterOrb(directorOrb, 2.5);
    } catch {
      // The window matters more than the speed of the orb.
      return directorOrb;
    }
  };
  const updateArtwork = () => {
    const still = reducedMotion.matches || failed;
    artwork.src = still ? directorStill : directorOrb;
    fast.src = still ? directorStill : fasterCopy();
  };
  artwork.addEventListener("error", () => {
    if (failed || reducedMotion.matches) return;
    failed = true;
    updateArtwork();
  });
  reducedMotion.addEventListener("change", updateArtwork);
  updateArtwork();
  orb.addEventListener("click", () => send(draft.hidden ? "expand" : "collapse"));
  status.addEventListener("click", () => send("expand"));
  mic.addEventListener("click", () => send({ _tag: "mute", muted: mic.dataset.muted !== "true" }));
  document.getElementById("stop")!.addEventListener("click", () => send({ _tag: "end" }));
  let passing = false;
  document.addEventListener("mousemove", (event) => {
    const pass = !(event.target instanceof Element && event.target.closest("#orb,form,aside"));
    if (pass === passing || event.buttons) return;
    passing = pass;
    send(pass ? "pass" : "capture");
  });
  draft.addEventListener("input", () => {
    submit.hidden = !draft.value.trim();
  });
  document.querySelector("form")!.addEventListener("submit", (event) => {
    event.preventDefault();
    const text = draft.value.trim();
    if (!text || draft.hidden || draft.readOnly) return;
    draft.readOnly = true;
    send({ _tag: "message", text });
  });
  ipcRenderer.on(DIRECTOR_ACTION_CHANNEL, (_event, forwarded: boolean) => {
    draft.readOnly = false;
    if (forwarded) {
      draft.value = "";
      submit.hidden = true;
    }
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !event.isComposing) send("collapse");
  });
  ipcRenderer.on(
    DIRECTOR_OVERLAY_CHANNEL,
    (_event, state: DesktopDirectorOverlayState, editing: boolean) => {
      const wasHidden = draft.hidden;
      const { problem } = state;
      document.body.dataset.phase = problem ? "problem" : state.phase;
      document.body.dataset.muted = mic.dataset.muted = String(state.muted);
      document.body.dataset.editing = String(editing);
      mic.title = state.muted ? "Unmute" : "Mute";
      mic.setAttribute("aria-label", mic.title);
      mic.hidden = state.textOnly === true;
      status.textContent = problem
        ? problem.title
        : state.textOnly && state.phase === "listening"
          ? "Text Only"
          : state.muted && state.phase === "listening"
            ? "Muted"
            : labels[state.phase];
      status.hidden = editing;
      draft.hidden = !editing;
      draft.placeholder = state.muted ? "Type to Director" : "Talk or Type";
      submit.hidden = !editing || !draft.value.trim();
      notice.hidden = !problem && !state.awaitingConfirmation;
      notice.textContent = problem ? problem.text : "Waiting for Your Confirmation";
      orb.title = editing ? "Collapse" : "Type to Director";
      orb.setAttribute("aria-label", orb.title);
      if (editing && wasHidden) draft.focus();
    },
  );
  send("ready");
});
