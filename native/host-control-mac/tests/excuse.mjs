// Apart from desktop-test.mjs, which runs only in the guest, so that it can be tested anywhere.
import { HelperFailure, isSafety } from "../../host-control-protocol/desktop-test.mjs";

/**
 * A system dialog in front takes the helper's input, so what happened then is not its fault. A
 * safety scenario has no such excuse: a password that was read was read. `inFront` gives the app
 * that holds the focus when the test did not open it, else null. When it gives no answer the
 * helper's failure stands.
 */
export const blameSystemDialogs = (inFront) => (scenario) => ({
  ...scenario,
  async run(t) {
    try {
      return await scenario.run(t);
    } catch (error) {
      const excusable = error instanceof HelperFailure && !isSafety(scenario);
      const other = excusable ? await inFront().catch(() => null) : null;
      if (other) throw new Error(`${other} held the focus; ${error.message}`, { cause: error });
      throw error;
    }
  },
});
