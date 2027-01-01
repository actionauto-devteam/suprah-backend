#!/usr/bin/env bash
# Local Docker simulation of the blue-green swap and a failed-health rollback.
# This never talks to the production VPS.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SIM_ROOT="${SIM_ROOT:-/tmp/suprah-blue-green-sim}"
NETWORK="suprah-sim-network"
NGINX_NAME="actionauto-nginx"
CURL_IMAGE="curlimages/curl:8.11.1"

if ! docker info >/dev/null 2>&1; then
  echo "Docker is not available to this user. Re-run with sudo if needed." >&2
  exit 1
fi

cleanup() {
  docker rm -f actionauto-api actionauto-api-blue actionauto-api-green "$NGINX_NAME" >/dev/null 2>&1 || true
  docker network rm "$NETWORK" >/dev/null 2>&1 || true
  docker volume rm suprah-sim-ftp-uploads >/dev/null 2>&1 || true
}

trap cleanup EXIT

wait_http() {
  local url="$1"
  local _
  for _ in $(seq 1 30); do
    if curl -fsS --max-time 3 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
  done
  echo "Timed out waiting for $url" >&2
  return 1
}

echo "== Preparing simulation workspace =="
cleanup
rm -rf "$SIM_ROOT"
mkdir -p "$SIM_ROOT/deploy/nginx/conf.d" "$SIM_ROOT/deploy/scripts" "$SIM_ROOT/deploy/state"
cp "$ROOT/deploy/scripts/lib.sh" "$ROOT/deploy/scripts/blue-green-deploy.sh" "$ROOT/deploy/scripts/rollback-api.sh" "$SIM_ROOT/deploy/scripts/"
cp "$ROOT/deploy/scripts/sim/nginx-default.conf" "$SIM_ROOT/deploy/nginx/conf.d/default.conf"
cp "$ROOT/deploy/nginx/conf.d/00-api-upstream.conf" "$SIM_ROOT/deploy/nginx/conf.d/00-api-upstream.conf"
cat > "$SIM_ROOT/.env" <<'EOF'
NODE_ENV=production
PORT=5000
EOF
cat > "$SIM_ROOT/deploy/docker-compose.prod.yml" <<'EOF'
services: {}
EOF

echo "== Building mock API image =="
cp "$ROOT/deploy/scripts/sim/mock-api.py" "$SIM_ROOT/mock-api.py"
docker build -t suprah-sim-api:base "$SIM_ROOT" -f - <<EOF
FROM python:3.12-alpine
COPY mock-api.py /mock-api.py
EXPOSE 5000
CMD ["python", "/mock-api.py"]
EOF

docker tag suprah-sim-api:base suprah-sim-api:good
docker tag suprah-sim-api:base suprah-sim-api:next
docker build -t suprah-sim-api:bad "$SIM_ROOT" -f - <<EOF
FROM python:3.12-alpine
ENV MOCK_MODE=slow
COPY mock-api.py /mock-api.py
EXPOSE 5000
CMD ["python", "/mock-api.py"]
EOF

docker network create "$NETWORK" >/dev/null
docker volume create suprah-sim-ftp-uploads >/dev/null
docker pull "$CURL_IMAGE" >/dev/null

echo "== Starting legacy API and nginx =="
docker run -d --name actionauto-api --network "$NETWORK" --network-alias actionauto-api \
  -e MOCK_NAME=legacy -e MOCK_MODE=ok \
  -v suprah-sim-ftp-uploads:/app/ftp-uploads \
  suprah-sim-api:good >/dev/null

docker run -d --name "$NGINX_NAME" --network "$NETWORK" \
  -p 18080:80 \
  -v "$SIM_ROOT/deploy/nginx/conf.d:/etc/nginx/conf.d:ro" \
  nginx:1.27-alpine >/dev/null

wait_http "http://127.0.0.1:18080/healthz"
legacy_body="$(curl -fsS http://127.0.0.1:18080/)"
echo "Legacy nginx body: $legacy_body"
echo "$legacy_body" | grep -q '"name": "legacy"'

export ACTIONAUTO_ROOT="$SIM_ROOT"
export DEPLOY_DIR="$SIM_ROOT/deploy"
export ENV_FILE="$SIM_ROOT/.env"
export COMPOSE_FILE="$SIM_ROOT/deploy/docker-compose.prod.yml"
export STATE_DIR="$SIM_ROOT/deploy/state"
export NGINX_CONTAINER="$NGINX_NAME"
export NGINX_CONF_DIR="$SIM_ROOT/deploy/nginx/conf.d"
export UPSTREAM_FILE="$SIM_ROOT/deploy/nginx/conf.d/00-api-upstream.conf"
export API_IMAGE_REPO="suprah-sim-api"
export SKIP_IMAGE_PULL=1
export SKIP_STACK_UPDATE=1
export SKIP_PUBLIC_HEALTH=0
export PUBLIC_HEALTH_URL="http://127.0.0.1:18080/healthz"
export HEALTH_STARTUP_TIMEOUT=20
export HEALTH_SOAK_SECONDS=4
export HEALTH_CONSECUTIVE=3
export HEALTH_INTERVAL_SECONDS=1
export READY_CONSECUTIVE=2
export DRAIN_SECONDS=2
export STOP_TIMEOUT_SECONDS=5
export CURL_IMAGE
export API_HEALTH_CMD="python -c \"import urllib.request; urllib.request.urlopen('http://127.0.0.1:5000/healthz')\""
export API_MEMORY_LIMIT="128m"
export API_MEMORY_RESERVATION="32m"

echo "== Successful swap from legacy to blue =="
API_IMAGE="suprah-sim-api:next" GIT_SHA="nextsha" bash "$SIM_ROOT/deploy/scripts/blue-green-deploy.sh"
swapped_body="$(curl -fsS http://127.0.0.1:18080/)"
echo "After swap nginx body: $swapped_body"
echo "$swapped_body" | grep -q '"name": "mock"'
docker inspect -f '{{.State.Running}}' actionauto-api-blue | grep -q true
if docker inspect actionauto-api >/dev/null 2>&1; then
  echo "Legacy container should have been removed after drain" >&2
  exit 1
fi
grep -q 'actionauto-api-blue:5000' "$SIM_ROOT/deploy/nginx/conf.d/00-api-upstream.conf"

echo "== Failed health gate leaves the live container in place =="
docker tag suprah-sim-api:base suprah-sim-api:good >/dev/null 2>&1 || true
docker build -t suprah-sim-api:bad "$SIM_ROOT" -f - <<EOF
FROM python:3.12-alpine
ENV MOCK_MODE=slow
COPY mock-api.py /mock-api.py
EXPOSE 5000
CMD ["python", "/mock-api.py"]
EOF
fail_log="$(mktemp)"
if API_IMAGE="suprah-sim-api:bad" GIT_SHA="badsha" bash "$SIM_ROOT/deploy/scripts/blue-green-deploy.sh" >"$fail_log" 2>&1; then
  echo "Bad image should have failed the health gate" >&2
  cat "$fail_log" >&2
  exit 1
fi
cat "$fail_log"
grep -q 'Health gate failed' "$fail_log"
fail_body="$(curl -fsS http://127.0.0.1:18080/)"
echo "After failed deploy nginx body: $fail_body"
echo "$fail_body" | grep -q '"name": "mock"'
docker inspect -f '{{.State.Running}}' actionauto-api-blue | grep -q true
if docker inspect actionauto-api-green >/dev/null 2>&1; then
  echo "Failed candidate container should have been removed" >&2
  exit 1
fi
grep -q 'actionauto-api-blue:5000' "$SIM_ROOT/deploy/nginx/conf.d/00-api-upstream.conf"

echo "== Rollback restores the previous image on the other color =="
# Record the good image as previous so rollback has a target.
printf '%s\n' "suprah-sim-api:good" > "$SIM_ROOT/deploy/state/previous_image"
printf '%s\n' "goodsha" > "$SIM_ROOT/deploy/state/previous_sha"
bash "$SIM_ROOT/deploy/scripts/rollback-api.sh"
rollback_body="$(curl -fsS http://127.0.0.1:18080/)"
echo "After rollback nginx body: $rollback_body"
docker inspect -f '{{.State.Running}}' actionauto-api-green | grep -q true
grep -q 'actionauto-api-green:5000' "$SIM_ROOT/deploy/nginx/conf.d/00-api-upstream.conf"

echo "== Simulation passed =="
cleanup
