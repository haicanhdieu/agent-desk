#!/usr/bin/env bash
# Keeps the local k3s runner image in step with the assembled runner context (images/runner + plugins/*-agent/runner). Run by `devbox run dev` (and by hand:
# `devbox run runner-image`). It rebuilds and imports the image only when a file that goes into it changed, or when
# the image is missing from k3s. Only acts for KUBE_MODE=kubeconfig with the local `agentdesk-k3s` container
# (docs/runbooks/connect-github-app-local.md section 4); anything else is skipped so `dev` never blocks on it.
#
# Env: PODMAN (default podman), K3S_CONTAINER (default agentdesk-k3s), RUNNER_IMAGE_REPO_ROOT (test seam).
set -euo pipefail

root="${RUNNER_IMAGE_REPO_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
cd "$root"

podman="${PODMAN:-podman}"
k3s="${K3S_CONTAINER:-agentdesk-k3s}"
stamp="$root/.agentdesk/runner-image.sha"

# KUBE_MODE comes from the environment or .env (never sourced: .env holds secrets).
kube_mode="${KUBE_MODE:-}"
if [ -z "$kube_mode" ] && [ -f .env ]; then
  kube_mode="$(sed -n 's/^KUBE_MODE=//p' .env | tail -n 1)"
fi
image="${RUNNER_IMAGE:-}"
if [ -z "$image" ] && [ -f .env ]; then
  image="$(sed -n 's/^RUNNER_IMAGE=//p' .env | tail -n 1)"
fi
image="${image:-agentdesk-runner:dev}"
if [ "$kube_mode" != kubeconfig ]; then
  echo "runner-image: skipped (KUBE_MODE=${kube_mode:-unset}, not kubeconfig)"
  exit 0
fi
# Only the characters a container reference uses; never starts with "-" (would read as a podman flag).
case "$image" in
  -* | *[!A-Za-z0-9._/:@-]*)
    echo "runner-image: skipped (invalid RUNNER_IMAGE '$image')"
    exit 0
    ;;
  *@*)
    echo "runner-image: skipped (digest-pinned RUNNER_IMAGE is pulled, not built locally)"
    exit 0
    ;;
esac

# Full reference as the container runtime resolves it (and as k3s lists it): :latest when untagged, docker.io/library/
# for a bare name, docker.io/ for ns/name, the first segment as the registry when it has a "." or ":" or is localhost.
normalize_ref() {
  local ref="$1"
  case "${ref##*/}" in *[:@]*) ;; *) ref="$ref:latest" ;; esac
  case "$ref" in
    */*)
      case "${ref%%/*}" in
        *[.:]* | localhost) printf '%s\n' "$ref" ;;
        *) printf 'docker.io/%s\n' "$ref" ;;
      esac
      ;;
    *) printf 'docker.io/library/%s\n' "$ref" ;;
  esac
}
ref="$(normalize_ref "$image")"
if ! command -v "$podman" >/dev/null 2>&1 || [ -z "$("$podman" ps --filter "name=^${k3s}\$" --format '{{.Names}}' 2>/dev/null)" ]; then
  echo "runner-image: skipped (no running '$k3s' container; see connect-github-app-local.md section 4)"
  exit 0
fi

# Everything the Dockerfile can copy is assembled by scripts/runner-context.mjs: images/runner plus each
# plugins/*-agent/runner folder, minus tests. Its content hash is the stamp; the same folder is the build context.
context="$(mktemp -d)"
trap 'rm -rf "$context"' EXIT
current="$(
  node --input-type=module -e '
    const { assembleRunnerContext } = await import(process.argv[1]);
    const { hash } = await assembleRunnerContext({ repoRoot: process.argv[2], outDir: process.argv[3] });
    console.log(hash.slice(0, 16));
  ' "file://$(cd "$(dirname "$0")" && pwd)/runner-context.mjs" "$root" "$context"
)"

in_k3s() {
  "$podman" exec "$k3s" ctr -n k8s.io images ls -q 2>/dev/null | grep -qxF -- "$ref"
}

if [ -f "$stamp" ] && [ "$(cat "$stamp")" = "$current" ] && in_k3s; then
  echo "runner-image: up to date ($current)"
  exit 0
fi

echo "runner-image: runner context changed or image missing; rebuilding ($current)"
# Fixed build tag: RUNNER_IMAGE may carry a registry port (localhost:5000/x), which is not valid inside a build tag.
build_tag="localhost/agentdesk-runner-build:local"
"$podman" build -q -t "$build_tag" "$context" >/dev/null
# k3s resolves the full normalized name, which a plain `podman build -t $image` does not create.
"$podman" tag "$build_tag" "$ref"
"$podman" save "$ref" | "$podman" exec -i "$k3s" ctr -n k8s.io images import - >/dev/null
mkdir -p "$(dirname "$stamp")"
printf '%s\n' "$current" >"$stamp"
echo "runner-image: loaded into $k3s. Runs started from now use it; running pods keep the old one."
