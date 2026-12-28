import type { HostElement } from "@t3tools/contracts";

import type { PlannerAction } from "./ComputerPlannerActions.ts";

/** Controls and answers the planner's tests are written with. */

export const control = (
  ref: string,
  name: string,
  more: Partial<Exclude<HostElement, { readonly secure: true }>> = {},
): HostElement => ({
  ref,
  role: "button",
  name,
  bounds: { x: 0, y: 0, width: 10, height: 10 },
  enabled: true,
  focused: false,
  actions: ["press"],
  ...more,
});
export const press = (ref: string): PlannerAction => ({ action: "press_element", ref });
