#!/usr/bin/env bash
# Builds the agent computer image. The runtime engine is rootless podman as user `agents`;
# CONTAINER_ENGINE=docker exists only to validate that the image builds.
#
#   bash infra/agent-computer/build-image.sh            # podman, tags :<commit> and :latest
#   CONTAINER_ENGINE=docker bash infra/agent-computer/build-image.sh
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
engine="${CONTAINER_ENGINE:-podman}"
image="${AGENT_COMPUTER_IMAGE:-localhost/codewrench-agent-computer}"
# The image is named after the last commit that touched this folder, so the server can tell
# whether a running computer is on the current image.
version="$(git -C "$here" log -1 --format=%h -- . 2>/dev/null || true)"
version="${version:-dev}"

if ! command -v "$engine" >/dev/null 2>&1; then
  echo "build-image: $engine is not installed. See docs/operations/agent-computers.md." >&2
  exit 1
fi

pull=(--pull)
if [[ "$engine" == "podman" ]]; then pull=(--pull=newer); fi

"$engine" build "${pull[@]}" \
  --file "$here/Containerfile" \
  --tag "$image:$version" \
  --tag "$image:latest" \
  "$here"

echo "built $image:$version"
