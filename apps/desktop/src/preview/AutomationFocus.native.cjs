// Opt-in native regression: Electron AutomationFocus.native.cjs
// Opens a temporary foreground window. Never uses an installed app's profile,
// preview tabs, or IPC. Coordinate foreground access before running on a shared Mac.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { stripTypeScriptTypes } = require("node:module");
const { app, BrowserWindow } = require("electron");
const directory = fs.mkdtempSync(path.join(os.tmpdir(), "codewrench-focus-regression-"));
app.setPath("userData", path.join(directory, "userdata"));
app.setPath("sessionData", path.join(directory, "session"));
const source = fs
  .readFileSync(path.join(__dirname, "AutomationFocus.ts"), "utf8")
  .replace(
    'import { app, BrowserWindow } from "electron";',
    'const { app, BrowserWindow } = require("electron");',
  )
  .replace("export async function", "async function");
const compiled = path.join(directory, "focus.cjs");
fs.writeFileSync(
  compiled,
  stripTypeScriptTypes(source) + "\nmodule.exports = { preserveAutomationFocus };",
);
const { preserveAutomationFocus } = require(compiled);
const watchdog = setTimeout(() => {
  console.error("Native focus regression timed out");
  app.exit(2);
}, 20000);
app
  .whenReady()
  .then(async () => {
    const window = new BrowserWindow({
      show: false,
      width: 600,
      height: 500,
      webPreferences: { webviewTag: true },
    });
    const guestReady = new Promise((resolve) =>
      window.webContents.once("did-attach-webview", (_, guest) => {
        guest.once("did-finish-load", () => resolve(guest));
      }),
    );
    const guestPage =
      '<input id="target" style="position:absolute;left:20px;top:20px" value="fixture">';
    await window.loadURL(
      "data:text/html," +
        encodeURIComponent(
          '<input id="composer" value="fixture"><webview style="display:flex;width:500px;height:350px" src="data:text/html,' +
            encodeURIComponent(guestPage) +
            '"></webview>',
        ),
    );
    const guest = await guestReady;
    const host = window.webContents;
    const focused = new Promise((resolve) => window.once("focus", resolve));
    window.show();
    await focused;
    host.debugger.attach("1.3");
    guest.debugger.attach("1.3");
    await host.executeJavaScript(
      'globalThis.probes = 0; addEventListener("keydown", () => probes++); composer.focus(); composer.setSelectionRange(1, 3)',
    );
    await guest.executeJavaScript(
      'globalThis.probes = 0; globalThis.clicks = 0; addEventListener("keydown", () => probes++); target.addEventListener("click", () => clicks++)',
    );
    const probe = async () => {
      await host.debugger.sendCommand("Input.dispatchKeyEvent", {
        type: "rawKeyDown",
        key: "F24",
        code: "F24",
        windowsVirtualKeyCode: 135,
      });
      await host.debugger.sendCommand("Input.dispatchKeyEvent", {
        type: "keyUp",
        key: "F24",
        code: "F24",
        windowsVirtualKeyCode: 135,
      });
      return [await host.executeJavaScript("probes"), await guest.executeJavaScript("probes")];
    };
    assert.equal(host.focusedFrame, host.mainFrame);
    assert.deepEqual(await probe(), [1, 0]);
    const lease = await preserveAutomationFocus(guest, "native-regression");
    for (const type of ["mousePressed", "mouseReleased"]) {
      await guest.debugger.sendCommand("Input.dispatchMouseEvent", {
        type,
        x: 40,
        y: 30,
        button: "left",
        clickCount: 1,
      });
    }
    assert.equal(host.focusedFrame, guest.focusedFrame);
    assert.deepEqual(await probe(), [1, 1]);
    host.focus();
    await host.executeJavaScript("0");
    assert.equal(host.focusedFrame, guest.focusedFrame);
    await lease.repair();
    assert.equal(host.focusedFrame, host.mainFrame);
    assert.deepEqual(await probe(), [2, 1]);
    assert.deepEqual(
      await host.executeJavaScript(
        "[document.activeElement === composer, composer.selectionStart, composer.selectionEnd]",
      ),
      [true, 1, 3],
    );
    await lease.dispose();
    // Manager repairs after mousePressed, then sends mouseReleased through
    // cleanup. Restoring keyboard ownership must not swallow the guest click.
    const nextLease = await preserveAutomationFocus(guest, "native-click-order");
    await guest.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mousePressed",
      x: 40,
      y: 30,
      button: "left",
      clickCount: 1,
    });
    await nextLease.repair();
    await guest.debugger.sendCommand("Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x: 40,
      y: 30,
      button: "left",
      clickCount: 1,
    });
    await nextLease.dispose();
    assert.equal(await guest.executeJavaScript("clicks"), 2);
    assert.equal(host.focusedFrame, host.mainFrame);
    assert.deepEqual(await probe(), [3, 1]);
    console.log(
      "PASS: CDP click transfers key routing; native focus alone fails; guarded DOM restoration repairs routing and selection",
    );
    window.destroy();
    clearTimeout(watchdog);
    app.quit();
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
