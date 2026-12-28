import type { HostComputerAction } from "@t3tools/contracts";

const PRESS_WORDS = {
  press: "Press",
  focus: "Go to",
  show_menu: "Open the menu of",
  select: "Select",
  expand: "Open or close",
  scroll_into_view: "Scroll to",
} as const;

const at = (place: string | undefined) => (place?.startsWith("position ") ? "at" : "on");

/**
 * What the owner reads about an action nobody but its sender wanted to ask about. `name` is the
 * element, app or file as the screen or the disk has it, for an action that only carries its id.
 * `places` is where the pointer goes, in the order the action has them.
 */
export function stepWords(
  action: HostComputerAction,
  name = "",
  places: ReadonlyArray<string> = [],
): string {
  const it = name || "something without a name";
  const [place, end] = places;
  const here = place ? ` ${at(place)} ${place}` : "";
  switch (action._tag) {
    case "left_click":
      return `Click${here}${action.modifiers ? `, with ${action.modifiers} held` : ""}`;
    case "right_click":
      return `Right click${here}`;
    case "middle_click":
      return `Middle click${here}`;
    case "double_click":
      return `Double click${here}`;
    case "triple_click":
      return `Triple click${here}`;
    case "left_mouse_down":
      return `Hold the mouse button down${here}`;
    case "left_mouse_up":
      return `Let go of the mouse button${here}`;
    case "mouse_move":
      return `Move the pointer${here.replace(/^ (?:at|on) /u, " to ")}`;
    case "left_click_drag":
      return place && end ? `Drag from ${place} to ${end}` : "Drag from one place to another";
    case "scroll":
      return `Scroll ${action.direction}${here}`;
    case "type":
      return `Type: ${action.text}`;
    case "key":
      return `Press the keys ${action.combo}`;
    case "hold_key":
      return `Hold the keys ${action.combo}`;
    case "activate_app":
      return "Bring this app to the front";
    case "replace_focused_text":
      return `Replace the text with: ${action.text}`;
    case "undo_focused_edit":
      return "Undo the last edit";
    case "press_element":
      return `${PRESS_WORDS[action.how ?? "press"]} ${it}`;
    case "set_element_text":
      return `Write in ${it}: ${action.text}`;
    case "choose_menu":
      return `Choose ${action.path.join(" > ")}`;
    case "launch_app":
      return `Open ${it}`;
    case "open_target":
      return `Open ${name || action.target}`;
    case "focus_window":
      return "Bring this window to the front";
    case "move_file":
      return `Move ${action.from} to ${action.to}`;
    case "undo_last":
      return "Undo the last file move";
    default:
      return action._tag.replaceAll("_", " ");
  }
}
