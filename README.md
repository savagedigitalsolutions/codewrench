# CodeWrench

CodeWrench is a free AI coding workspace from Savage Digital Solutions. It puts the coding agents you already use (Claude Code, Codex, Cursor, Grok Build, OpenCode, Antigravity, Pi, and other ACP agents) in one window, runs tasks side by side in separate Git worktrees, and adds terminals, Git, pull requests, and browser preview so you can review work before it ships.

CodeWrench is free to use with no software subscription fee. You bring your own AI accounts, and your connected AI, voice, publishing, and external media services are billed separately by those providers. Desktop installers are available for Mac (Apple silicon) and Windows 10 or 11 (64-bit). Intel Macs and Linux do not have an installer yet.

[Download CodeWrench](https://savagesolutions.io/codewrench/download) | [Product Page](https://savagesolutions.io/codewrench) | [Interactive Demo (Simulated)](https://savagesolutions.io/codewrench#demo) | [MIT License](./LICENSE)

![CodeWrench workspace showing parallel agents and Launch Team](./docs/assets/codewrench-workspace.webp)

CodeWrench is built on the open-source [T3 Code](https://github.com/pingdotgg/t3code) project (MIT License, Copyright T3 Tools Inc.), adding a Code tab of CLI terminal panes, automatic model routing, managed skills, voice input, and more. Ryan Mayiras, who makes CodeWrench, uses it daily.

## What CodeWrench Does

### Every Coding Agent in One Window

- **Bring Your Own AI Accounts:** Run Claude Code, Codex, Cursor, Grok Build, OpenCode, Antigravity (Google sign-in inside CodeWrench), Pi, and other agents through ACP in one window. Add multiple accounts of the same provider and choose the provider, account, and model per task.
- **Switch Providers Mid-Task and Track Usage:** Hand a conversation to a different provider with earlier context summarized, control approval rules with permission modes, and view combined token use, cache savings, and estimated API-equivalent cost on one Usage page (estimates are not your subscription bill).
- **Auto-Pilot and Managed Skills:** Use Auto-Pilot to choose the model and effort for new threads, set a daily limit for paid models, and move a thread when a plan hits a limit. Manage skills and skill packs per machine and attach them only to tasks that need them.

### Parallel Work Without Overwriting Files

- **Isolated Git Worktrees:** Run independent tasks in their own branches and Git worktrees so agents do not overwrite each other's files.
- **Launch Team:** Start up to six agents at once with roles (such as builder and reviewer) and a shared or per-agent brief. A closed pane's worktree with uncommitted changes is never removed.
- **Code Tab and Live Terminals:** Run up to twelve live coding CLI and shell panes per workspace. Sessions keep running across tab switches and reloads, keeping up to 5,000 lines and 8 MiB of history per terminal on the server.
- **Dashboard, Layouts, and Tasks:** Track every pane by status (`Working`, `Needs You`, `Idle`, `Running`, or `Back At Shell`) on a Dashboard that puts panes waiting on you first. Includes Broadcast, saved Layouts, workspace Notes, and a local Tasks board.

### Review and Preview Before Shipping

- **Git and Pull Requests:** Inspect diffs, commit changes, and open or review pull requests across GitHub, GitLab, Forgejo, Gitea, Bitbucket, and Azure DevOps (supported actions depend on the host).
- **Built-In Browser Preview:** Keep a browser beside the conversation so you and your agents can navigate, inspect elements, take screenshots, record interactions, and copy cookies from another desktop browser in a one-time import.
- **Mobile Emulators and SnapShots:** Watch and control an iOS Simulator (needs a Mac with Xcode) or Android Emulator (needs the Android SDK) beside a thread. Optional desktop SnapShots capture the active window and attach it to a draft (off by default; works on macOS, Windows, and Linux with Wayland; X11 is not supported).

### Voice, Remote Access, and Background Workflows

- **Voice Dictation and Live Talk:** Dictate into the composer on desktop before sending (on Mac, Apple's on-device speech is the default so audio stays on the computer; Whisper dictation with `whisper-cpp` and `ffmpeg` is optional). Connect your own ElevenLabs or OpenAI voice key for live Talk conversations (billed by the voice provider; phone calls and native mobile voice controls are not included yet).
- **Remote Access and Model Sharing:** Connect another browser or computer to a running CodeWrench host via LAN, Tailscale, CodeWrench Connect, or SSH. Share a Claude provider pointed at your own model endpoint by share code or email invite (subscription logins cannot be shared).
- **Standing Agents and Schedules:** Configure agent profiles, standing goals, and recurring tasks on a Schedules list showing next run, last run, and last result, with pause, resume, and Run Now controls.
- **Campaigns and Media Editing:** Organize social-post drafts per client and campaign on an approval board where only an administrator can approve or publish (publishing is off until configured and switched on; approved posts can be exported). Agents with configured tools and `ffmpeg` can also generate or edit media into new files without modifying originals.

## Pricing and Separate Costs

CodeWrench is free to use. There is no software subscription fee, and anyone can sign up for a CodeWrench account.

CodeWrench does not include an AI subscription, model access, or credits (the only exception is a model another person chooses to share with you). Your connected AI subscriptions, API usage, voice services, publishing services, and external media generation services are billed separately by those providers.

## Download and Install

Download the current desktop installers from [savagesolutions.io/codewrench/download](https://savagesolutions.io/codewrench/download) (no GitHub account required):

- **Mac (Apple Silicon, M1 or Newer):** [Download Mac Zip](https://savagesolutions.io/codewrench/download/mac) (about 150 MB). Signed by its developer, Ryan Mayiras, and notarized by Apple, whose automated check found no malicious software. macOS still asks once before it opens any app downloaded from the internet.
  1. Open the downloaded zip; macOS unpacks CodeWrench next to it.
  2. Drag CodeWrench into your Applications folder and open it.
  3. The first time, macOS asks whether you want to open an app downloaded from the internet. Choose **Open**.
- **Windows 10 or 11 (64-Bit):** [Download Windows Installer](https://github.com/support318/codewrench-downloads/releases/latest/download/CodeWrench-windows-x64.exe) (about 140 MB). The Windows build is new and is not yet code-signed, which is why Windows shows that screen. Expect rougher edges than on the Mac.
  1. Run the downloaded installer.
  2. Windows will show a blue "Windows protected your PC" screen. Select **More info**, then **Run anyway**.
  3. Finish the installer and open CodeWrench from the Start menu.
- **Intel Macs, Linux, and Mobile Apps:** Intel Macs and Linux do not have an installer yet, and there is no public phone app download.

### After You Install

1. Create a CodeWrench account or sign in. (First launch includes a setup flow that can be skipped.)
2. Connect an AI tool you already use, or accept a model someone shared with you. You can open CodeWrench first and configure providers afterwards.
3. Pick a project folder and send your first message.

## Before You Start and Known Limits

- **Requirements:** You need a supported computer, a CodeWrench account (for hosted sign-in), at least one supported AI coding agent installed and signed in on the machine running your agents (or a shared model), a project folder, Git installed, and source-hosting sign-in for pull requests. Parallel worktrees require a Git repository with at least one commit.
- **Review Before Merging:** Keep project work committed in Git and review agent changes before merging. Separate worktrees prevent simultaneous file overwrites, but they do not resolve merge conflicts or conflicting design choices.
- **Host Availability and Local State:** Remote access, standing agents, and schedules require the host computer to stay on and reachable. The Tasks board is saved on the device and only advances while the Code tab is open.
- **Simulated Web Demo:** The [Interactive Demo (Simulated)](https://savagesolutions.io/codewrench#demo) uses sample AI replies and simulated terminal commands; demo work stays in the browser tab.
- **Published Downloads vs. Source:** Published desktop installers can lag the latest source revision. Optional features (voice Talk, campaign publishing, image or video generation, device control, and desktop capture) require extra setup, permissions, or provider keys.

## Build From Source

CodeWrench is a TypeScript monorepo built with Vite+ (`vp`) and Node.js 24 (Rust is optional if you build the native resource monitor).

### 1. Install `vp`

macOS / Linux:

```bash
curl -fsSL https://vite.plus | bash
```

Windows (PowerShell):

```powershell
irm https://vite.plus/ps1 | iex
```

### 2. Clone and Run Locally

```bash
git clone https://github.com/savagedigitalsolutions/codewrench.git
cd codewrench
vp i
```

Start the server and web app locally without hosted account sign-in (`T3CODE_CLOUD=off`):

```bash
T3CODE_CLOUD=off vp run dev
```

Or start the Electron desktop client in development:

```bash
T3CODE_CLOUD=off vp run dev:desktop
```

Open the pairing URL printed by the dev runner to authenticate your local browser session. To build the desktop bundles, run `vp run build:desktop`. See [docs/operations/development.md](./docs/operations/development.md) for worktree state paths, testing, and remote development options.

## Privacy and Telemetry

Published builds configured with a PostHog key (`T3CODE_POSTHOG_KEY`) send product usage events (provider, model, effort, permission mode, turn result, duration, and token totals; not prompts, responses, or file contents) to PostHog. Source builds leave `T3CODE_POSTHOG_KEY` empty by default. The server operator can turn telemetry off by setting `T3CODE_TELEMETRY_ENABLED=false`:

macOS / Linux:

```bash
export T3CODE_TELEMETRY_ENABLED=false
```

Windows (PowerShell):

```powershell
$env:T3CODE_TELEMETRY_ENABLED="false"
```

See [docs/user/telemetry.md](./docs/user/telemetry.md) for the fields collected.

## Contributing, Security, and Support

- **Contributing:** Pull requests and bug reports are welcome. Read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a PR.
- **Security:** Do not open a public issue for security vulnerabilities. Follow [.github/SECURITY.md](./.github/SECURITY.md) or email `support@savagesolutions.io`.
- **Support and Links:** Visit [savagesolutions.io/codewrench](https://savagesolutions.io/codewrench), open a [GitHub Issue](https://github.com/savagedigitalsolutions/codewrench/issues), or contact Savage Digital Solutions at `support@savagesolutions.io`.

## License

CodeWrench is released under the [MIT License](./LICENSE).

- Copyright (c) 2026 T3 Tools Inc.
- Copyright (c) 2026 Savage Digital Solutions
