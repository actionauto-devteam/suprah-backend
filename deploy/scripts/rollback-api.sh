#!/usr/bin/env bash
# Instant health-gated rollback to the previous API image, or to an explicit SHA.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"

usage() {
  cat <<'EOF'
Usage:
  rollback-api.sh
  rollback-api.sh <commit-sha>

With no argument, rolls back to the previous successful image recorded on the VPS.
With a commit SHA, rolls back to API_IMAGE_REPO:<sha>.
EOF
}

main() {
  if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
    usage
    exit 0
  fi

  init_docker
  ensure_state_dir

  local target_sha target_image previous_image
  target_sha="${1:-}"
  previous_image="$(read_state previous_image || true)"

  if [[ -n "$target_sha" ]]; then
    target_image="${API_IMAGE_REPO}:${target_sha}"
  elif [[ -n "$previous_image" ]]; then
    target_image="$previous_image"
    target_sha="${previous_image##*:}"
  else
    target_sha="$(read_state previous_sha || true)"
    [[ -n "$target_sha" ]] || die "No previous image is recorded. Pass a commit SHA to rollback-api.sh."
    target_image="${API_IMAGE_REPO}:${target_sha}"
  fi

  log "Rolling back API to $target_image"
  export API_IMAGE="$target_image"
  export GIT_SHA="$target_sha"
  export SKIP_STACK_UPDATE="${SKIP_STACK_UPDATE:-1}"
  "$SCRIPT_DIR/blue-green-deploy.sh"
}

main "$@"
