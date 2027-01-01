#!/usr/bin/env bash
# Shared helpers for the production blue-green API deploy and rollback.
# This file is sourced; it is not executed on its own.

# shellcheck disable=SC2034
LIB_SH_LOADED=1

ACTIONAUTO_ROOT="${ACTIONAUTO_ROOT:-/opt/actionauto}"
DEPLOY_DIR="${DEPLOY_DIR:-$ACTIONAUTO_ROOT/deploy}"
ENV_FILE="${ENV_FILE:-$ACTIONAUTO_ROOT/.env}"
COMPOSE_FILE="${COMPOSE_FILE:-$DEPLOY_DIR/docker-compose.prod.yml}"
STATE_DIR="${STATE_DIR:-$DEPLOY_DIR/state}"
NGINX_CONTAINER="${NGINX_CONTAINER:-actionauto-nginx}"
NGINX_CONF_DIR="${NGINX_CONF_DIR:-$DEPLOY_DIR/nginx/conf.d}"
UPSTREAM_FILE="${UPSTREAM_FILE:-$NGINX_CONF_DIR/00-api-upstream.conf}"
API_IMAGE_REPO="${API_IMAGE_REPO:-devteamaau/actionauto-api}"
KEEP_API_IMAGES="${KEEP_API_IMAGES:-5}"
HEALTH_PATH="${HEALTH_PATH:-/healthz}"
READY_PATH="${READY_PATH:-/readyz}"
HEALTH_MAX_SECONDS="${HEALTH_MAX_SECONDS:-2}"
HEALTH_STARTUP_TIMEOUT="${HEALTH_STARTUP_TIMEOUT:-90}"
HEALTH_SOAK_SECONDS="${HEALTH_SOAK_SECONDS:-75}"
HEALTH_CONSECUTIVE="${HEALTH_CONSECUTIVE:-5}"
HEALTH_INTERVAL_SECONDS="${HEALTH_INTERVAL_SECONDS:-2}"
READY_CONSECUTIVE="${READY_CONSECUTIVE:-2}"
DRAIN_SECONDS="${DRAIN_SECONDS:-45}"
STOP_TIMEOUT_SECONDS="${STOP_TIMEOUT_SECONDS:-25}"
PUBLIC_HEALTH_URL="${PUBLIC_HEALTH_URL:-https://api.suprah-app.com/healthz}"
SKIP_PUBLIC_HEALTH="${SKIP_PUBLIC_HEALTH:-0}"
SKIP_STACK_UPDATE="${SKIP_STACK_UPDATE:-0}"
SKIP_IMAGE_PULL="${SKIP_IMAGE_PULL:-0}"
API_MEMORY_LIMIT="${API_MEMORY_LIMIT:-2048m}"
API_MEMORY_RESERVATION="${API_MEMORY_RESERVATION:-512m}"
LOCK_FILE="${LOCK_FILE:-$STATE_DIR/deploy.lock}"
CURL_IMAGE="${CURL_IMAGE:-curlimages/curl:8.11.1}"
API_HEALTH_CMD="${API_HEALTH_CMD:-curl -f http://localhost:5000/healthz}"
APP_NETWORK=""

LEGACY_API_CONTAINER="actionauto-api"
BLUE_API_CONTAINER="actionauto-api-blue"
GREEN_API_CONTAINER="actionauto-api-green"

log() {
  printf '%s %s\n' "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" "$*"
}

die() {
  log "ERROR: $*"
  exit 1
}

have_cmd() {
  command -v "$1" >/dev/null 2>&1
}

init_docker() {
  if have_cmd docker && docker info >/dev/null 2>&1; then
    DOCKER=(docker)
  elif have_cmd sudo && sudo docker info >/dev/null 2>&1; then
    DOCKER=(sudo docker)
  else
    die "Docker is not available"
  fi

  if "${DOCKER[@]}" compose version >/dev/null 2>&1; then
    COMPOSE=("${DOCKER[@]}" compose)
  elif have_cmd docker-compose; then
    COMPOSE=(docker-compose)
  else
    die "Docker Compose is not available"
  fi
}

docker_cmd() {
  "${DOCKER[@]}" "$@"
}

compose_cmd() {
  "${COMPOSE[@]}" --env-file "$ENV_FILE" -f "$COMPOSE_FILE" "$@"
}

container_running() {
  local name="$1"
  local state
  state="$(docker_cmd inspect -f '{{.State.Running}}' "$name" 2>/dev/null || true)"
  [[ "$state" == "true" ]]
}

ensure_app_network() {
  if [[ -z "$APP_NETWORK" ]]; then
    APP_NETWORK="$(discover_network)"
  fi
}

ensure_curl_image() {
  if ! docker_cmd image inspect "$CURL_IMAGE" >/dev/null 2>&1; then
    log "Pulling $CURL_IMAGE for health checks"
    docker_cmd pull "$CURL_IMAGE" >/dev/null
  fi
}

container_image() {
  local name="$1"
  docker_cmd inspect -f '{{.Config.Image}}' "$name"
}

ensure_state_dir() {
  mkdir -p "$STATE_DIR"
}

acquire_lock() {
  ensure_state_dir
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    die "Another deploy or rollback holds $LOCK_FILE"
  fi
}

read_state() {
  local key="$1"
  local file="$STATE_DIR/$key"
  if [[ -f "$file" ]]; then
    head -n 1 "$file" | tr -d '\r' | sed 's/^[[:space:]]*//; s/[[:space:]]*$//'
  fi
}

write_state() {
  local key="$1"
  local value="$2"
  ensure_state_dir
  printf '%s\n' "$value" > "$STATE_DIR/$key"
}

color_container() {
  case "$1" in
    blue) printf '%s\n' "$BLUE_API_CONTAINER" ;;
    green) printf '%s\n' "$GREEN_API_CONTAINER" ;;
    legacy) printf '%s\n' "$LEGACY_API_CONTAINER" ;;
    *) die "Unknown color: $1" ;;
  esac
}

opposite_color() {
  case "$1" in
    blue) printf '%s\n' "green" ;;
    green|legacy|"") printf '%s\n' "blue" ;;
    *) die "Unknown active color: $1" ;;
  esac
}

detect_active_host() {
  local recorded upstream_host
  recorded="$(read_state active_host || true)"
  if [[ -n "$recorded" ]] && container_running "$recorded"; then
    printf '%s\n' "$recorded"
    return
  fi

  if [[ -f "$UPSTREAM_FILE" ]]; then
    upstream_host="$(awk '/server / { gsub(/;/, "", $2); split($2, parts, ":"); print parts[1]; exit }' "$UPSTREAM_FILE")"
    if [[ -n "$upstream_host" ]] && container_running "$upstream_host"; then
      printf '%s\n' "$upstream_host"
      return
    fi
  fi

  if container_running "$BLUE_API_CONTAINER"; then
    printf '%s\n' "$BLUE_API_CONTAINER"
    return
  fi
  if container_running "$GREEN_API_CONTAINER"; then
    printf '%s\n' "$GREEN_API_CONTAINER"
    return
  fi
  if container_running "$LEGACY_API_CONTAINER"; then
    printf '%s\n' "$LEGACY_API_CONTAINER"
    return
  fi

  printf '%s\n' ""
}

host_to_color() {
  case "$1" in
    "$BLUE_API_CONTAINER") printf '%s\n' "blue" ;;
    "$GREEN_API_CONTAINER") printf '%s\n' "green" ;;
    "$LEGACY_API_CONTAINER") printf '%s\n' "legacy" ;;
    "") printf '%s\n' "" ;;
    *) printf '%s\n' "custom" ;;
  esac
}

discover_network() {
  local network=""
  if container_running "$NGINX_CONTAINER"; then
    # shellcheck disable=SC2016
    network="$(docker_cmd inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$NGINX_CONTAINER")"
  fi
  if [[ -z "$network" ]] && container_running "$LEGACY_API_CONTAINER"; then
    # shellcheck disable=SC2016
    network="$(docker_cmd inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$LEGACY_API_CONTAINER")"
  fi
  if [[ -z "$network" ]]; then
    network="$(docker_cmd network ls --format '{{.Name}}' | awk '/app-network$/ { print; exit }')"
  fi
  [[ -n "$network" ]] || die "Could not find the Docker app network"
  printf '%s\n' "$network"
}

discover_uploads_volume() {
  local volume=""
  local candidate
  for candidate in "$LEGACY_API_CONTAINER" "$BLUE_API_CONTAINER" "$GREEN_API_CONTAINER"; do
    if docker_cmd inspect "$candidate" >/dev/null 2>&1; then
      volume="$(docker_cmd inspect -f '{{range .Mounts}}{{if eq .Destination "/app/ftp-uploads"}}{{.Name}}{{end}}{{end}}' "$candidate")"
      if [[ -n "$volume" ]]; then
        printf '%s\n' "$volume"
        return
      fi
    fi
  done
  volume="$(docker_cmd volume ls --format '{{.Name}}' | awk '/ftp-uploads$/ { print; exit }')"
  [[ -n "$volume" ]] || die "Could not find the ftp-uploads Docker volume"
  printf '%s\n' "$volume"
}

write_upstream() {
  local host="$1"
  local tmp
  tmp="$(mktemp)"
  cat > "$tmp" <<EOF
# Managed by deploy/scripts/blue-green-deploy.sh and rollback-api.sh.
# The active API container hostname is rewritten during a cutover, then nginx
# is reloaded. Do not point this at a container that is not serving traffic.
upstream suprah_api {
    server ${host}:5000;
}
EOF
  mkdir -p "$NGINX_CONF_DIR"
  cat "$tmp" > "$UPSTREAM_FILE"
  rm -f "$tmp"
}

nginx_test_and_reload() {
  container_running "$NGINX_CONTAINER" || die "Nginx container $NGINX_CONTAINER is not running"
  docker_cmd exec "$NGINX_CONTAINER" nginx -t
  docker_cmd exec "$NGINX_CONTAINER" nginx -s reload
}

ensure_nginx_uses_upstream() {
  local dump
  container_running "$NGINX_CONTAINER" || die "Nginx container $NGINX_CONTAINER is not running"
  dump="$(docker_cmd exec "$NGINX_CONTAINER" nginx -T 2>/dev/null || true)"
  if ! grep -q 'upstream suprah_api' <<<"$dump"; then
    die "Nginx is not using the blue-green upstream. Confirm $NGINX_CONF_DIR is mounted at /etc/nginx/conf.d and reload nginx after syncing deploy/nginx/conf.d."
  fi
}

http_get_timed() {
  local url="$1"
  local body_file="$2"
  local timeout="${3:-5}"
  local output status_line
  if [[ "$url" == http://127.0.0.1:* || "$url" == https://* || "$url" == http://localhost:* ]]; then
    curl -sS -o "$body_file" -w '%{http_code} %{time_total}' --max-time "$timeout" "$url"
    return
  fi

  ensure_app_network
  ensure_curl_image
  output="$(docker_cmd run --rm --network "$APP_NETWORK" "$CURL_IMAGE" -sS --max-time "$timeout" -w '\n%{http_code} %{time_total}' "$url")"
  status_line="${output##*$'\n'}"
  printf '%s' "${output%$'\n'*}" > "$body_file"
  printf '%s\n' "$status_line"
}

json_has_ok_status() {
  local body_file="$1"
  grep -Eq '"status"[[:space:]]*:[[:space:]]*"ok"' "$body_file"
}

readyz_dependencies_ok() {
  local body_file="$1"
  grep -Eq '"mongodb"[[:space:]]*:[[:space:]]*"connected"' "$body_file" || return 1
  if grep -Eq '"redis"[[:space:]]*:[[:space:]]*"disconnected"' "$body_file"; then
    return 1
  fi
  if grep -Eq '"redis"[[:space:]]*:[[:space:]]*"error"' "$body_file"; then
    return 1
  fi
  return 0
}

latency_ok() {
  local seconds="$1"
  awk -v got="$seconds" -v max="$HEALTH_MAX_SECONDS" 'BEGIN { exit !(got + 0 <= max + 0) }'
}

check_healthz_once() {
  local base_url="$1"
  local body http_code elapsed result
  body="$(mktemp)"
  result="$(http_get_timed "${base_url}${HEALTH_PATH}" "$body" 5 || true)"
  http_code="${result%% *}"
  elapsed="${result##* }"
  if [[ "$http_code" != "200" ]]; then
    log "healthz failed: http=${http_code:-none} time=${elapsed:-n/a}s url=${base_url}${HEALTH_PATH}"
    rm -f "$body"
    return 1
  fi
  if ! json_has_ok_status "$body"; then
    log "healthz failed: response was not status=ok"
    rm -f "$body"
    return 1
  fi
  if ! latency_ok "$elapsed"; then
    log "healthz failed: ${elapsed}s exceeded ${HEALTH_MAX_SECONDS}s"
    rm -f "$body"
    return 1
  fi
  rm -f "$body"
  log "healthz ok in ${elapsed}s"
  return 0
}

check_readyz_once() {
  local base_url="$1"
  local body http_code elapsed result
  body="$(mktemp)"
  result="$(http_get_timed "${base_url}${READY_PATH}" "$body" 5 || true)"
  http_code="${result%% *}"
  elapsed="${result##* }"
  if [[ "$http_code" != "200" ]]; then
    log "readyz failed: http=${http_code:-none} time=${elapsed:-n/a}s"
    rm -f "$body"
    return 1
  fi
  if ! readyz_dependencies_ok "$body"; then
    log "readyz failed: MongoDB or Redis was not ready"
    rm -f "$body"
    return 1
  fi
  if ! latency_ok "$elapsed"; then
    log "readyz failed: ${elapsed}s exceeded ${HEALTH_MAX_SECONDS}s"
    rm -f "$body"
    return 1
  fi
  rm -f "$body"
  log "readyz ok in ${elapsed}s"
  return 0
}

wait_for_startup() {
  local base_url="$1"
  local deadline=$((SECONDS + HEALTH_STARTUP_TIMEOUT))
  log "Waiting up to ${HEALTH_STARTUP_TIMEOUT}s for ${base_url}${HEALTH_PATH}"
  while (( SECONDS < deadline )); do
    if check_healthz_once "$base_url"; then
      return 0
    fi
    sleep 2
  done
  return 1
}

run_health_gate() {
  local base_url="$1"
  local i soak_deadline consecutive

  wait_for_startup "$base_url" || return 1

  log "Soaking for ${HEALTH_SOAK_SECONDS}s so a slow background sweep cannot hide behind a first healthy response"
  soak_deadline=$((SECONDS + HEALTH_SOAK_SECONDS))
  while (( SECONDS < soak_deadline )); do
    check_healthz_once "$base_url" || return 1
    sleep "$HEALTH_INTERVAL_SECONDS"
  done

  consecutive=0
  for (( i = 1; i <= HEALTH_CONSECUTIVE; i++ )); do
    check_healthz_once "$base_url" || return 1
    consecutive=$((consecutive + 1))
    if (( i < HEALTH_CONSECUTIVE )); then
      sleep "$HEALTH_INTERVAL_SECONDS"
    fi
  done
  log "Passed ${consecutive} consecutive healthz checks"

  for (( i = 1; i <= READY_CONSECUTIVE; i++ )); do
    check_readyz_once "$base_url" || return 1
    if (( i < READY_CONSECUTIVE )); then
      sleep "$HEALTH_INTERVAL_SECONDS"
    fi
  done

  check_healthz_once "$base_url" || return 1
  log "Health gate passed for ${base_url}"
  return 0
}

container_base_url() {
  local name="$1"
  printf 'http://%s:5000\n' "$name"
}

published_port_for_color() {
  case "$1" in
    blue) printf '%s\n' "5001" ;;
    green) printf '%s\n' "5002" ;;
    *) printf '%s\n' "" ;;
  esac
}

start_api_container() {
  local color="$1"
  local image="$2"
  local name network volume host_port
  name="$(color_container "$color")"
  network="$(discover_network)"
  volume="$(discover_uploads_volume)"
  host_port="$(published_port_for_color "$color")"

  [[ -f "$ENV_FILE" ]] || die "Env file $ENV_FILE was not found"
  [[ -n "$host_port" ]] || die "Color $color has no localhost port mapping"

  if docker_cmd inspect "$name" >/dev/null 2>&1; then
    log "Removing leftover container $name"
    docker_cmd rm -f "$name" >/dev/null
  fi

  log "Starting $name from $image on network $network"
  docker_cmd run -d \
    --name "$name" \
    --restart unless-stopped \
    --network "$network" \
    --network-alias "$name" \
    --env-file "$ENV_FILE" \
    -e PORT=5000 \
    -e NODE_ENV=production \
    -e REDIS_HOST=redis \
    -e REDIS_PORT=6379 \
    -v "${volume}:/app/ftp-uploads" \
    -p "127.0.0.1:${host_port}:5000" \
    --memory "$API_MEMORY_LIMIT" \
    --memory-reservation "$API_MEMORY_RESERVATION" \
    --log-driver json-file \
    --log-opt max-size=50m \
    --log-opt max-file=3 \
    --health-cmd "$API_HEALTH_CMD" \
    --health-interval 30s \
    --health-timeout 10s \
    --health-retries 3 \
    --health-start-period 40s \
    "$image" >/dev/null
}

stop_container_gracefully() {
  local name="$1"
  if docker_cmd inspect "$name" >/dev/null 2>&1; then
    log "Stopping $name with a ${STOP_TIMEOUT_SECONDS}s grace period"
    docker_cmd stop -t "$STOP_TIMEOUT_SECONDS" "$name" >/dev/null || true
    docker_cmd rm -f "$name" >/dev/null || true
  fi
}

pull_image_if_needed() {
  local image="$1"
  if [[ "$SKIP_IMAGE_PULL" == "1" ]]; then
    docker_cmd image inspect "$image" >/dev/null 2>&1 || die "Image $image is not present locally and SKIP_IMAGE_PULL=1"
    return
  fi
  log "Pulling $image"
  docker_cmd pull "$image"
}

record_success() {
  local new_host="$1"
  local new_image="$2"
  local new_sha="$3"
  local previous_host="$4"
  local previous_image="$5"
  local previous_sha="$6"

  write_state active_host "$new_host"
  write_state active_color "$(host_to_color "$new_host")"
  write_state current_image "$new_image"
  write_state current_sha "$new_sha"
  if [[ -n "$previous_image" ]]; then
    write_state previous_image "$previous_image"
  fi
  if [[ -n "$previous_sha" ]]; then
    write_state previous_sha "$previous_sha"
  fi
  if [[ -n "$previous_host" ]]; then
    write_state previous_host "$previous_host"
  fi

  if [[ -n "$new_sha" ]]; then
    ensure_state_dir
    {
      printf '%s\n' "$new_sha"
      if [[ -f "$STATE_DIR/sha_history" ]]; then
        grep -vx "$new_sha" "$STATE_DIR/sha_history" || true
      fi
    } | awk 'NF && !seen[$0]++' | head -n "$KEEP_API_IMAGES" > "$STATE_DIR/sha_history.tmp"
    mv "$STATE_DIR/sha_history.tmp" "$STATE_DIR/sha_history"
  fi
}

prune_old_api_images() {
  local keep_file image repo_tag
  keep_file="$(mktemp)"
  {
    read_state current_image || true
    read_state previous_image || true
    if [[ -f "$STATE_DIR/sha_history" ]]; then
      while IFS= read -r sha; do
        [[ -n "$sha" ]] && printf '%s:%s\n' "$API_IMAGE_REPO" "$sha"
      done < "$STATE_DIR/sha_history"
    fi
    printf '%s:latest\n' "$API_IMAGE_REPO"
    docker_cmd ps --format '{{.Image}}'
  } | awk 'NF && !seen[$0]++' > "$keep_file"

  log "Keeping API images:"
  cat "$keep_file"

  while IFS= read -r repo_tag; do
    [[ -n "$repo_tag" ]] || continue
    image="$repo_tag"
    if grep -Fxq "$image" "$keep_file"; then
      continue
    fi
    if docker_cmd ps -a --format '{{.Image}}' | grep -Fxq "$image"; then
      continue
    fi
    log "Removing unused API image $image"
    docker_cmd rmi "$image" >/dev/null 2>&1 || true
  done < <(docker_cmd images --format '{{.Repository}}:{{.Tag}}' | awk -v repo="$API_IMAGE_REPO" '$0 ~ "^" repo ":" && $0 !~ /:<none>$/')

  docker_cmd image prune -f >/dev/null
  rm -f "$keep_file"
}

verify_public_health() {
  if [[ "$SKIP_PUBLIC_HEALTH" == "1" ]]; then
    log "Skipping public health check"
    return 0
  fi
  local i public_base
  public_base="${PUBLIC_HEALTH_URL%/}"
  public_base="${public_base%/healthz}"
  for (( i = 1; i <= 5; i++ )); do
    if check_healthz_once "$public_base"; then
      return 0
    fi
    sleep 2
  done
  return 1
}

update_non_api_stack() {
  if [[ "$SKIP_STACK_UPDATE" == "1" ]]; then
    log "Skipping non-API stack update"
    return 0
  fi

  log "Updating Redis, FTP, nginx, certbot, and monitoring without recreating the API"
  compose_cmd pull redis ftp-worker nginx certbot beszel beszel-agent || true
  compose_cmd up -d --no-deps --no-recreate redis ftp-worker nginx certbot beszel beszel-agent
  compose_cmd up -d --no-deps ftp-worker
}
