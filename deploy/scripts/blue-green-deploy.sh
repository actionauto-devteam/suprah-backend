#!/usr/bin/env bash
# Health-gated blue-green deploy for the production API.
# Starts the inactive color beside the live container, requires repeated fast
# /healthz checks plus /readyz, then switches nginx with a graceful reload.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib.sh
source "$SCRIPT_DIR/lib.sh"

API_IMAGE="${API_IMAGE:-}"
GIT_SHA="${GIT_SHA:-}"
CANDIDATE_CONTAINER=""
SWITCHED=0
PREVIOUS_HOST=""

usage() {
  cat <<'EOF'
Usage: blue-green-deploy.sh

Required environment:
  API_IMAGE   Image to deploy, preferably tagged by commit SHA

Optional environment:
  GIT_SHA     Commit SHA recorded after a successful cutover
EOF
}

cleanup_failed_candidate() {
  local exit_code=$?
  if (( exit_code == 0 )); then
    return
  fi
  if (( SWITCHED == 1 )) && [[ -n "$PREVIOUS_HOST" ]]; then
    log "Deploy failed after the nginx switch; restoring upstream $PREVIOUS_HOST"
    write_upstream "$PREVIOUS_HOST"
    nginx_test_and_reload || true
  fi
  if [[ -n "$CANDIDATE_CONTAINER" ]] && docker_cmd inspect "$CANDIDATE_CONTAINER" >/dev/null 2>&1; then
    log "Removing failed candidate $CANDIDATE_CONTAINER"
    docker_cmd rm -f "$CANDIDATE_CONTAINER" >/dev/null || true
  fi
  log "Deploy failed. The previous API container was left serving traffic when it was still healthy."
}

trap cleanup_failed_candidate EXIT

main() {
  if [[ "${1:-}" == "-h" || "${1:-}" == "--help" ]]; then
    usage
    exit 0
  fi

  [[ -n "$API_IMAGE" ]] || die "API_IMAGE is required"
  if [[ -z "$GIT_SHA" && "$API_IMAGE" == *:* ]]; then
    GIT_SHA="${API_IMAGE##*:}"
  fi

  init_docker
  acquire_lock
  [[ -f "$ENV_FILE" ]] || die "Env file $ENV_FILE was not found"
  [[ -f "$COMPOSE_FILE" ]] || die "Compose file $COMPOSE_FILE was not found"
  container_running "$NGINX_CONTAINER" || die "Nginx container $NGINX_CONTAINER is not running"

  PREVIOUS_HOST="$(detect_active_host)"
  local previous_color previous_image previous_sha candidate_color candidate_host
  previous_color="$(host_to_color "$PREVIOUS_HOST")"
  previous_image=""
  previous_sha="$(read_state current_sha || true)"
  if [[ -n "$PREVIOUS_HOST" ]]; then
    previous_image="$(container_image "$PREVIOUS_HOST" || true)"
    log "Active API container: $PREVIOUS_HOST ($previous_image)"
  else
    log "No running API container was found; this deploy will bring one up"
  fi

  # Install the named upstream before any cutover so a reload cannot drop the
  # live backend. The first run still points at the current container.
  if [[ -n "$PREVIOUS_HOST" ]]; then
    write_upstream "$PREVIOUS_HOST"
  fi
  docker_cmd exec "$NGINX_CONTAINER" nginx -t
  docker_cmd exec "$NGINX_CONTAINER" nginx -s reload
  ensure_nginx_uses_upstream

  if [[ -n "$PREVIOUS_HOST" ]]; then
    log "Confirming the live API is healthy before starting a candidate"
    if ! check_healthz_once "$(container_base_url "$PREVIOUS_HOST")"; then
      log "WARNING: the live API did not pass a health check; continuing so a bad release can still be replaced"
    fi
  fi

  pull_image_if_needed "$API_IMAGE"

  candidate_color="$(opposite_color "$previous_color")"
  candidate_host="$(color_container "$candidate_color")"
  CANDIDATE_CONTAINER="$candidate_host"

  start_api_container "$candidate_color" "$API_IMAGE"

  if ! run_health_gate "$(container_base_url "$candidate_host")"; then
    die "Health gate failed for $candidate_host. Leaving $PREVIOUS_HOST untouched."
  fi

  log "Switching nginx upstream to $candidate_host"
  write_upstream "$candidate_host"
  if ! nginx_test_and_reload; then
    die "Nginx refused the upstream switch"
  fi
  SWITCHED=1

  if ! verify_public_health; then
    die "Public health check failed after the nginx switch"
  fi
  if ! check_healthz_once "$(container_base_url "$candidate_host")"; then
    die "Candidate failed healthz after the nginx switch"
  fi

  if [[ -n "$PREVIOUS_HOST" && "$PREVIOUS_HOST" != "$candidate_host" ]]; then
    log "Draining $PREVIOUS_HOST for ${DRAIN_SECONDS}s"
    sleep "$DRAIN_SECONDS"
    stop_container_gracefully "$PREVIOUS_HOST"
  fi

  if container_running "$LEGACY_API_CONTAINER" && [[ "$candidate_host" != "$LEGACY_API_CONTAINER" ]]; then
    log "Stopping leftover legacy container $LEGACY_API_CONTAINER"
    stop_container_gracefully "$LEGACY_API_CONTAINER"
  fi

  record_success "$candidate_host" "$API_IMAGE" "$GIT_SHA" "$PREVIOUS_HOST" "$previous_image" "$previous_sha"
  update_non_api_stack
  prune_old_api_images

  log "Deploy succeeded. Active container: $candidate_host image: $API_IMAGE"
  docker_cmd ps --format 'table {{.Names}}\t{{.Image}}\t{{.Status}}\t{{.Ports}}'
}

main "$@"
