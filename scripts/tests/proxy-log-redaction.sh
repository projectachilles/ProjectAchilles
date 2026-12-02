#!/usr/bin/env bash
# Checks that the two proxies of a server install keep the OIDC sign-in
# callback's one-time values out of their access logs.
#
# The identity provider sends the browser to
#   GET /api/auth/oidc/callback?code=…&state=…[&session_state=…&iss=…]
# Caddy (deploy/caddy/Caddyfile) and the frontend's nginx (frontend/nginx.conf)
# both log every request, and those logs are what `docker compose logs` shows.
#
# What it runs, all in throwaway containers on an internal Docker network of
# its own (no published port, no way out of the host):
#   - a stub backend, network alias `backend`, port 3000 (`caddy respond`);
#   - nginx with the repository's nginx.conf and docker-entrypoint.sh, network
#     alias `frontend`, in the entrypoint's default mode (the server install's);
#   - Caddy with the repository's Caddyfile, unchanged, an empty rendered/
#     folder (its imports are globs, so nothing to import is fine) and
#     ACHILLES_DOMAIN=http://:8080, so the site is plain HTTP and no
#     certificate is ever requested;
#   - nginx again in the entrypoint's two other modes (BACKEND_HOST set;
#     VITE_API_URL set, which deletes the /api/ and /ws blocks), each checked
#     with `nginx -t` and asked the same two requests directly.
# The break-glass link (GET /api/auth/break-glass?t=<one-time token>) is
# asked too, with a 43-character base64url marker as the token, then its
# page's button (POST /api/auth/break-glass, the marker in the body) with the
# link as its Referer, as a browser that ignored the page's strict-origin
# policy would send it; the marker must be in no log, and both requests must
# still be logged. nginx must answer the break-glass path with Referrer-Policy
# strict-origin (never no-referrer, under which the button's POST would carry
# `Origin: null` and be refused) and keep the server's other security headers
# there.
# Requests: the callback with test values SECRET1, SECRET2, SECRET3 and an
# `iss` of idp.example, then an ordinary request, /api/health?probe=VISIBLE.
# A proxy fails when its log holds any test value or `idp.example`, when the
# ordinary request's query is missing, or when the callback was not logged.
#
# Then the upstreams are stopped and both sign-in paths are asked again:
# no container's whole log (error logs included) may hold a test value, the
# nginx access lines keep a 502 and Caddy still writes its error line.
#
# Needs Docker and the images below already on the machine: nothing is pulled.
# Without them it prints why and exits 77 (skipped), so a caller can tell a
# skip from a pass. Everything it starts is removed on every exit path.
#
# Not run in CI: no workflow has a runner for it. Run it by hand after
# changing either proxy's config:
#   scripts/tests/proxy-log-redaction.sh
set -euo pipefail

SKIP=77
CADDY_IMAGE="${CADDY_IMAGE:-caddy:2.10.0-alpine}"
NGINX_IMAGE="${NGINX_IMAGE:-nginx:alpine}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
CADDYFILE="${REPO_ROOT}/deploy/caddy/Caddyfile"
NGINX_CONF="${REPO_ROOT}/frontend/nginx.conf"
ENTRYPOINT="${REPO_ROOT}/frontend/docker-entrypoint.sh"

CALLBACK='/api/auth/oidc/callback?code=SECRET1&state=SECRET2&session_state=SECRET3&iss=https%3A%2F%2Fidp.example'
ORDINARY='/api/health?probe=VISIBLE'
BG_MARKER='Zk3_-Qx9LmN2vB7tR4yH8cWdE1uJ5aGpS0oXiKfTzYq'
[ "${#BG_MARKER}" -eq 43 ] || { echo "BG_MARKER must be 43 characters" >&2; exit 2; }
BREAKGLASS="/api/auth/break-glass?t=${BG_MARKER}"
# The same link with doubled slashes, which the backend routes too.
BREAKGLASS_SLASHES="//api/auth//break-glass?t=${BG_MARKER}"

skip() { echo "SKIP: $*" >&2; exit "$SKIP"; }

command -v docker >/dev/null 2>&1 || skip "docker is not installed"
docker info >/dev/null 2>&1 || skip "the Docker daemon is not reachable"
for image in "$CADDY_IMAGE" "$NGINX_IMAGE"; do
  docker image inspect "$image" >/dev/null 2>&1 \
    || skip "image ${image} is not on this machine (this check never pulls)"
done

RUN_ID="pa-logtest-$$-${RANDOM}"
NET="${RUN_ID}-net"
WORK=""
CONTAINERS=()

cleanup() {
  # A second Ctrl-C must not cut the clean-up short.
  trap '' INT TERM HUP
  if [ "${#CONTAINERS[@]}" -gt 0 ]; then
    docker rm -f "${CONTAINERS[@]}" >/dev/null 2>&1 || true
  fi
  docker network rm "$NET" >/dev/null 2>&1 || true
  if [ -n "$WORK" ]; then rm -rf -- "$WORK"; fi
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP

WORK="$(mktemp -d)"
mkdir -p "${WORK}/rendered"
chmod 0755 "$WORK" "${WORK}/rendered"

docker network create --internal "$NET" >/dev/null

# start NAME ALIAS IMAGE [docker run options…] -- COMMAND…
start() {
  local name="$1" alias="$2" image="$3"
  shift 3
  local opts=()
  while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do opts+=("$1"); shift; done
  shift
  CONTAINERS+=("$name")
  docker run -d --pull=never --name "$name" --network "$NET" \
    ${alias:+--network-alias "$alias"} "${opts[@]}" "$image" "$@" >/dev/null
}

# The frontend image's own steps: the config copied to conf.d/default.conf,
# then the entrypoint (which edits it with sed) runs the command.
nginx_cmd='cp /src/nginx.conf /etc/nginx/conf.d/default.conf && exec sh /src/docker-entrypoint.sh nginx -g "daemon off;"'
start_nginx() {
  local name="$1" alias="$2"
  shift 2
  start "$name" "$alias" "$NGINX_IMAGE" \
    -v "${NGINX_CONF}:/src/nginx.conf:ro" -v "${ENTRYPOINT}:/src/docker-entrypoint.sh:ro" \
    --entrypoint sh "$@" -- -c "$nginx_cmd"
}

# get CONTAINER URL: one request from inside the container, answer discarded.
get() { docker exec "$1" wget -q -T 5 -O /dev/null "$2" >/dev/null 2>&1 || true; }

# post_bg CONTAINER BASE: the break-glass page's button, the token in the
# body and the link it came from as the Referer.
post_bg() {
  docker exec "$1" wget -q -T 5 -O /dev/null \
    --header "Referer: $2${BREAKGLASS}" \
    --header 'Content-Type: application/x-www-form-urlencoded' \
    --post-data "t=${BG_MARKER}" "$2/api/auth/break-glass" >/dev/null 2>&1 || true
}

wait_ready() {
  local name="$1" url="$2" _
  for _ in $(seq 1 50); do
    if docker exec "$name" wget -q -T 2 -O /dev/null "$url" >/dev/null 2>&1; then return 0; fi
    if [ "$(docker inspect -f '{{.State.Running}}' "$name" 2>/dev/null)" != true ]; then break; fi
    sleep 0.2
  done
  echo "FAIL: ${name} did not answer ${url}; its log:" >&2
  docker logs "$name" >&2 2>&1 || true
  return 1
}

FAILED=0
pass() { echo "  PASS $*"; }
fail() { echo "  FAIL $*"; FAILED=1; }

# check LABEL CONTAINER CALLBACK_PATTERN BREAKGLASS_PATTERN POST_PATTERN: the
# container's whole log, judged.
check_log() {
  local label="$1" name="$2" logged_pattern="$3" bg_pattern="$4" post_pattern="$5" log
  # Give the last request's log line time to be written.
  sleep 0.5
  log="$(docker logs "$name" 2>&1)"
  echo "== ${label}: log lines for the three requests"
  printf '%s\n' "$log" | grep -E 'oidc/callback|break-glass|probe=' || echo "  (none)"
  local value
  for value in SECRET1 SECRET2 SECRET3 idp.example "$BG_MARKER"; do
    if printf '%s\n' "$log" | grep -q -- "$value"; then
      fail "${label}: the log holds ${value}"
    else
      pass "${label}: no ${value}"
    fi
  done
  if printf '%s\n' "$log" | grep -q -- 'probe=VISIBLE'; then
    pass "${label}: an ordinary request's query is logged"
  else
    fail "${label}: an ordinary request's query (probe=VISIBLE) is missing"
  fi
  if printf '%s\n' "$log" | grep -qE -- "$logged_pattern"; then
    pass "${label}: the callback request is logged, redacted"
  else
    fail "${label}: no redacted callback line (/${logged_pattern}/)"
  fi
  if printf '%s\n' "$log" | grep -qE -- "$bg_pattern"; then
    pass "${label}: the break-glass request is logged, redacted"
  else
    fail "${label}: no redacted break-glass line (/${bg_pattern}/)"
  fi
  if printf '%s\n' "$log" | grep -qE -- "$post_pattern"; then
    pass "${label}: the break-glass POST is logged"
  else
    fail "${label}: no break-glass POST line (/${post_pattern}/)"
  fi
}

# check_headers LABEL CONTAINER URL: the security headers nginx sends on the
# break-glass path (wget -S prints the answer's headers).
check_headers() {
  local label="$1" headers h
  headers="$(docker exec "$2" wget -S -q -T 5 -O /dev/null "$3" 2>&1 | tr -d '\r' || true)"
  for h in 'Referrer-Policy: strict-origin' 'X-Frame-Options: SAMEORIGIN' 'X-Content-Type-Options: nosniff'; do
    if printf '%s\n' "$headers" | grep -qi -- "^ *${h}$"; then
      pass "${label}: ${h}"
    else
      fail "${label}: no ${h}"
    fi
  done
  if printf '%s\n' "$headers" | grep -qiE 'strict-origin-when-cross-origin|no-referrer'; then
    fail "${label}: another Referrer-Policy is sent on the break-glass path too"
  else
    pass "${label}: only strict-origin"
  fi
}

# check_config LABEL CONTAINER: nginx -t on the config the entrypoint left.
check_config() {
  local out
  if out="$(docker exec "$2" nginx -t 2>&1)"; then
    pass "$1: nginx -t"
  else
    fail "$1: nginx -t"
    printf '%s\n' "$out"
  fi
}

echo "Proxy log redaction check (${CADDY_IMAGE}, ${NGINX_IMAGE})"

# The stub's shell keeps the container up when its listener is killed, so the
# later "backend down" step is a refused connection (an instant 502), not a
# hang on an address nobody answers.
start "${RUN_ID}-backend" backend "$CADDY_IMAGE" --entrypoint sh -- \
  -c 'caddy respond --listen :3000 ok & echo $! > /tmp/stub.pid; while :; do sleep 1; done'

# Server install topology: Caddy -> nginx (frontend:80) -> backend:3000.
start_nginx "${RUN_ID}-frontend" frontend
start "${RUN_ID}-caddy" "" "$CADDY_IMAGE" \
  -e ACHILLES_DOMAIN='http://:8080' \
  -v "${CADDYFILE}:/etc/caddy/Caddyfile:ro" -v "${WORK}/rendered:/etc/caddy/rendered:ro" \
  -- caddy run --config /etc/caddy/Caddyfile --adapter caddyfile

# nginx in the entrypoint's other two modes, asked directly.
start_nginx "${RUN_ID}-nginx-backend-host" "" -e BACKEND_HOST=backend -e BACKEND_PORT=3000
start_nginx "${RUN_ID}-nginx-direct-cors" "" -e VITE_API_URL=https://api.example.test

wait_ready "${RUN_ID}-caddy" "http://127.0.0.1:8080${ORDINARY%%\?*}?ready=1"
wait_ready "${RUN_ID}-nginx-backend-host" "http://127.0.0.1:80/?ready=1"
wait_ready "${RUN_ID}-nginx-direct-cors" "http://127.0.0.1:80/?ready=1"

for path in "$CALLBACK" "$BREAKGLASS" "$BREAKGLASS_SLASHES" "$ORDINARY"; do
  get "${RUN_ID}-caddy" "http://127.0.0.1:8080${path}"
  get "${RUN_ID}-nginx-backend-host" "http://127.0.0.1:80${path}"
  get "${RUN_ID}-nginx-direct-cors" "http://127.0.0.1:80${path}"
done
post_bg "${RUN_ID}-caddy" "http://127.0.0.1:8080"
post_bg "${RUN_ID}-nginx-backend-host" "http://127.0.0.1:80"
post_bg "${RUN_ID}-nginx-direct-cors" "http://127.0.0.1:80"

# Caddy keeps the line's format and replaces the four parameters' values.
check_log "caddy" "${RUN_ID}-caddy" '/api/auth/oidc/callback\?[^ "]*code=REDACTED' \
  '/api/auth/break-glass\?t=REDACTED' '"method": ?"POST".*"uri": ?"/api/auth/break-glass"'
# nginx drops the callback's and the break-glass link's whole query, in the
# request line and in the Referer.
NGINX_REDACTED='"GET /api/auth/oidc/callback\?\[redacted\] HTTP/1\.1"'
NGINX_BG_REDACTED='"GET /api/auth/break-glass\?\[redacted\] HTTP/1\.1"'
NGINX_POST='"POST /api/auth/break-glass HTTP/1\.1" [0-9]+ [0-9]+ "http://127\.0\.0\.1(:80)?/api/auth/break-glass\?\[redacted\]"'
check_log "nginx (default mode, behind Caddy)" "${RUN_ID}-frontend" "$NGINX_REDACTED" "$NGINX_BG_REDACTED" \
  '"POST /api/auth/break-glass HTTP/1\.1" [0-9]+ [0-9]+ "http://127\.0\.0\.1:8080/api/auth/break-glass\?\[redacted\]"'
check_config "nginx (default mode)" "${RUN_ID}-frontend"
check_headers "nginx (default mode)" "${RUN_ID}-frontend" "http://127.0.0.1:80${BREAKGLASS}"
check_log "nginx (BACKEND_HOST mode)" "${RUN_ID}-nginx-backend-host" "$NGINX_REDACTED" "$NGINX_BG_REDACTED" "$NGINX_POST"
check_config "nginx (BACKEND_HOST mode)" "${RUN_ID}-nginx-backend-host"
check_headers "nginx (BACKEND_HOST mode)" "${RUN_ID}-nginx-backend-host" "http://127.0.0.1:80${BREAKGLASS}"
check_log "nginx (VITE_API_URL mode)" "${RUN_ID}-nginx-direct-cors" "$NGINX_REDACTED" "$NGINX_BG_REDACTED" "$NGINX_POST"
check_config "nginx (VITE_API_URL mode)" "${RUN_ID}-nginx-direct-cors"
# The VITE_API_URL mode has no proxy blocks left: the entrypoint deleted the
# secret paths' location with /api/ and /ws (the stub's network has a
# `backend`, so nginx -t alone would not notice one left behind).
if docker exec "${RUN_ID}-nginx-direct-cors" grep -qE 'location (~|/api/|/ws)' /etc/nginx/conf.d/default.conf; then
  fail "nginx (VITE_API_URL mode): a proxy location was left in the config"
else
  pass "nginx (VITE_API_URL mode): no proxy location left"
fi
# The doubled-slash spelling is logged redacted too.
for name in frontend nginx-backend-host nginx-direct-cors; do
  if docker logs "${RUN_ID}-${name}" 2>&1 | grep -qE '"GET //api/auth//break-glass\?\[redacted\] HTTP/1\.1"'; then
    pass "nginx ${name}: the doubled-slash break-glass request is logged, redacted"
  else
    fail "nginx ${name}: no redacted line for the doubled-slash break-glass request"
  fi
done

# Upstream unreachable: the proxies' error logs must not carry the secrets
# either. First the backend's listener is killed (nginx answers 502 and writes its
# error log line), then the frontend (Caddy cannot reach its upstream and
# writes its own error line). Every container's whole log (stdout and
# stderr) is judged.
echo "== upstream unreachable"
docker exec "${RUN_ID}-backend" sh -c 'kill "$(cat /tmp/stub.pid)"'
sleep 0.5
for path in "$CALLBACK" "$BREAKGLASS"; do
  get "${RUN_ID}-frontend" "http://127.0.0.1:80${path}"
  get "${RUN_ID}-nginx-backend-host" "http://127.0.0.1:80${path}"
  get "${RUN_ID}-nginx-direct-cors" "http://127.0.0.1:80${path}"
  get "${RUN_ID}-caddy" "http://127.0.0.1:8080${path}"
done
docker stop "${RUN_ID}-frontend" >/dev/null
# A Referer holding a secret (the error line carries the request's headers).
for path in "$CALLBACK" "$BREAKGLASS"; do
  docker exec "${RUN_ID}-caddy" wget -q -T 5 -O /dev/null \
    --header "Referer: http://referrer.example/?code=REFSECRET" \
    "http://127.0.0.1:8080${path}" >/dev/null 2>&1 || true
done
sleep 0.5
for name in backend frontend caddy nginx-backend-host nginx-direct-cors; do
  log="$(docker logs "${RUN_ID}-${name}" 2>&1)"
  for value in SECRET1 SECRET2 SECRET3 REFSECRET idp.example "$BG_MARKER"; do
    if printf '%s\n' "$log" | grep -q -- "$value"; then
      fail "unreachable upstream, ${name}: the log holds ${value}"
      printf '%s\n' "$log" | grep -- "$value" | head -3
    else
      pass "unreachable upstream, ${name}: no ${value}"
    fi
  done
done
for name in frontend nginx-backend-host; do
  log="$(docker logs "${RUN_ID}-${name}" 2>&1)"
  echo "-- ${name}: lines for the failed requests"
  printf '%s\n' "$log" | grep -E 'GET /api/auth/' | tail -4 || true
  for route in oidc/callback break-glass; do
    if printf '%s\n' "$log" | grep -qE -- "\"GET /api/auth/${route}\?\[redacted\] HTTP/1\.1\" 502"; then
      pass "unreachable upstream, ${name}: ${route} logged, redacted, 502"
    else
      fail "unreachable upstream, ${name}: no redacted 502 line for ${route}"
    fi
  done
done
log="$(docker logs "${RUN_ID}-caddy" 2>&1)"
echo "== caddy lines for the failed requests"
printf '%s\n' "$log" | grep -E 'http\.log\.error' | head -3 || true
if printf '%s\n' "$log" | grep -q 'http\.log\.error'; then
  pass "unreachable upstream, caddy: the error line is still written"
else
  fail "unreachable upstream, caddy: no error line"
fi
for route in oidc/callback break-glass; do
  if printf '%s\n' "$log" | grep -E -- "/api/auth/${route}" | grep -qE -- '"status": ?50[23]'; then
    pass "unreachable upstream, caddy: ${route} logged with a 502/503 status"
  else
    fail "unreachable upstream, caddy: no 502/503 line for ${route}"
  fi
done

if [ "$FAILED" -ne 0 ]; then
  echo "FAILED"
  exit 1
fi
echo "PASSED"
