import { DesktopDirectorOverlayState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Electron from "electron";
import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import { DirectorOverlay } from "../../voice/DirectorOverlay.ts";
import * as Channels from "../channels.ts";
import * as DesktopIpc from "../DesktopIpc.ts";
import { trusted } from "./dictation.ts";

const directorOverlay = new DirectorOverlay();

export const setDirectorOverlay = DesktopIpc.makeIpcMethod({
  channel: Channels.DIRECTOR_OVERLAY_CHANNEL,
  payload: Schema.NullOr(DesktopDirectorOverlayState),
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.voice.directorOverlay")(function* (state, event) {
    yield* trusted(event);
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if ((environment.platform !== "darwin" && environment.platform !== "win32") || !event) return;
    const owner = Electron.webContents.fromId(event.sender.id);
    if (!owner || owner.isDestroyed()) return;
    const path = yield* Path.Path;
    directorOverlay.update(
      owner,
      path.join(environment.dirname, "director-overlay-preload.cjs"),
      state,
      environment.platform,
    );
  }),
});
