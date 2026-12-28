// Apart from desktop-test.mjs, which runs only in the guest, so that it can be tested anywhere.

/**
 * Puts the caret in the note that is already open, and says whether it did. Notes makes no second
 * note while an empty one is open; that one is as new, but Command-N leaves the caret out of it.
 * The helper may not say what a note holds: that it is empty is for the caller to check.
 */
export async function enterEmptyNote(t, { pid, appId }) {
  const { snapshot, elements } = await t.helper.ok({ op: "elements", pid, appId, max: 400 });
  const notes = elements.filter(({ role }) => role === "text_area");
  if (notes.length !== 1 || (notes[0].value ?? "").trim() !== "") return false;
  const { ref, role, name } = notes[0];
  const target = { pid, appId, snapshot, ref, expect: { role, name } };
  await t.helper.ok({ op: "act", ...target, action: "focus" });
  return true;
}

/**
 * Lets an app quit by itself, so that it keeps what was typed last: Notes ended by a signal loses
 * the text and keeps the note, empty. `ask` asks it to quit and gives how many of it still ran.
 * Says whether it is gone; one that a question holds open is left to the caller.
 */
export async function quitByItself(ask, wait, tries = 25) {
  for (let asked = 0; asked < tries; asked++) {
    if ((await ask()) === 0) return true;
    await wait(200);
  }
  return false;
}
