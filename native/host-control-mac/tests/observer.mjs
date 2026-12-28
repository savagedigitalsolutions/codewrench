// Asks desktop-oracle.swift, and finds out what still answers when it does not. Apart from
// desktop-test.mjs, which runs only in the guest, so that it can be tested anywhere.
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
import { ObserverTimeout } from "../../host-control-protocol/desktop-test.mjs";

class NoAnswer extends Error {}

/**
 * Runs a program and gives its output; `input` goes to its stdin. Never waits longer than `limitMs`,
 * not even for a program that cannot be ended.
 */
export const run = (file, args, { input = "", limitMs = 15_000 } = {}) =>
  new Promise((resolve, reject) => {
    const name = `${NodePath.basename(file)} ${args[0]}`;
    let said = "";
    const child = NodeChildProcess.execFile(file, args, (error, stdout) => {
      clearTimeout(timer);
      if (error) reject(new Error(`${name} failed`));
      else resolve(stdout);
    });
    const timer = setTimeout(() => {
      const step = said.match(/^at: (.+)$/gm)?.at(-1);
      reject(
        new NoAnswer(
          `${name} gave no answer in ${limitMs / 1_000} s${step ? `, last ${step}` : ""}`,
        ),
      );
      child.kill("SIGKILL");
      for (const stream of child.stdio) stream?.destroy();
      child.unref();
    }, limitMs);
    child.stderr.on("data", (data) => (said += data));
    child.stdin.on("error", () => {});
    child.stdin.end(input);
  });

/** Every question is a new process of the observer. */
export const observer =
  (path, limitMs) =>
  async (question, args = [], input = "") => {
    try {
      return JSON.parse(await run(path, [question, ...args.map(String)], { input, limitMs }));
    } catch (error) {
      throw error instanceof NoAnswer ? new ObserverTimeout(error.message) : error;
    }
  };

const PROGRAMS = {
  ps: "/bin/ps",
  lsappinfo: "/usr/bin/lsappinfo",
  screencapture: "/usr/sbin/screencapture",
};
const DIALOG_APPS = [
  "UserNotificationCenter",
  "SecurityAgent",
  "CoreServicesUIAgent",
  "universalAccessAuthWarn",
];

/**
 * Gives `diagnose(helper pid)`: what still answers after a question that hung. The two macOS
 * questions behind `find` go to new observer processes, and to Apple's own programs beside them.
 * Everything is asked at once and has `limitMs`. The lines name programs, never titles or contents.
 */
export const diagnoser =
  ({ oraclePath, picture, programs = PROGRAMS, limitMs = 5_000 }) =>
  async (helperPid) => {
    const ask = async (file, args) => {
      try {
        return { answer: await run(file, args, { limitMs }), said: "answered" };
      } catch (error) {
        const hung = error instanceof NoAnswer;
        return { hung, said: hung ? `no answer in ${limitMs / 1_000} s` : "could not be asked" };
      }
    };
    const [ps, apps, list, launchServices, capture] = await Promise.all([
      ask(programs.ps, ["-axo", "pid=,%cpu=,stat=,comm="]),
      ask(oraclePath, ["running-apps"]),
      ask(oraclePath, ["window-list"]),
      ask(programs.lsappinfo, ["front"]),
      ask(programs.screencapture, ["-x", "-t", "jpg", picture]),
    ]);
    const processes = [...(ps.answer ?? "").matchAll(/^ *(\d+) +([\d.]+) +(\S+) +(.+)$/gm)].map(
      ([, pid, cpu, state, command]) => ({ pid, cpu, state, name: NodePath.basename(command) }),
    );
    const describe = (found) => {
      if (ps.answer === undefined) return `not known, ps: ${ps.said}`;
      return found ? `running, ${found.cpu}% CPU, state ${found.state}` : "not running";
    };
    const dialogs = () => {
      if (list.answer !== undefined) {
        const open = DIALOG_APPS.filter((name) => JSON.parse(list.answer).includes(name));
        return open.length > 0 ? `open, from ${open.join(", ")}` : "none open";
      }
      const running = DIALOG_APPS.filter((name) => processes.some((found) => found.name === name));
      return `not known without the window list; its programs running: ${running.join(", ") || "none"}`;
    };
    const fresh = [apps, list];
    const conclusion = fresh.some(({ hung }) => hung)
      ? "a new observer process hangs as well, so it is macOS and not one stuck observer process"
      : fresh.every(({ answer }) => answer !== undefined)
        ? "a new observer process gets both answers, so the old process was stuck or macOS recovered"
        : "a new observer process could not be asked, so this does not tell";
    return [
      `helper: ${describe(processes.find(({ pid }) => pid === String(helperPid)))}`,
      `WindowServer: ${describe(processes.find(({ name }) => name === "WindowServer"))}`,
      `window list: new observer ${list.said}; screencapture ${capture.said}`,
      `running apps: new observer ${apps.said}; lsappinfo ${launchServices.said}`,
      `system dialog: ${dialogs()}`,
      `observer started again: ${conclusion}`,
    ];
  };
