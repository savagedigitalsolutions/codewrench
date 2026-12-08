# Publish Windows downloads from the server

Windows publishing does not require a Mac or Cloudflare credentials. GitHub's Windows runner builds the installer; the Linux server downloads the build artifact and uploads only the installer, its SHA256 file, and generated updater metadata to the public binaries repository. The source repository stays private.

Requirements: Python 3.10+, `gh`, network access to GitHub, and `gh auth status --hostname github.com` showing a login that can read and dispatch Actions in `savagedigitalsolutions/codewrench` and create releases in `support318/codewrench-downloads`. Use the server's existing login; do not put credentials in scripts. Run from the source checkout:

```bash
python3 scripts/codewrench-windows-publish.py \
  --version 0.0.48 --ref YOUR_SOURCE_BRANCH_OR_TAG \
  --target-repo support318/codewrench-downloads
```

Choose a new stable version (`MAJOR.MINOR.PATCH`) and source ref explicitly. Prerelease versions are rejected because this publisher serves the stable `latest.yml` channel. The script resolves the ref to a commit before dispatch and rejects a build from a different commit. It refuses to dispatch while another Windows build is active because the current workflow cancels concurrent builds. Avoid simultaneous publisher invocations. The default dispatch/wait deadline is 75 minutes (`--timeout` changes seconds); individual GitHub commands have a five-minute timeout. A timeout does not cancel the build or automatically dispatch another one.

To publish an already completed successful run, or resume after a timeout:

```bash
python3 scripts/codewrench-windows-publish.py \
  --version 0.0.48 --run-id YOUR_COMPLETED_RUN_ID \
  --target-repo support318/codewrench-downloads
```

Optionally add `--ref` to require that the run matches that ref's current commit. With only `--run-id`, that explicitly selected run's head is the source of truth. Version verification uses both the versioned Actions artifact name and the exact versioned x64 installer filename produced by the workflow. This is build provenance verification, not a Windows signature verification. Expired artifacts require a new build.

The script checks the target is public and exactly the allowed downloads repository. It downloads the Actions artifact ZIP (which also contains update metadata), reads only the expected EXE without extracting archive paths, and never downloads or uploads source archives. It checks the artifact digest when GitHub supplies one, records the source SHA/run/artifact and installer SHA256 in release notes, and stages uploads in a draft. Uploaded bytes are checked before the release becomes public. GitHub's automatic source links on this release refer to the downloads repository, not the private source repository.

A matching complete release is a no-op. A matching draft can resume after an interrupted upload. Different provenance, different bytes, unexpected assets, or an incomplete already-public release stop the script without overwriting them. Inspect the stopped release manually; use a new version for different binaries. Never replace an existing installer under the same version.

Published assets are `CodeWrench-windows-x64.exe`, `CodeWrench-windows-x64.exe.sha256`, and `latest.yml` on tag `vVERSION`. The publisher generates deterministic YAML from the exact verified installer bytes: version, base64 SHA512, byte size, and the public installer filename in both `files[].url` and legacy `path`. Artifact YAML is never copied or trusted; no private URLs, release notes, or other archive contents enter the feed. All three uploaded assets are downloaded and verified before the draft becomes public. The script prints the version-specific public URL. A website can also link to:

```text
https://github.com/support318/codewrench-downloads/releases/latest/download/CodeWrench-windows-x64.exe
```

Configure the Windows desktop updater with provider `generic`, channel `latest`, and this base URL (including the trailing slash):

```text
https://github.com/support318/codewrench-downloads/releases/latest/download/
```

Set `autoUpdater.disableDifferentialDownload = true` before checking/downloading updates. This feed provides the full NSIS installer and no blockmaps. Full downloads use SHA512 verification and do not need blockmaps. The generic provider derives old blockmap URLs by replacing the new version in the installer URL; the stable filename and `latest` alias contain no version, so publishing a single renamed blockmap would not provide a correct differential feed. Keep differential downloads disabled unless distribution is redesigned with immutable version-specific installer/blockmap URLs. The updater must also retain the intended policy for these unsigned builds; metadata does not make the installer signed.

Existing 0.0.46 and 0.0.47 publications contain only the installer and SHA256. Do not add metadata or replace bytes on those public releases: this script refuses to modify them, including on retry. Publish a new version instead. While GitHub's latest release is one of those old publications, the generic channel has no `latest.yml` and update checks cannot succeed. Existing installations need the new Windows feed configuration to receive updates; installations using a different feed require a manual upgrade to a version with that configuration. Adding metadata to future releases alone cannot redirect an installed app's updater.

GitHub controls which published release is “latest”; use version-specific URLs when pinning a download. This procedure does not update the website, install anything on the live server, or run a scheduler.

The Windows installer is currently unsigned and may trigger Windows SmartScreen. Mac distribution signing/notarization remains a separate manual Mac procedure with Apple signing credentials; this script does not automate that step or require it for Windows publishing.

Offline verification (no GitHub mutations):

```bash
python3 scripts/codewrench-windows-publish.test.py
```
