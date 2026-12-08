# Release Checklist

> For maintainers. Using T3 Code? See [docs/user](../user/).

This document covers the unified release workflow for stable and nightly desktop releases.

## What the workflow does

- Workflow: `.github/workflows/release.yml`
- Triggers:
  - manual `workflow_dispatch` with `channel=stable`, the normal way to ship stable. Stable
    and nightly dispatches must select `main`; preview may select any branch. The channel defaults
    to preview so an omitted selection cannot publish a stable release.
  - push tag matching `v*.*.*` for a stable release of an explicit commit
  - scheduled nightly check every 30 minutes
  - manual `workflow_dispatch` with `channel=nightly`
  - manual `workflow_dispatch` with `channel=preview`, the maintainers' test train. It exercises the whole release flow (build, sign, notarize, smoke, publish) for a commit that end users must never receive, which is how an unmerged branch or a risky change gets a real release run before it lands. It builds the triggering commit with nightly's versioning under the `preview` prerelease identifier (`0.0.41-preview.<date>.<run>`) and publishes a GitHub prerelease plus the npm packages under the `preview` dist-tag. Preview is not on the schedule, no default npm dist-tag points at it, its desktop builds carry no update feed, and no updater manifest (`latest*.yml`, `nightly*.yml`, blockmaps) is attached, so a stable or nightly install cannot be offered one. The only ways onto it are downloading the release by hand, `npx t3@preview`, `T3CODE_CHANNEL=preview` for the install scripts, or `t3 update --channel preview` from a terminal; each prints a warning, and the CLI asks for confirmation when the running build is not itself a preview. The release itself is named as a maintainer test build and its body is a warning rather than generated notes: a changelog of unmerged branch history is not a changelog, and nightly and stable notes are unaffected because each series resolves its previous tag within its own channel. The hosted web app, AUR, and Discord announcements are skipped. Keep it; it costs nothing when idle.
- A manual stable release builds the commit of the latest published nightly, not `main` HEAD.
  Nightly is the release candidate: verify the nightly, then promote it. Merges to `main` keep
  landing while you verify and never leak into the stable build.
  - The version defaults to the one the nightly previewed (`0.0.39-nightly.*` ships as `0.0.39`).
    Pass the `version` input to override it, for example for a minor bump.
  - The stable tag is created on the nightly's commit when the GitHub Release is published.
  - Pushing a `vX.Y.Z` tag by hand still works and builds exactly the tagged commit. Use it when
    the commit to ship is not the latest nightly, such as a cherry-picked fix on a release branch.
- Runs lint, typecheck, and tests alongside artifact builds. Publishing waits for every check.
- Reads the shared production T3 Connect relay URL and Clerk client configuration before packaging clients.
- Builds the platform-independent JS (server bundle, web client, Electron main) once in the `build_bundle` job and hands it to every platform job as the `js-bundle` artifact; the platform jobs only package it, so no runner rebuilds it.
- Builds six desktop artifacts in parallel for both channels, each as its own job (`desktop_<platform>_<arch>`, one call of `release-desktop.yml`) on hardware of its own architecture, gated only on the bundle. The Windows jobs embed the same-arch Linux CLI archive as the WSL runtime and wait for that artifact partway through, not for the whole Linux job:
  - macOS `arm64` DMG
  - macOS `x64` DMG
  - Linux `x64` and `arm64` AppImage and `.deb`, from one electron-builder run. The `.deb` updates in the app through electron-updater, which installs it with `dpkg`.
  - Windows `x64` and `arm64` NSIS installer
- Publishes one GitHub Release with all produced files.
  - Stable tags with a suffix after `X.Y.Z` (for example `1.2.3-alpha.1`) are published as GitHub prereleases.
  - Only plain stable `X.Y.Z` releases are marked as the repository's latest release.
  - Nightly runs are always GitHub prereleases and never marked latest.
  - Automatically generated release notes are pinned to the previous tag in the same channel, so stable compares to the previous stable tag and nightly compares to the previous nightly tag.
- Includes Electron auto-update metadata (for example `latest*.yml`, `nightly*.yml`, and `*.blockmap`) in release assets.
- Builds a self-contained CLI archive per platform (`t3-<version>-<platform>-<arch>.tar.gz`, `.zip` on Windows) in the same job as that target's desktop artifact and attaches them to the GitHub Release with a `SHA256SUMS` file, on every channel, for five targets: macOS arm64, Linux x64 and arm64, Windows x64 and arm64. Every archive is built, signed, and smoke-tested on hardware of its own architecture. There is no macOS x64 archive: Node single-executables are unsupported on x64 macOS (the SEA docs list macOS as arm64 only) and the binary segfaults on start; the x64 desktop app is Electron and unaffected.
  - The archive holds the server as a Node single-executable (`scripts/build-cli-archive.ts`), so unpacking it needs neither Node, npm, nor a compiler. It is the only form in which T3 Code manages a runtime: the desktop's SSH environments, the boot service, `t3 update`, and the install scripts all download and verify this archive against `SHA256SUMS`. The npm packages exist for people who run `npx t3` or `npm install -g t3` themselves and carry the same archive contents; nothing in the product installs from npm. The `curl | sh` installers are `scripts/install.sh` and `scripts/install.ps1`; the marketing site copies them into its `public/` at build time (`apps/marketing/scripts/stage-install-scripts.mjs`) and serves them at `t3.codes/install.sh` and `/install.ps1`.
  - The executable is built with a Node that supports `--build-sea` (`VP_NODE_VERSION=26.8.2`, kept in step with `SEA_NODE_VERSION` in `apps/server/vite.config.ts`), while the repo stays on `engines.node`.
  - macOS archives are signed with the Developer ID certificate and notarized when the Apple secrets are present (ad hoc otherwise, which still runs from `curl`/`tar` installs). Windows executables use the same Azure Trusted Signing setup as the installer. Every native addon in the macOS archive is signed too, since the hardened runtime refuses unsigned libraries.
  - Each archive is extracted and executed on its build runner (`scripts/smoke-cli-archive.ts`) before it is uploaded.
- Publishes the CLI to npm with OIDC trusted publishing from the same workflow file, as the same bytes the GitHub Release carries: `scripts/build-npm-platform-packages.ts` unpacks the five CLI archives into `@t3code/t3-<platform>-<arch>` packages (each with `os`/`cpu` set so npm installs only the matching one) and generates the `t3` launcher, whose `bin/t3.js` lists them as `optionalDependencies` and execs the installed executable. `npx t3` therefore needs Node only to run the launcher, never to run the server. `node apps/server/scripts/cli.ts publish` publishes the platform packages first and the launcher last, after a `--dry-run` pass over all of them so an auth or scope error fails before anything is live.
  - stable releases publish npm dist-tag `latest`
  - nightly releases publish npm dist-tag `nightly`
  - preview releases publish npm dist-tag `preview`, which nothing resolves unless asked for by name
  - one-time setup: the `@t3code` npm scope (org) must exist, and `t3` and each `@t3code/t3-<platform>-<arch>` package needs a trusted publisher registered for this workflow file (see below).
- Builds the hosted web app on Vercel while the desktop jobs run, and makes it live only after a release is published:
  - stable releases are aliased to the `latest` hosted app channel
  - nightly releases are aliased to the `nightly` hosted app channel
- Signing is optional and auto-detected per platform from secrets.

## Pull request macOS previews

Labeling a PR `preview:mac` publishes a signed, notarized Apple Silicon DMG with T3 Connect enabled
to the rolling `desktop-preview` prerelease, and works for fork PRs. The label is a one-shot request
for the commit it is applied to: the trusted workflow removes it once the build is in hand, and later
pushes do not build until a maintainer applies it again. Every signed preview is therefore a
per-commit maintainer decision, which matters because the result carries the Developer ID signature.
Vouching a contributor lets their labeled commits be signed; it is not a standing grant. The build is
split so the Developer ID certificate never shares a job with PR code:

- `.github/workflows/desktop-macos-preview.yml` runs on `pull_request` with no secrets and builds
  only the JS bundle from the PR (the same `js-bundle` artifact `release.yml` produces).
- `.github/workflows/desktop-macos-preview-publish.yml` runs on `workflow_run` from `main`. It
  refuses unless the PR is open, still labeled, its head is the built commit, and the author is a
  bot, a collaborator, or listed in `.github/VOUCHED.td` (read from the default branch, so a PR cannot vouch
  for itself). It then packages and signs the bundle through `release-desktop.yml` checked out at
  `main`, so packaging, native helpers, and the Electron/desktop dependencies come from `main`, not
  the PR. Only the version and the public T3 Connect identifiers in `.env.example` are read from the
  PR commit, as data, so the signed app's passkey entitlement matches the bundle. A PR that changes
  packaging must use the `channel=preview` release train above instead.

Before handing the bundle to the signing runner, the trusted workflow validates its ZIP entries
and accepts only regular files under `server/dist` and `desktop/dist-electron`, plus the directory
entries that lead to those roots. The artifact cannot
overwrite packaging code or installed dependencies. The bundle is copied into the app, never executed,
on the signing runner. The
`pull_request_target` cleanup job in the publish workflow removes the download when the PR closes, or
when the label is removed by hand before a build consumed it, and never checks out PR code.

## Required release credentials

Stable releases require these GitHub Actions secrets in addition to the platform and deployment
credentials documented below:

- `RELEASE_APP_ID`
- `RELEASE_APP_PRIVATE_KEY`

The finalize job uses them to commit and push aligned package versions to `main` as the Release App.
GitHub Release publication uses the repository-scoped workflow token so it has a rate-limit quota
independent from the shared Release App installation.

## T3 Connect relay deployment

The relay is a shared control plane versioned separately from client releases. Stable and nightly
client builds must point at the same relay so users see the same linked environments when switching
release channels.

`.github/workflows/deploy-relay.yml` deploys Alchemy stage `prod` on every push to `main`. The
release workflow reads the relay URL and Clerk client configuration from the existing `production`
GitHub Actions environment before building desktop, CLI, or hosted web artifacts.

The variables and secrets a relay deployment needs are listed once, in the
[relay README](../../infra/relay/README.md#deployment-ci). `RELAY_TUNNEL_CLEANUP_MODE` is one more
optional `production` variable: `off`, `dry-run`, or `enabled`, with missing and blank values
meaning `off`.

The relay Worker reads these variables and secrets when it is deployed. Alchemy does not redeploy the
Worker when only one of these values changes ([alchemy-run/alchemy#1831](https://github.com/alchemy-run/alchemy/issues/1831)),
so a push to `main` without relay code changes leaves the old value in place. After changing one, run
the **Deploy T3 Connect relay** workflow manually from `main` with **force** checked.

The account-scoped repository credentials are consumed by Alchemy while provisioning relay stages; they
are not bound into the relay Worker. Personal stages are never deployed by CI.
Production adopts the configured relay API and tunnel DNS zones as retained Cloudflare resources.
Personal stages reference the production-owned zones.

Developers deploy personal stages locally rather than through pull-request automation:

```sh
vp run --filter t3code-relay deploy -- --stage "$USER" --env-file .env.local
```

### Managed tunnel cleanup rollout

Keep `RELAY_TUNNEL_CLEANUP_MODE=off` for the first production deploy. That deploy applies the
nullable allocation migration and adds the recovery endpoints. Web and mobile clients need no
coordinated release. CLI and desktop server builds must reach users before cleanup is enabled,
because those builds register recovery and replace a deleted tunnel after wake.

1. Deploy the relay and migration with cleanup `off`.
2. Release the server build and confirm current hosts register recovery. Older hosts stay marked
   legacy and are never candidates.
3. Set `dry-run`, run a forced relay deploy, and read the sweep counters (`scanned`, `wouldDelete`,
   `skippedLegacy`, `skippedOrphan`, `failed`, `truncated`) across several sweeps. Each sweep records
   them, and the active `mode`, as `relay.managed_endpoint_reaper.*` attributes on its
   `relay.managed_endpoint_reaper.sweep` span in Axiom.
4. Run the disposable-host canary below.
5. Set `enabled` only after the canary recovers without a server restart.

The job runs every five minutes with a five-minute grace period for tunnels that lost their
connector, so a candidate is usually removed five to ten minutes after it goes down. Tunnels that
never connected wait an hour. One sweep attempts at most 100 deletions, so a backlog takes longer.
Changing `RELAY_TUNNEL_CLEANUP_MODE`, including turning cleanup off during an incident, needs a forced
relay deploy. Confirm the new `mode` on the next sweep span.

To roll back, set cleanup to `off` and run a forced relay deploy before downgrading any host. Keep the
recovery endpoints deployed while current server builds are in use. The nullable columns can stay.

### Disposable-host canary

This test has not been run against a real Cloudflare account. Run it against a disposable relay
stage, test Cloudflare account, disposable host, and disposable T3 home. Keep production cleanup at
`off` or `dry-run` until it passes. Do not stop a daily-use T3 server.

1. Deploy the disposable stage with cleanup `dry-run`. Link a first disposable environment through
   web or mobile settings and confirm its tunnel is healthy and recovery is registered.
2. Stop that host and restart the same T3 home on a different local port. Confirm the public
   hostname reaches the new port and sends nothing to the old one.
3. Link a second disposable environment with a server build that predates recovery registration.
   Capture its managed `cloudflared` child PID, confirm it belongs to that host, and pause only that
   child with `kill -STOP <legacy-pid>`. Wait until Cloudflare reports it down for over five minutes.
4. Capture the first environment's `cloudflared` child PID from its server logs, confirm ownership,
   and pause it with `kill -STOP <first-pid>`. Wait until Cloudflare reports it down for over five
   minutes.
5. Confirm dry-run counts the first tunnel in `wouldDelete` and the second in `skippedLegacy`.
6. Set cleanup `enabled` on the disposable stage and deploy it with `--force`. Confirm in the test
   Cloudflare account that the first tunnel is deleted and the legacy tunnel still exists.
7. Resume the first child with `kill -CONT <first-pid>`. Confirm the running server detects the
   repeated rejection, requests recovery, and becomes reachable at the same hostname without a
   restart.
8. Resume the legacy child with `kill -CONT <legacy-pid>` and confirm its tunnel reconnects.
9. Repeat with a physical sleep and wake cycle on a disposable laptop before broad rollout.

## Marketing site deployment

On nightly releases, the release workflow builds the same commit as a staged
production deployment of the marketing site's Vercel project while the desktop
jobs run, and promotes it with `vercel promote` after the release is published.
Stable releases do not deploy the marketing site because they can promote an
older nightly commit.

The job looks up the `t3code-marketing` project using the existing `VERCEL_TOKEN`
and `VERCEL_ORG_ID` secrets. It also respects the optional `VERCEL_TEAM_SLUG`
variable. The Vercel project's root directory must be `apps/marketing`.
Git deployments remain disabled in `apps/marketing/vercel.ts`.

## Hosted web app release deployment

The hosted app is intentionally not deployed by Vercel's Git integration. The
web project disables automatic Git deployments in `apps/web/vercel.ts` via
`git.deploymentEnabled: false`. `.github/workflows/release.yml` builds the web
app with Vercel CLI as a staged production deployment (`--skip-domain`) while
the desktop jobs run, and aliases the channel domains to it after the GitHub
Release succeeds.

Required GitHub Actions secrets:

- `VERCEL_TOKEN`
- `VERCEL_ORG_ID`
- `VERCEL_PROJECT_ID`

Optional GitHub Actions variables:

- `VERCEL_TEAM_SLUG`: overrides the Vercel CLI scope when the team slug is preferred over the `VERCEL_ORG_ID` secret.
- `T3CODE_WEB_ROUTER_URL`: defaults to `https://app.t3.codes`.
- `T3CODE_WEB_LATEST_DOMAIN`: defaults to `latest.app.t3.codes`.
- `T3CODE_WEB_NIGHTLY_DOMAIN`: defaults to `nightly.app.t3.codes`.

Required Vercel domains:

- `app.t3.codes`: the router domain users open, updated by stable releases.
- `latest.app.t3.codes`: channel alias updated by stable releases.
- `nightly.app.t3.codes`: channel alias updated by nightly releases.

The router domain uses `apps/web/vercel.ts` routes. Users opt into a channel by
visiting `/__t3code/channel?channel=latest` or
`/__t3code/channel?channel=nightly`; the router stores the
`t3code_web_channel` cookie and rewrites future requests on `app.t3.codes` to
the matching channel alias.

The release deploy job rewrites release package versions before upload so the
hosted app's About panel renders the release version. Stable deploys alias the
same deployment to both the `latest` channel and the router domain so the router
rules stay current. Nightly deploys only alias the `nightly` channel. The job
also passes `VITE_HOSTED_APP_CHANNEL=latest|nightly`, which renders the hosted
update track selector in the About panel. Changing the selector navigates
through `/__t3code/channel` on the router domain so the user's channel cookie is
updated before redirecting to the hosted app root.

One-time Vercel dashboard setup:

1. Confirm the web project root directory remains `apps/web`.
2. Add the three domains above to the web project.
3. Disable automatic Git deployments in the dashboard if desired; the committed
   `vercel.ts` setting is the source-of-truth, but disconnecting Git in the
   dashboard is also safe.
4. Run one stable release deployment, or manually alias the current stable
   deployment, so `app.t3.codes` points at a deployment containing the router
   rules in `apps/web/vercel.ts`. Future stable releases keep this alias current.

## Nightly builds

- Workflow: `.github/workflows/release.yml`
- Triggers:
  - scheduled check every 30 minutes
  - manual `workflow_dispatch` with `channel=nightly`
- Automatic nightlies require new commits and at least six hours since the last nightly was published, including manual nightlies.
- Manual nightlies bypass the time and change checks. Nightly runs remain serialized. Scheduled runs wait for an active nightly to finish, then check the publication gap before building.
- Runs the same desktop quality gates and artifact matrix as the tagged release flow.
- Publishes a GitHub prerelease only:
  - current tag format: `vX.Y.Z-nightly.YYYYMMDD.<run_number>`
  - `nightly-v...` is accepted only as a legacy previous-nightly tag
  - release name includes the short commit SHA
  - `make_latest` is always `false`
- Uses the next stable patch version as the nightly base. For example, `0.0.17` produces nightlies on `0.0.18-nightly.*`.
- Publishes Electron auto-update metadata to the dedicated `nightly` updater channel, so desktop users can opt into that track independently from stable.
- Publishes the CLI npm packages (`t3` and `@t3code/t3-<platform>-<arch>`) to the `nightly` npm dist-tag using the same nightly version.
- Does not commit version bumps back to `main`.

## Server self-update release invariant

Connected servers update to the client's exact version, not to an npm dist-tag. Every released
desktop or hosted client version must therefore have a matching `t3@<version>` package available on
npm before users can receive that client.

The workflow enforces this ordering:

1. `publish_cli` publishes the exact release version to npm, on every channel.
2. `release` depends on `publish_cli` before exposing desktop artifacts in GitHub Releases.
3. `deploy_web` depends on `release` before moving the hosted channel to the new client.
   `build_web` builds that client earlier with `vercel deploy --prod --skip-domain`, which
   leaves the custom domains alone but moves the project's own `*.vercel.app` production
   hostname. That hostname is behind Vercel SSO, so users only get the client through the
   custom domains.

Preserve these dependencies when changing the release graph. Publishing a client first would leave
the **Update server** action targeting a package version that does not exist yet.

For a release smoke test, confirm `npm view t3@<version> version` returns the expected version, then
connect the new client to a server on the previous version and verify that the update action
reconnects to the matching server. When the release adds database migrations, verify that the
remote update applies them and reconnects. A failed trial must restore the database snapshot and
restart the previous server. If the installed launcher does not support the target protocol,
verify that the update stops before restart and run `npx t3@<version> service update` once on the
server machine. Also test the manual or desktop-managed guidance when those environments are
available.

## Desktop auto-update notes

- Updater runtime: `apps/desktop/src/updates/DesktopUpdates.ts`.
- `electron-updater` adapter: `apps/desktop/src/electron/ElectronUpdater.ts`.
- `apps/desktop/src/main.ts` only wires the updater layers into the desktop runtime.
- Update UX:
  - Background checks run on startup delay + interval.
  - No automatic download or install.
  - The desktop UI shows a rocket update button when an update is available; click once to download, click again after download to restart/install.
- Provider: GitHub Releases (`provider: github`) configured at build time.
- Repository slug source:
  - `T3CODE_DESKTOP_UPDATE_REPOSITORY` (format `owner/repo`), if set.
  - otherwise `GITHUB_REPOSITORY` from GitHub Actions.
- Required release assets for updater:
  - platform installers (`.exe`, `.dmg`, `.AppImage`, `.deb`, plus macOS `.zip` for Squirrel.Mac update payloads)
  - channel metadata: `latest*.yml` for stable releases, `nightly*.yml` for nightly releases
  - `*.blockmap` files (used for differential downloads)
- macOS metadata note:
  - `electron-updater` reads `latest-mac.yml` on stable and `nightly-mac.yml` on nightly, for both Intel and Apple Silicon.
  - The workflow merges the per-arch mac manifests into one channel-specific mac manifest before publishing the GitHub Release.

### Windows payload topology and update validation

Windows packages the bundled server and only its runtime-external/native
dependency closure in `resources/server.asar`. Native modules and helper
executables declared as unpacked by that archive must be present at the matching
paths below `resources/server.asar.unpacked`. The Windows-native backend reads
the archive in place through Electron. Packaged Windows builds also ship
`resources/wsl-runtime.tar.gz` plus its SHA-256 sidecar: the Linux CLI archive
(`t3-<version>-linux-<arch>.tar.gz`, the same arch as the Windows host) built
by the Linux desktop job and handed to the Windows desktop build as
`--wsl-runtime`, copied in verbatim so WSL runs the exact bytes a Linux user
downloads. WSL verifies and extracts that archive
into `~/.t3/wsl-runtime/sha256-<archive-digest>` inside the selected distro,
then reuses it for later launches of the same update.

Windows keeps JavaScript and package metadata inside `app.asar` and unpacks only
native libraries and helper executables. Avoid enabling whole-package smart
unpacking: each loose file adds work to NSIS installation and counts against
the payload limit.

The artifact builder rejects a Windows package when any of these invariants
break:

- `resources/server.asar` is absent or does not contain the server entry.
- Any file marked unpacked in the ASAR header is absent from
  `resources/server.asar.unpacked`.
- On same-architecture Windows builds, the packaged primary cannot load the fff
  native library from inside `server.asar` through its `.unpacked` sibling.
- The isolated, extracted sidecar cannot load the server entry with plain Node.
- A Windows build given `--wsl-runtime` omits the WSL archive or SHA-256
  sidecar, or the sidecar digest does not match the emitted archive.
- The emitted WSL archive is not a Linux CLI release archive: it must unpack to
  a single `t3-<version>-linux-<arch>` directory holding `t3`, `client/`, and
  `node_modules/` with the Linux node-pty binary, and must not carry a loose
  server bundle (`bin.mjs`).
- The external Windows resource monitor is absent.
- The unpacked Windows application contains more than 80 files.

Cross-architecture Windows builds retain every structural and extracted-sidecar
check, but skip executing the target Electron binary. A same-architecture build
for each release target must exercise the primary native-load probe.

NSIS differential packaging remains enabled. A sidecar layout transition can
produce a larger one-time download; subsequent small releases retain their
blockmaps, with a 60 MB maximum for a representative sidecar-to-sidecar update.

## 0) npm OIDC trusted publishing setup (CLI)

The workflow runs `node scripts/build-npm-platform-packages.ts` on the downloaded CLI archives, then
`node apps/server/scripts/cli.ts publish --packages-dir npm-packages`, which runs `npm publish` on
each `@t3code/t3-<platform>-<arch>.tgz` and finally on `t3.tgz`, the launcher. The script publishes
tarballs it built itself rather than directories: `npm publish <dir>` strips `node_modules/` from the
tarball no matter what `files` says, and the executable loads its native addons from there. Seven
packages are published per release: `t3`, `@t3code/t3-darwin-arm64`, `@t3code/t3-darwin-x64`,
`@t3code/t3-linux-arm64`, `@t3code/t3-linux-x64`, `@t3code/t3-win32-arm64`,
`@t3code/t3-win32-x64`.

Checklist:

1. Confirm the npm org owns package `t3` and the `@t3code` scope exists on npm (create the org if
   it does not).
2. For `t3` and each `@t3code/t3-<platform>-<arch>` package, configure a Trusted Publisher in the
   npm package settings (a package that has never been published needs a first publish or a
   placeholder before the setting exists; the `--dry-run` step in `publish_cli` reports which
   names are still rejected):
   - Provider: GitHub Actions
   - Repository: this repo
   - Workflow file: `.github/workflows/release.yml`
   - Environment (if used): match your npm trusted publishing config
3. Ensure npm account and org policies allow trusted publishing for every package.
4. Create release tag `vX.Y.Z` and push; workflow will:
   - build and smoke-test the five CLI archives
   - build the npm packages from those archives
   - publish them with npm dist-tag `latest`
5. Nightly runs publish with npm dist-tag `nightly`; preview runs with `preview`.

## 1) Release validation and unsigned builds

There is no dry-run tag path. Pushing any accepted non-nightly tag, including
`v0.0.0-test.1`, classifies the run as the stable channel. It publishes `t3` with npm dist-tag
`latest`, creates a real GitHub Release, aliases the hosted app to `latest.app.t3.codes` and
`app.t3.codes`, and can commit a version bump to `main` in the finalize job. Do not push a test tag
to validate the workflow.

The workflow has no non-publishing `workflow_dispatch` mode. Use normal CI or local quality gates to
validate checks and builds without shipping. To exercise the complete release graph at lower stable
risk, manually dispatch `channel=nightly`; this still publishes a real nightly npm package, GitHub
prerelease, desktop updater release, hosted nightly alias, and marketing site, but it does not update stable app aliases or
commit a version bump to `main`. Only run it when a real nightly release is acceptable.

Manual `channel=stable` is also a real stable-channel release. Omitting signing secrets only makes
platform artifacts unsigned; it does not prevent publication.

## 2) Apple signing + notarization setup (macOS)

Required secrets used by the workflow:

- `CSC_LINK`
- `CSC_KEY_PASSWORD`
- `APPLE_API_KEY`
- `APPLE_API_KEY_ID`
- `APPLE_API_ISSUER`
- `MACOS_PROVISIONING_PROFILE` (base64-encoded provisioning profile with Associated Domains)

Required repository variables:

- `APPLE_TEAM_ID`

Optional repository variables:

- `CLERK_PASSKEY_RP_DOMAINS`: comma-separated RP-domain override. By default, the build derives the
  domain from the production Clerk publishable key.

Checklist:

1. Apple Developer account access:
   - Team has rights to create Developer ID certificates.
2. Create an explicit App ID for `com.t3tools.t3code` and enable Associated Domains.
3. Create a `Developer ID Application` certificate and a compatible provisioning profile for that
   App ID with Associated Domains enabled.
4. Export the certificate + private key as `.p12` from Keychain.
5. Base64-encode the `.p12` and store as `CSC_LINK`.
6. Base64-encode the provisioning profile and store it as `MACOS_PROVISIONING_PROFILE`.
7. Store the `.p12` export password as `CSC_KEY_PASSWORD`, and set `APPLE_TEAM_ID` to the
   10-character Apple Developer Team ID.
8. In App Store Connect, create an API key (Team key).
9. Add API key values:
   - `APPLE_API_KEY`: contents of the downloaded `.p8`
   - `APPLE_API_KEY_ID`: Key ID
   - `APPLE_API_ISSUER`: Issuer ID
10. Complete the Clerk Native API and AASA setup in [T3 Connect setup](./connect-setup.md#desktop-passkeys).
11. Re-run a tag release and confirm macOS artifacts are signed/notarized and contain the expected
    `com.apple.developer.associated-domains` entitlement.

Notes:

- `APPLE_API_KEY` is stored as raw key text in secrets.
- The workflow writes it to a temporary `AuthKey_<id>.p8` file at runtime.
- The workflow decodes `MACOS_PROVISIONING_PROFILE`, validates it with `security cms`, and passes it
  to the desktop packager.

## 3) Azure Trusted Signing setup (Windows)

Required secrets used by the workflow:

- `AZURE_TENANT_ID`
- `AZURE_CLIENT_ID`
- `AZURE_CLIENT_SECRET`
- `AZURE_TRUSTED_SIGNING_ENDPOINT`
- `AZURE_TRUSTED_SIGNING_ACCOUNT_NAME`
- `AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME`
- `AZURE_TRUSTED_SIGNING_PUBLISHER_NAME`

Checklist:

1. Create Azure Trusted Signing account and certificate profile.
2. Record ATS values:
   - Endpoint
   - Account name
   - Certificate profile name
   - Publisher name
3. Create/choose an Entra app registration (service principal).
4. Grant service principal permissions required by Trusted Signing.
5. Create a client secret for the service principal.
6. Add Azure secrets listed above in GitHub Actions secrets.
7. Re-run a tag release and confirm Windows installer is signed.

## 4) Ongoing release checklist

1. Pick the latest nightly and verify it: run the smoke test above against its artifacts and
   check the nightly channel for regressions.
2. Dispatch the Release workflow with `channel=stable`. Leave `version` empty unless the version
   should differ from the one the nightly previewed.
3. Confirm the `Resolve release commit` notice names the nightly tag and commit you verified. If a
   newer nightly published in between, the run builds that one instead.
4. Verify workflow steps:
   - preflight passes
   - release quality checks pass
   - `build_bundle` and all platform builds pass
   - `publish_cli` publishes the exact release version before the release job
   - release job uploads expected files
5. Smoke test downloaded artifacts.

## 5) Troubleshooting

- macOS build unsigned when expected signed:
  - Check all Apple secrets plus `APPLE_TEAM_ID` are populated and non-empty.
  - Confirm the provisioning profile belongs to `APPLE_TEAM_ID.com.t3tools.t3code` and includes
    Associated Domains.
- Windows build unsigned when expected signed:
  - Check all Azure ATS and auth secrets are populated and non-empty.
- Build fails with signing error:
  - Retry with secrets removed to confirm unsigned path still works.
  - Re-check certificate/profile names and tenant/client credentials.

## CodeWrench Public Mac Update Channel

CodeWrench (`com.savagedigital.workbench.preview`) has a separate opt-in generic feed.
It never inherits `GITHUB_REPOSITORY` or the upstream T3 release channel. Feed-enabled
builds check and download automatically. Since 2026-11-10 (Owner, "go") a downloaded update
also installs when the app quits (`autoInstallOnAppQuit`), on Windows and Mac: quitting
already stops every local run, so this interrupts nothing new, and devices no longer stay on
an old build because nobody pressed the button. Restart to update (the sidebar update button,
or the button in "This app is behind the server") installs at once and interrupts local runs,
so it still asks first. Downloads alone never install or stop anything.

The dedicated public repository is `support318/codewrench-mac-downloads`. Its generic
feed is `https://github.com/support318/codewrench-mac-downloads/releases/latest/download/`.
It is separate from Windows' `codewrench-downloads`: never publish Mac releases there.
The Mac update script defaults to this feed; ordinary preview builds remain opt-in.
Keep the URL stable because it is compiled into the signed bundle. Custom HTTPS
`/codewrench/` feeds remain supported. The upstream track selector cannot change it.

On the Mac build host, set `CODEWRENCH_SIGN_IDENTITY` to the complete Keychain identity
`Developer ID Application: <owner> (<team ID>)`, then use
`scripts/codewrench-mac-update.sh --build`. This uses the existing builder, emits
`latest-mac.yml`, the CodeWrench ZIP/DMG and blockmaps, and verifies the app's bundle
ID, signature and team. Feed-enabled builds cannot reuse an older feedless ZIP.
Ad-hoc identities and non-Mac feed builds are rejected. Keep the same bundle ID
and signing team on all releases. Apple signing access must be available on that
Mac; this Linux host cannot build or validate a signed Mac application.

Before publishing, extract the ZIP on the Mac, run `codesign --verify --deep
--strict` against the app, and check `codesign -dv` for the expected team. Test a
bootstrap-to-next-version update on a disposable Mac profile, including a bad
signature rejection. The builder requires signing, but a real update/signature
rejection test cannot be replaced by the policy unit tests. Notarize and staple
publicly distributed artifacts using the existing Apple release credentials;
setting the feed alone does not configure notarization. For a fresh build with
securely stored credentials, set `T3CODE_DESKTOP_SIGNED=true` and
`APPLE_KEYCHAIN_PROFILE=<profile>` (plus `APPLE_KEYCHAIN` if needed), or supply the
existing Apple API-key environment securely. This notarizes/staples the app before
ZIP/blockmap creation. The DMG must also pass its own notarization/stapling checks.
Changing a ZIP or DMG after packaging invalidates its blockmap and manifest hashes;
regenerate those before publishing. Never amend checksums to hide a failed gate.

Publish using `scripts/codewrench-mac-publish.py` from the authenticated Linux release
server (see `--help`). It uses `gh` authentication, so no separate download-host
credentials are required. The publisher verifies the artifacts against the Mac,
stages immutable artifacts, blockmaps, checksums and `latest-mac.yml` in a draft,
and promotes the complete release to latest only after validation. The manifest
uses immutable versioned ZIP URLs; the latest redirect is only for discovery.
GitHub controls cache headers; electron-updater adds a cache-busting query to generic
manifest requests. Preserve old releases for rollback and differential downloads. The update trust chain is
HTTPS plus electron-updater's SHA-512 payload integrity check plus Squirrel.Mac's
validation against the installed app's code-signing requirement. The YAML is not
independently signed: its SHA-512 values are integrity checks, not publisher
authentication. Native signature verification happens when the user requests
installation; do not disable or bypass it. Protect feed writes and signing keys
separately. A compromised feed must not be able to install another team's app.

Existing feedless builds (including build90) need **one bootstrap install**.
After signing, notarizing and verifying the published build, run
`scripts/codewrench-mac-update.sh --install-artifacts` with the same output directory,
feed/signing environment, and exact `CODEWRENCH_BUILD_VERSION` and build number.
This verifies existing output without rebuilding away its notarization ticket.
The installer requires installed-source ancestry and refuses active/queued local runs. Keep its existing app rollback and database snapshot. Subsequent
versions arrive through the app without terminal build/install commands.

The server does not update as a side effect. The installed app reports the commit it was
built from each time it connects (`clientAppCommit`, kept in `auth_sessions.client_app_commit`;
see "Devices That Fall Behind the Server"), so a Mac that updated itself through the feed needs
no `--report`: the release switch reads the newest report from a desktop app on macOS and uses
it when it is newer than `~/codewrench-backups/mac-commit`. `scripts/codewrench-mac-update.sh
--report` still writes that file for a Mac that cannot reach the server. Never set the marker
from the feed's advertised version or from a downloaded ZIP: only the running app's own report
counts.

For a bad release, remove/replace the manifest to stop new offers, then publish a
higher version containing reverted code and the same signing identity. Automatic
downgrades are disabled. Emergency manual rollback uses the saved app and, if
schema compatibility requires it, its matching database snapshot after all local
runs and the app have stopped. Coordinate server rollback before running an older
Mac against a newer server; do not bypass the ancestry guard.

## CodeWrench Server Release on the Agent Box (the Path Actually Used)

This is how the Linux server at `codewrench.service` (port 3773, user `agents`) has been
released since 2026-10-21. It does not use `scripts/codewrench-server-update.sh`, because
the server runs from a prepared release folder instead of the development checkout.
Everything outside the repository lives in `~/codewrench-deploy` (see its `README.md` for
the installed release and rollback notes).

**1. Prepare a release folder.** Make a worktree of the exact commit to ship from
`integrate/director2-20261030` (a branch plus any fix that must ride along), under
`~/worktrees/<name>`. Check that every fix already running in production is in that commit:
on 2026-11-01 the orphan-subagent fix (#110) ran in production but was missing from the
branch, and a release built from the branch would have dropped it. Install and build with
`pnpm run build` (it ends failed on the desktop app because of missing libsecret headers;
the server and web output are complete before that). `@t3tools/server build` automatically
writes the full 40-character commit SHA to `apps/server/dist/.built-commit` (which
`switch-release.sh` and the 15-minute `apps-catchup.sh` timer require). Smoke test on a fresh database. The `agents` firewall
blocks loopback ports other than a short allow list, so start the test server with
`systemd-run --user` and `curl` it through `ssh <build-host>`; a refused curl from `agents`
proves nothing.

The smoke-test server shares the `agents` podman namespace with the live one. On a fresh
database the shared-browser switch (`director2.sharedBrowser`) is off, so the test server's idle
sweep (`reapIdle` in `apps/server/src/computers/ComputerService.ts`) stops the live
`codewrench-computer-shared-browser` within seconds of start-up ("shared browser switched off;
stopping"). On 2026-11-04 the live server started it again 12 seconds later because a sign-in
card was waiting, and the page on screen was lost; the profile and its sign-ins are on the host
and survive. Keep the smoke test short, stop the test unit as soon as the curls pass, and check
`podman ps --filter name=codewrench-computer-shared-browser` afterwards. If it is not running and
nothing restarts it, the next shared-browser use starts it.

**2. Check the Mac.** The app bundles its screens, so a server release the Mac was not
built from leaves it on old screens (#105, #113 and #118 reached the server on 2026-11-01
but not the Mac). `~/codewrench-backups/mac-commit` records the commit the installed Mac
app was built from (`scripts/codewrench-mac-update.sh --report`, run on the Mac). The switch
refuses unless that commit contains the release commit; `--mac-later` accepts the gap
explicitly, and the Mac then needs `scripts/codewrench-mac-update.sh` run on the Mac before it
shows the new screens. A server release that only changes the server needs no Mac build.

**3. Check, then queue the switch.**

```bash
~/codewrench-deploy/switch-release.sh <release-worktree> <commit> --check [--mac-later]
systemd-run --user --unit=codewrench-release-switch-<date><letter> --collect \
  -E QUEUED_BY='thread <id> (<what it ships>)' \
  ~/codewrench-deploy/wait-release.sh <release-worktree> <commit> [--mac-later]
~/codewrench-deploy/wait-release.sh --status    # read-only: what is queued, by whom, which phase
```

`--check` is read-only: it verifies the folder is the clean, built commit, shows what the
server runs now, the active-run count, the highest migration the release carries and the Mac
result, and changes nothing. `wait-release.sh` runs that check first (so a mistake fails at
once), then polls every 15 seconds (`WAIT_SECONDS`, default 7200) until no run is
active, using this rule: statuses `preparing`, `queued`, `starting`, `running` and
`waiting` count, except a `queued` run that a later run in the same thread has overtaken
(it never starts). Then it calls the switch.

**One queue (2026-11-03).** At most one waiter waits. On 2026-11-03 two threads queued
competing waiters (`...-20261103b` and `...-20261103c`) and one had to be stopped by hand,
so `wait-release.sh` decides, after its `--check` passes and under
`~/codewrench-backups/release-queue.lock`:

- nothing queued: it queues (`~/codewrench-backups/release-queue.state` records the unit,
  release, commit, `QUEUED_BY` and phase);
- the queued commit is the same: `ALREADY QUEUED`, exit 0, the queued waiter is untouched;
- the new commit contains the queued one: `REPLACING <old unit> ... with <new unit>` in the
  log, the old unit is stopped (`systemctl --user stop`, only for a `codewrench-release*`
  unit; otherwise its pid), and the new one takes the queue. The interrupt clock (below)
  keeps running from the first request, so a replacement never delays the release;
- the new commit is older than the queued one, or unrelated to it: `REFUSED`, exit 9, the
  queued waiter keeps waiting. To release it anyway, stop the queued unit first;
- the queued waiter is already switching: `REFUSED`, exit 3; a switch in progress is never
  replaced. Queue again after it ends;
- a waiter from the older script (holding `release-wait.lock` with no queue state): `REFUSED`,
  exit 3, naming the running units.

`systemd-run` returns as soon as the unit starts, so read the decision right after queueing
with `wait-release.sh --status` or `journalctl --user -u <unit>`.

**Switch anyway after 600 seconds (2026-11-03).** Owner: "you can push the update whenever.
there's always gonna be something running on the server." If no idle moment comes within
`INTERRUPT_AFTER` seconds (default 600; `never` keeps the old wait-for-idle behaviour), the
waiter calls `switch-release.sh --interrupt-active`, which logs the runs the restart cuts
(thread and title) instead of refusing. The service gets up to 240 seconds to stop cleanly
(`TimeoutStopSec=240`), and after a clean stop the new server continues the interrupted
sessions by itself (the `continueThreadsAfterServerUpdate` setting, on by default); nobody has
to send them a message.

**Two hours between switches (2026-11-10).** On 2026-11-09 three switches and a rollback landed
within 2 h 20 m, and each one cut every session on the server. The waiter now keeps switches
`MIN_GAP_SECONDS` apart (default 7200), measured from the last successful switch (the time on
`~/codewrench-backups/running-commit`). A request that arrives sooner is queued as usual and logs
`HOLDING <commit> until <time>`; it stays replaceable while it holds, so a later release that
contains it takes over and several changes ride one restart. The idle wait and the
`INTERRUPT_AFTER` clock start when the hold ends. For a fix that cannot wait, queue with
`-E MIN_GAP_SECONDS=0` and say why in `QUEUED_BY`.

**Notice to Owner.** When the release is live the waiter sends one notice through the host alert
route that replaced ntfy (the host's `~/monitoring/send_alert.sh` over `ssh <build-host>`, the
same fallback `release-queue.sh` uses): priority normal, so it reaches the Mission Control
digest, with the commit, who queued it, what it replaced, the Mac note and the `ROLLBACK.txt`
path. A switch that failed and rolled back sends one notice at priority high (immediate). A
notice that cannot be sent is logged and never fails the release. If systemd had to kill the old
server because it did not stop within `TimeoutStopSec`, the switch logs one `FORCED STOP` line,
writes `FORCED-STOP.txt` into the backup folder, and the notice says so: sessions cut by a kill
may not continue by themselves, so check them.

**4. What the switch does.** It takes the deploy lock and backs up the service folder and
commit marks to `~/codewrench-backups/release-deploy-<time>/` together with `ROLLBACK.txt`.
It takes a `VACUUM INTO` snapshot of the live database **only when the release adds a
migration**: the snapshot took 4 h 25 m at 151 GB on 2026-11-09 (the database was pruned to about
32 GB on 2026-11-10). When the live migration ledger already shows the release's highest
migration the switch does not change the database, so restoring the service folder is the
whole rollback and `NO-DB-SNAPSHOT.txt` names the newest nightly copy instead
(`CW_DB_SNAPSHOT=always` forces a snapshot). It then **checks for active runs again**. If a
run started meanwhile it deletes the backup folder, changes nothing and exits 7, and the
waiter goes back to waiting. Otherwise it writes
`zzz-codewrench-release.conf` (replacing the previous release override), restarts, waits up
to 240 seconds (`CW_HEALTH_WAIT`) for `/.well-known/t3/environment`, requires the migration ledger to show the
release's highest migration, records `running-commit` and `built-commit`, and on any failure
restores the old service folder and restarts. Log:
`~/codewrench-backups/release-switch.log`.

Exit codes: 0 switched, 1 failed and rolled back, 3 another switch holds the lock (or, from
`wait-release.sh`, the queue cannot take this request), 4 a precondition failed, 5 runs
active, 6 snapshot failed, 7 a run started during the snapshot, 8 the Mac lacks the commit and
`--mac-later` was not given, 9 refused by the queue (older or unrelated commit).

**5. Rehearse changes to the scripts, never on `codewrench.service`.** The `CW_*`
variables (`CW_UNIT`, `CW_DROPINS`, `CW_BASE_DIR`, `CW_BACKUPS`, `CW_PORT`, `CW_ROOT`,
`CW_HEALTH_SOCKET`, `CW_NODE`, `CW_SQLITE`, `CW_POLL_SECONDS`, `CW_SWITCH`,
`CW_NOTIFY_CMD`) point the scripts at a disposable user unit with its own drop-in folder (at
least one `.conf`), a small `statev2.sqlite` (`orchestration_v2_projection_runs`,
`orchestration_v2_projection_threads`, `effect_sql_migrations`), a stub `node` that answers
the health check on a unix socket, and a stub that writes notices to a file. Queue rehearsal
waiters as their own `codewrench-release-rehearsal-*` units so the stop-by-unit path runs.
The 2026-11-03 queue rehearsal (harness: `~/tmp/release-queue-20261103/harness`) covered:
queue, duplicate, older, unrelated, replacement then idle switch, refusal while switching,
interrupt path with the clock inherited from the replaced waiter, unhealthy release rolled
back with the high notice, and an older-script waiter. Never edit `wait-release.sh` or
`switch-release.sh` in place while a `codewrench-release-switch-*` unit runs (bash reads a
running script by offset): check `systemctl --user list-units 'codewrench-release*'` and
install with write-to-temp then `mv`. `~/codewrench-deploy/rehearsal-fake-sqlite3.sh` stands in for
`sqlite3` and starts a run right after the first `VACUUM INTO`, which reproduces a run starting
during the snapshot. Remove the unit and its folder afterwards. The 2026-11-10 rehearsal
(harness: `~/tmp/release-gap-20261110/harness.sh`, nine cases) covered the minimum gap: no mark,
a fresh mark held then switched, `MIN_GAP_SECONDS=0`, an old mark, replacement while held, the
interrupt clock starting after the hold, a server that ignores SIGTERM (forced-stop line and
notice), a clean stop, and a bad value refused. The apps-publish rehearsal (harness:
`~/tmp/apps-self-update-20261110/harness.sh`, twelve cases, `CW_POST_SWITCH_CMD` pointing at a
stub) covered: the publish started detached after a healthy switch and named in the notice, a
failed publish with its own notice and the switch kept, a slow publish that does not hold the
switch, `off`, a release without the script, no publish after a rollback, the Mac's own report
against an older and a newer mark file, and a feed-following Mac with and without
`mac-ci-enabled`.

**6. Afterwards.** Rollback is in the backup folder's `ROLLBACK.txt` (restore the service
folder; a database snapshot, when one was taken, is only for a full rollback and loses later
writes). Update the
installed-release entry in `~/codewrench-deploy/README.md`. If `--mac-later` was used, build
the Mac next with `scripts/codewrench-mac-update.sh` (needs `CODEWRENCH_SIGN_IDENTITY` and
refuses while local runs are active).

**7. Apps follow by themselves.** After a healthy switch the waiter starts, detached, the
release's own `scripts/codewrench-apps-release.sh <commit>` as the user unit
`codewrench-apps-publish-<first 9>` (prepared 2026-11-10; check `~/codewrench-deploy/README.md`
for whether the installed waiter has it). That script runs `codewrench-windows-release.py
<commit>`, `codewrench-mac-release.py <commit>` (when Mac signing is enabled, see
"Mac Builds on Our Own Mac Runner"), and `codewrench-mobile-ota-release.py <commit>`, side by
side; each skips a commit that already has a release, desktop builds run only on our own
runners ("App Builds Run Only on Our Own Runners"), and Mobile EAS OTA bundles directly on the
server against `eas fingerprint:generate` so native-drifted commits safely skip (`exit 3`) until
a matching binary is built. The live notice says
the publish started; a failed publish sends its own notice and never changes the switch. Logs:
`journalctl --user -u codewrench-apps-publish-<first 9>` and
`~/codewrench-backups/apps-publish.log`. The installed apps download the new build by themselves
and install it when they quit, or at once with Restart to update.

To publish by hand (an older waiter, or a failed publish):

```bash
systemd-run --user --collect --unit=codewrench-apps-publish-<first 9>b \
  <release-worktree>/scripts/codewrench-apps-release.sh <commit>
python3 scripts/codewrench-windows-release.py <commit> [--dry-run]     # Windows alone
python3 scripts/codewrench-mobile-ota-release.py <commit> [--dry-run]  # Mobile EAS OTA alone
```

The Windows step:

It does nothing when a published Windows release already names that commit. Otherwise it
takes the next patch version after the newest tag in `support318/codewrench-downloads`,
creates the tag `codewrench-windows-<first 12>` at the exact commit in `savagedigitalsolutions/codewrench`
(a branch name could move on before the Actions build starts), and runs
`codewrench-windows-publish.py`, which builds, verifies and publishes. Installed Windows apps
pick it up through their update feed. The commit must be pushed to GitHub. The script waits for the
build (up to two hours including queue time, `--timeout`); run it detached (`systemd-run --user --collect`) so a
closed session does not stop it.

### App Builds Run Only on Our Own Runners

Since 2026-11-18 (Owner: "no I no longer want to use Github machines. It is way too expensive. We
have our server. We should be using that!") no workflow job runs on a GitHub-hosted or Blacksmith
machine. Linux jobs and the Windows installer build run on the server's `workbench-ci` runners.
The Mac app runs on the owner's MacBook:

| Build   | Workflow                 | Runner                                                                  | Repository variable |
| ------- | ------------------------ | ----------------------------------------------------------------------- | ------------------- |
| Mac     | `codewrench-mac.yml`     | `mac-release-runner`: `self-hosted`, `macOS`, `ARM64`, `codewrench-mac` | none                |
| Windows | `codewrench-windows.yml` | `workbench-ci`                                                          | none                |

**The Mac app is built on the owner's MacBook** (2026-11-18, Owner chose "My MacBook Builds It
(Recommended)"). The runner `mac-release-runner` runs in his signed-in session on the
MacBook and only takes `codewrench-mac.yml`, which nothing starts except a person or the release
script after a server release. It needs the MacBook awake: when it is asleep or off the runner is
offline, the release script skips the Mac build and says so, and the next release (or a build by
hand) catches up. The MacBook never runs pull request checks, previews or screenshots: no other
workflow may use the `codewrench-mac` label (`scripts/workflow-runners.test.ts` checks this).

Because it is the owner's own computer, the build leaves it as it found it: no `sudo`, no
`xcode-select` switch, no change to his default Rust toolchain, Vite+ installed in a temporary
home (its installer otherwise adds itself to the shell profiles in `$HOME`), his keychain search
list saved first and put back exactly in a final step that also runs after a failure or a
cancel, and the temporary signing keychain, certificate and notarization key deleted in that same
step. That step fails the build if his keychain list or a shell profile changed. The same
Developer ID identity is in his login keychain; the build signs from the temporary keychain only
(`CSC_KEYCHAIN`), so the identity is never ambiguous. A run killed before its cleanup (the
MacBook shut down mid-build) leaves the temporary keychain in the search list; the next run drops
it first.

**Mac pull request jobs stay off.** The Mac CI jobs (the native mobile lint, the Mac host control
helper, the desktop Mac preview and its publish, the release workflow's Mac builds and the iOS
screenshots) need a separate Mac CI runner with the label `codewrench-mac-ci` and run only when
the repository variable `CW_MAC_RUNNER` is `true`. Neither exists, so they are skipped, and the
`Check` job accepts the skip. They can never land on the MacBook, even with the variable set,
because they ask for a label it does not carry.

Before dispatching, `codewrench-mac-release.py` and `codewrench-windows-release.py` read
`repos/savagedigitalsolutions/codewrench/actions/runners`. When no online runner of ours carries the label, or
the list cannot be read, they dispatch nothing, print a `skipped:` line and exit 3. The apps
publish counts that as done, not failed, and its summary says, for example,
`Mac: skipped (no Mac runner of our own online).` A commit that already has a release is still
skipped first.

Holds on the agent box (2026-11-18, split 2026-11-23):

- `~/codewrench-backups/mobile-ota-publish-off` holds Mobile EAS OTA only (`CW_APPS_MOBILE=on|off`
  overrides it for one run). When native dependencies change, `codewrench-mobile-ota-release.py`
  skips automatically until a matching native binary exists (pass `--allow-new-runtime` once to
  seed the first OTA after installing a new locally-built iPhone binary).
- `~/codewrench-backups/windows-publish-off` holds the Windows app only. While it exists the apps
  publish skips Windows (`Windows: skipped (held: ...)`, not a failure) and still builds the Mac.
  It stays until a person validates the server-built installer on a real Windows PC (the checks in
  "Windows Installer Built on the Server"); then remove it. `CW_APPS_WINDOWS=on|off` overrides it
  for one run.
- `~/codewrench-backups/apps-publish-off` is the kill switch for both apps: while it exists the
  waiter starts no apps publish and its notice says `Apps: not started`. From 2026-11-18 to
  2026-11-23 it was used for the Windows hold too, which also stopped the Mac build on the MacBook
  runner, so the Mac app stayed on 4f649f714 while the server moved on five releases. Use it only
  to stop both apps.
- `~/codewrench-backups/mac-ci-enabled` lets the apps publish start the Mac build and lets the
  switch treat the Mac as following through its feed. Without it, a release the installed Mac app
  does not contain needs `--mac-later`, then a Mac build by hand
  (`scripts/codewrench-mac-release.py <commit>`, detached). The MacBook runner is used whenever it
  is online; when it is asleep the Mac step is skipped, not failed.

A release whose `scripts/codewrench-apps-release.sh` predates the Windows hold (before this
change) cannot skip Windows, so while `windows-publish-off` exists the waiter starts no apps
publish for it and says so; publish its Mac build by hand as above.

### Windows Installer Built on the Server

Since 2026-11-18 (Owner chose "Rework It to Build on the Server") `codewrench-windows.yml` builds
the unsigned Windows x64 installer on the `workbench-ci` runners, with no Windows machine and no
Microsoft toolchain or licence:

- `scripts/windows-cross/env.sh` downloads, checks and caches the pinned llvm-mingw cross compiler,
  Wine and CMake in the runner's `~/.cache/codewrench-windows-cross`. Source it to get the same
  toolchain in a shell on Linux x86_64.
- The Rust helpers (resource monitor, host control) build for `x86_64-pc-windows-gnullvm` with a
  static C runtime, so they import only Windows system DLLs. A Windows host still uses MSVC.
- `scripts/windows-dictation/cross-build.sh` builds whisper.cpp and the LGPL FFmpeg with
  llvm-mingw and rejects any non-system DLL import; `smoke.sh` and `benchmark.py` run them under
  Wine, which resolves DLLs only from the program's folder and Windows itself.
- electron-builder writes the NSIS installer on Linux and runs its stub under the same Wine to
  write the uninstaller.

What Wine on the server cannot prove, and a person checks on a real Windows PC before publishing
is turned back on: the installer installs, the app starts and updates from the previous release,
dictation transcribes, agents can control the PC (host control), and the packaged file search
(fff) loads. The build skips its own fff load check because it only runs on a Windows host.

### Mac Builds on Our Own Mac Runner

Since 2026-11-10 (Owner chose "Set up secrets" for Mac automatic updates) the Mac app can be
built by a workflow: `.github/workflows/codewrench-mac.yml` (manual dispatch only, on the MacBook
runner, see "App Builds Run Only on Our Own Runners") does what
`scripts/codewrench-mac-update.sh --build` does, with signing on: it imports the Developer ID
certificate into a temporary keychain, builds with
`scripts/build-desktop-artifact.ts --platform mac --arch arm64` and the Mac feed, lets
electron-builder notarize and staple the app (App Store Connect API key), notarizes and staples
the DMG with `notarytool`, makes the DMG's blockmap and `latest-mac.yml` entry again
(`scripts/codewrench-mac-ci-refresh.mjs`), runs every Apple gate of `codewrench-mac-publish.py
--verify-only` on the exact bytes, and uploads them with the receipt. It publishes nothing.

`scripts/codewrench-mac-release.py <commit> [--dry-run]` is the Mac twin of the Windows step: it
does nothing when a published Mac release names the commit; otherwise it takes the next preview
version (`0.0.45-preview.<today UTC>.<last run + 1>`, above every tag including drafts), tags
`codewrench-mac-<first 12>` at the commit, dispatches the workflow, downloads the artifact of that
exact run (refusing any other workflow, event, fork or commit), checks every byte against the
builder manifest, the blockmaps and the run's receipt, and publishes through
`codewrench-mac-publish.py`'s draft, upload-check and promote steps. The publisher's rule that
the Apple gates run on a Mac still holds: they ran on the MacBook runner, in this repository's own
workflow, and the receipt only counts for the bytes it names. Squirrel.Mac still checks the
signature when the app installs. `--run-id N --version V` publishes an already completed run.

**Repository secrets (savagedigitalsolutions/codewrench, Settings, Secrets and variables, Actions).** Owner
sets them; no agent sees, asks for or types the values:

| Secret                        | What it holds                                                                                                                      |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `CW_MAC_CERT_P12_BASE64`      | The Developer ID Application certificate with its private key, exported from Keychain Access as .p12, then `base64 -i cert.p12`    |
| `CW_MAC_CERT_PASSWORD`        | The password chosen for that .p12 export                                                                                           |
| `CW_MAC_SIGNING_IDENTITY`     | The full identity, `Developer ID Application: <name> (<APPLE_TEAM_ID>)` (the same value as `CODEWRENCH_SIGN_IDENTITY` on the Mac)  |
| `CW_MAC_NOTARY_KEY_P8_BASE64` | An App Store Connect API key (Users and Access, Integrations, Team Keys, role Developer), the downloaded `AuthKey_<id>.p8`, base64 |
| `CW_MAC_NOTARY_KEY_ID`        | That key's Key ID                                                                                                                  |
| `CW_MAC_NOTARY_ISSUER_ID`     | The Issuer ID shown above the team keys list                                                                                       |

The workflow's first step names any missing secret and stops. The apps publish runs the Mac
build only when `gh secret list` shows all six names. The agent box's GitHub token cannot list
secret names (HTTP 403), so once the secrets are set, create the switch file
`~/codewrench-backups/mac-ci-enabled` (empty; `CW_APPS_MAC=on|off` overrides it for one run).
Before relying on it, run one build by hand and watch it:
`python3 scripts/codewrench-mac-release.py <commit>` from a detached unit.

**The first feed build, once.** The Mac installed today has no feed (it was installed with
`CODEWRENCH_UPDATE_FEED_URL=`), so it never sees the published builds. Install one published
build by hand once: download the DMG from the newest `support318/codewrench-mac-downloads`
release on the Mac and drag the app to Applications (quit CodeWrench first; local runs stop).
From then on the app reports its commit when it connects, updates itself after each server
release, and the switch needs no `--mac-later`: when the Mac's reported commit is one whose Mac
build the apps publish recorded in `~/codewrench-backups/mac-feed-commits` and `mac-ci-enabled`
exists, the switch treats the Mac as following through its feed (`MAC-FOLLOWS.txt` in the backup
folder instead of `MAC-LATER.txt`). Until then `--mac-later` works as before.

## Devices That Fall Behind the Server

Since 2026-11-03 the web bundle and the server are both stamped with the commit they were
built from and that commit's time (`scripts/lib/build-stamp.ts`; `CODEWRENCH_BUILD_COMMIT`
names the commit when a build does not run in a checkout of it). The server advertises its
stamp as `serverBuild` in its environment descriptor. Each app reports its own as
`clientAppCommit` on the WebSocket connect, which is kept in `auth_sessions.client_app_commit`
next to `client_app_version` (all apps report the package version, `0.0.45`, so that column
cannot tell builds apart). When a connected server's build is newer than the app's own
screens, the sidebar shows "This app is behind the server" with the two commits and the
device's next step, read from the app's own updater (2026-11-10): no feed (a browser, or a Mac
installed without one) keeps the manual step (on the Mac, `scripts/codewrench-mac-update.sh`);
a feed with nothing newer yet says the build is still being published; "A newer build is
downloading" while it downloads; and once it is downloaded, a **Restart to update** button that
runs the same install as the sidebar update button (it asks first, because restarting stops
local runs). Dismissing it hides it until the server runs another build. Builds made before
this change carry no stamp and show nothing.

To see which build each device last connected with:

```sql
SELECT client_surface, client_app_commit, last_connected_at FROM auth_sessions
WHERE revoked_at IS NULL AND client_app_commit IS NOT NULL ORDER BY last_connected_at DESC;
```

### Mac: Turning on Notarized Builds (Once, on the Mac, by Owner)

Today the Mac installs with `CODEWRENCH_UPDATE_FEED_URL= scripts/codewrench-mac-update.sh`, a
local install with no update feed, because the feed bootstrap requires a notarized app
(`xcrun stapler validate`) and no notarization credential is set up. electron-builder
notarizes and staples the app itself when `APPLE_KEYCHAIN_PROFILE` names a `notarytool`
profile in the Mac's keychain. Only the profile name goes in a file; the password stays in
the keychain, and no agent ever sees, asks for or types it.

1. Create an app-specific password for the Apple ID on the developer team (`<APPLE_TEAM_ID>`):
   account.apple.com, Sign-In and Security, App-Specific Passwords. Name it
   "CodeWrench notarization".
2. In Terminal on the Mac, store it as a profile (the command asks for the password itself;
   paste it there and nowhere else):

   ```bash
   xcrun notarytool store-credentials codewrench-notary \
     --apple-id "<the Apple ID's email>" --team-id <APPLE_TEAM_ID>
   ```

   Check: `xcrun notarytool history --keychain-profile codewrench-notary` answers with a
   (possibly empty) list and no error.

3. Add these two lines to `~/.zshrc` on the Mac (names only, no secrets):

   ```bash
   export T3CODE_DESKTOP_SIGNED=true
   export APPLE_KEYCHAIN_PROFILE=codewrench-notary
   ```

4. Open a new Terminal and run the normal update **without** `CODEWRENCH_UPDATE_FEED_URL=`:
   `scripts/codewrench-mac-update.sh` (with `CODEWRENCH_SIGN_IDENTITY` set as before). The
   build now waits a few minutes for Apple's notarization, passes `xcrun stapler validate`
   and installs the feed-enabled app.

From then on the installed app checks the Mac feed
(`support318/codewrench-mac-downloads`), downloads each newer published build itself and
installs it on quit or Restart to update. Each release still needs a Mac build: on GitHub
Actions once the secrets above are set and a Mac runner of ours is online ("Mac Builds on Our
Own Mac Runner"), otherwise made on the Mac
(`scripts/codewrench-mac-update.sh --build`) and published from the agent box with
`scripts/codewrench-mac-publish.py --publish`. Run `--preflight` on the first one: the
publisher also gates the DMG (`dmg-stapler`), and electron-builder notarizes only the app,
so the DMG may need its own `notarytool submit --wait` and `stapler staple`, then a fresh
blockmap. That is agent work, not the owner's. Hands-off Mac builds on our own Mac runner need the
Developer ID certificate and an App Store Connect API key as repository secrets; Owner chose to
set them up on 2026-11-10 (see "Mac Builds on Our Own Mac Runner").
