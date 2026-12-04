#!/usr/bin/env bash
# =============================================================================
# ProjectAchilles — on-box server installer
# =============================================================================
# Installs ProjectAchilles as a publicly-reachable OR on-prem service behind a
# Caddy reverse proxy with working TLS. Run this ON the target server.
#
#   ./scripts/deploy-server.sh [--render-only] [path/to/deploy.config.env]
#
# Hybrid: reads deploy.config.env (default: repo-root/deploy.config.env) and
# prompts for any required value left blank — when running interactively. In a
# non-interactive shell (no TTY), missing required values are a hard error so
# agent-driven runs fail loudly instead of hanging.
#
# Idempotent: safe to re-run to apply config changes or upgrade.
#
# Environment (set by the achilles-installer TUI, or by hand):
#   ACHILLES_PROGRESS=1        also print machine-readable progress lines:
#                              ::phase <id> <title> | ::ok <id> | ::warn <msg>
#                              | ::fail <id> <msg>
#   ACHILLES_NONINTERACTIVE=1  never prompt, even with a TTY
#   ACHILLES_RENDER_ONLY=1     same as --render-only: write every rendered file
#                              (env files, Caddy snippets, CA, bootstrap
#                              scripts) and stop before Docker install/build/up
#   ACHILLES_FIREWALL_TEST=1   test hook: run the firewall phase even in
#                              render-only mode
#   ACHILLES_INSTALLER_BIN     achilles-installer binary, needed for
#                              TLS_MODE=achilles-ca (default: repo root)
#   ACHILLES_HOSTS_FILE_OVERRIDE  test hook: hosts file for HOSTS_ENTRY
#                              (default: /etc/hosts)
#   ACHILLES_FORCE_BUILD=1     rebuild the backend/frontend images even when
#                              images built from this commit exist
#   ACHILLES_SWITCH_AUTH_MODE=1  allow a config without AUTH_MODE=oidc to
#                              switch an OIDC install (backend/.env) to Clerk
#   ACHILLES_HEALTH_WAIT_SECONDS  test hook: how long OIDC mode waits after
#                              `up` for the backend to report healthy
#                              (default: 90)
#
# AUTH_MODE in the config picks the sign-in: clerk (the default) or oidc, which
# needs OIDC_ISSUER, OIDC_CLIENT_ID and OIDC_CLIENT_SECRET instead of the
# Clerk keys (see deploy.config.env.example).
#
# HOSTS_ENTRY=true makes the config phase keep exactly one
# "<CADDY_BIND_IP> <ACHILLES_DOMAIN> # projectachilles" line in /etc/hosts
# (replacing an older one). The values are always validated, but render-only
# never writes the hosts file (unless ACHILLES_HOSTS_FILE_OVERRIDE points it
# at a test file). Any other value leaves the file alone.
#
# Phases, in order: config, validate, docker, ca, caddy-render, backend-env,
# root-env, firewall, up, ca-export, bootstrap, renew-timer. `ca`, `bootstrap`
# and `renew-timer` run only for achilles-ca, `ca-export` only for internal,
# `firewall` only when LAN_SUBNETS is set; render-only skips docker, up,
# ca-export, renew-timer and firewall (unless ACHILLES_FIREWALL_TEST=1).
# =============================================================================
set -euo pipefail

# ---------------------------------------------------------------------------
# Paths
# ---------------------------------------------------------------------------
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
CADDY_DIR="${REPO_ROOT}/deploy/caddy"
RENDERED_DIR="${CADDY_DIR}/rendered"
ONPREM_DIR="${REPO_ROOT}/deploy/onprem"
COMPOSE_FILE="${REPO_ROOT}/docker-compose.server.yml"
# Test overrides: point the CA and the systemd units at temp dirs.
CA_DIR="${ACHILLES_CA_DIR_OVERRIDE:-/etc/projectachilles/ca}"
SYSTEMD_DIR="${ACHILLES_SYSTEMD_DIR:-/etc/systemd/system}"
# Root-owned copies of what the renewal timer runs as root (never the repo,
# which the install user may be able to write).
LIB_DIR="${ACHILLES_LIB_DIR_OVERRIDE:-/usr/local/lib/projectachilles}"
RENEW_UNIT="achilles-ca-renew"

flag_on() { case "${1:-}" in 1|true|yes) return 0 ;; esac; return 1; }
PROGRESS=0;       flag_on "${ACHILLES_PROGRESS:-}" && PROGRESS=1
NONINTERACTIVE=0; flag_on "${ACHILLES_NONINTERACTIVE:-}" && NONINTERACTIVE=1
RENDER_ONLY=0;    flag_on "${ACHILLES_RENDER_ONLY:-}" && RENDER_ONLY=1
FORCE_BUILD=0;    flag_on "${ACHILLES_FORCE_BUILD:-}" && FORCE_BUILD=1

# ---------------------------------------------------------------------------
# Output helpers
# ---------------------------------------------------------------------------
# Colour only on a terminal (stdout for c_info/c_ok/c_warn, stderr for
# c_err), so piped or logged output carries no escape sequences.
if [ -t 1 ]; then
  C_BLUE=$'\033[1;34m' C_GREEN=$'\033[1;32m' C_YELLOW=$'\033[1;33m' C_OFF=$'\033[0m'
else
  C_BLUE='' C_GREEN='' C_YELLOW='' C_OFF=''
fi
if [ -t 2 ]; then C_RED=$'\033[1;31m' C_ERR_OFF=$'\033[0m'; else C_RED='' C_ERR_OFF=''; fi
c_info()  { printf '%s==>%s %s\n' "$C_BLUE" "$C_OFF" "$*"; }
c_ok()    { printf '%s  ✓%s %s\n' "$C_GREEN" "$C_OFF" "$*"; }
c_warn()  { printf '%s  !%s %s\n' "$C_YELLOW" "$C_OFF" "$*"; }
c_err()   { printf '%serror:%s %s\n' "$C_RED" "$C_ERR_OFF" "$*" >&2; }

# Progress protocol (stdout, one event per line). Silent unless
# ACHILLES_PROGRESS=1, so human output is unchanged without it. With it, the
# protocol line replaces the human line for phase/warn/fail (the front end
# renders the event), so nothing is printed twice.
CURRENT_PHASE="config"
FAIL_REPORTED=0
# Temporary files and folders still in use; on_exit removes them, so a run
# that fails or is interrupted leaves none behind.
TEMP_PATHS=()
proto() {
  [ "$PROGRESS" = 1 ] || return 0
  local line="$*"
  printf '%s\n' "${line//$'\n'/ }"
}
phase() { CURRENT_PHASE="$1"; proto "::phase $1 $2"; [ "$PROGRESS" = 1 ] || c_info "$2"; }
ok()    { proto "::ok $1"; }
warn()  { proto "::warn $*"; [ "$PROGRESS" = 1 ] || c_warn "$*"; }
fail()  { local id="$1"; shift; FAIL_REPORTED=1; proto "::fail ${id} $*"; [ "$PROGRESS" = 1 ] || c_err "$*"; exit 1; }
die()   { fail "$CURRENT_PHASE" "$*"; }
# Anything else that aborts the run (a failing command under set -e) still
# reports which phase it was in.
on_exit() {
  local rc=$?
  if [ "${#TEMP_PATHS[@]}" -gt 0 ]; then rm -rf -- "${TEMP_PATHS[@]}"; fi
  if [ "$rc" -ne 0 ] && [ "$FAIL_REPORTED" = 0 ]; then
    proto "::fail ${CURRENT_PHASE} exited with status ${rc}"
  fi
}
trap on_exit EXIT

is_tty()  { [ -t 0 ] && [ -t 1 ]; }
SUDO=""; [ "$(id -u)" -eq 0 ] || SUDO="sudo"
as_root() { if [ -n "$SUDO" ]; then "$SUDO" "$@"; else "$@"; fi; }

# True for an IPv4 (a.b.c.d/0-32) or IPv6 (hex and colons, /0-128) CIDR.
valid_cidr() {
  local addr="${1%%/*}" len="${1#*/}" o
  [ "$addr" != "$1" ] || return 1
  case "$len" in ''|*[!0-9]*) return 1 ;; esac
  if [[ "$addr" == *:* ]]; then
    [[ "$addr" =~ ^[0-9A-Fa-f:]+$ ]] && [ "$len" -le 128 ] && return 0
    return 1
  fi
  [[ "$addr" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 1
  [ "$len" -le 32 ] || return 1
  local IFS=.
  for o in $addr; do [ "$((10#$o))" -le 255 ] || return 1; done
  return 0
}

gen_secret() { openssl rand -base64 32; }

# Prompt for a value when missing (interactive only). $1=var name, $2=prompt,
# $3=secret(yes/no). Errors out in non-interactive shells.
prompt_var() {
  local var="$1" msg="$2" secret="${3:-no}" cur
  cur="${!var:-}"
  [ -n "$cur" ] && return 0
  if [ "$NONINTERACTIVE" = 1 ]; then
    die "required value '$var' is empty and ACHILLES_NONINTERACTIVE=1 forbids prompting. Set it in ${CONFIG_FILE}."
  fi
  if ! is_tty; then
    die "required value '$var' is empty and no TTY is available. Set it in ${CONFIG_FILE}."
  fi
  if [ "$secret" = "yes" ]; then
    read -r -s -p "  $msg: " cur; echo
  else
    read -r -p "  $msg: " cur
  fi
  [ -n "$cur" ] || die "'$var' is required."
  printf -v "$var" '%s' "$cur"
}

# Copies $1 to $2 as root:root 0755, only when the content differs.
install_root_copy() {
  cmp -s "$1" "$2" && return 0
  as_root install -o root -g root -m 0755 "$1" "$2" || fail "$CURRENT_PHASE" "could not install $2"
}

# Root-only reads of the CA dir; direct under the test override.
ca_as_root() {
  if [ -n "${ACHILLES_CA_DIR_OVERRIDE:-}" ]; then "$@"; else as_root "$@"; fi
}

# ca_intermediate_sum: the intermediate's SHA-256, empty when there is none.
# The `ca` phase compares it before and after `ca init` (CA_CHANGED).
CA_CHANGED=0
ca_intermediate_sum() {
  local f="${CA_DIR}/caddy/intermediate.crt"
  ca_as_root test -f "$f" || return 0
  ca_as_root sha256sum "$f" | cut -d' ' -f1
}

# Runs achilles-installer; as root for the real CA dir (keys are root-only).
installer() {
  if [ -n "${ACHILLES_CA_DIR_OVERRIDE:-}" ]; then
    "$ACHILLES_INSTALLER_BIN" "$@"
  else
    as_root "$ACHILLES_INSTALLER_BIN" "$@"
  fi
}

# ---------------------------------------------------------------------------
# Arguments
# ---------------------------------------------------------------------------
CONFIG_FILE=""
while [ $# -gt 0 ]; do
  case "$1" in
    --render-only) RENDER_ONLY=1 ;;
    -h|--help) awk 'NR > 1 && /^# =+$/ && ++n == 3 { exit } NR > 1' "${BASH_SOURCE[0]}"; exit 0 ;;
    -*) die "unknown option: $1" ;;
    *) [ -z "$CONFIG_FILE" ] || die "unexpected argument: $1"; CONFIG_FILE="$1" ;;
  esac
  shift
done
CONFIG_FILE="${CONFIG_FILE:-${REPO_ROOT}/deploy.config.env}"

# ---------------------------------------------------------------------------
# 1. Load config
# ---------------------------------------------------------------------------
phase config "Loading configuration"
if [ -f "$CONFIG_FILE" ]; then
  set -a
  # shellcheck disable=SC1090
  . "$CONFIG_FILE"
  set +a
  c_ok "Loaded ${CONFIG_FILE}"
else
  [ "$NONINTERACTIVE" = 0 ] || die "No config file at ${CONFIG_FILE} and ACHILLES_NONINTERACTIVE=1 forbids prompting."
  warn "No config file at ${CONFIG_FILE} — will prompt for required values"
  is_tty || die "No config file and no TTY. Copy deploy.config.env.example to ${CONFIG_FILE} and fill it in."
fi

# Defaults
TLS_MODE="${TLS_MODE:-acme-http}"
ES_MODE="${ES_MODE:-self}"
TESTS_REPO_BRANCH="${TESTS_REPO_BRANCH:-main}"
AGENT_REPO_BRANCH="${AGENT_REPO_BRANCH:-main}"
ELASTICSEARCH_INDEX_PATTERN="${ELASTICSEARCH_INDEX_PATTERN:-achilles-results-*}"
SEED_ES="${SEED_ES:-false}"
CADDY_BIND_IP="${CADDY_BIND_IP:-}"
CA_INCLUDE_IP="${CA_INCLUDE_IP:-false}"
ACHILLES_INSTALLER_BIN="${ACHILLES_INSTALLER_BIN:-${REPO_ROOT}/achilles-installer}"
CA_ROTATE="${CA_ROTATE:-false}"
AUTH_MODE="${AUTH_MODE:-clerk}"

# OIDC sign-in settings, in the order backend/.env gets them (AUTH_MODE=oidc).
# Own test library keys: written single-quoted in every sign-in mode.
OWN_LIBRARY_KEYS=(TESTS_REPO_TOKEN TESTS_REPO_USERNAME CUSTOM_TESTS_REPO_URL
  CUSTOM_TESTS_REPO_BRANCH CUSTOM_TESTS_REPO_TOKEN CUSTOM_TESTS_REPO_USERNAME)
OIDC_KEYS=(OIDC_ISSUER OIDC_CLIENT_ID OIDC_CLIENT_SECRET OIDC_PROVIDER_NAME
  OIDC_SCOPES OIDC_ROLE_CLAIM OIDC_ROLE_MAP OIDC_ORG_ID OIDC_SESSION_IDLE_MINUTES
  OIDC_SESSION_MAX_HOURS OIDC_REVALIDATE_MINUTES OIDC_LOGOUT
  OIDC_TOKEN_AUTH_METHOD OIDC_CA_CERT_FILE)
# Where the backend container reads the provider CA: compose mounts
# deploy/oidc there, and OIDC_CA_CERT_FILE is copied to deploy/oidc/ca.pem.
OIDC_CA_COPY="${REPO_ROOT}/deploy/oidc/ca.pem"
OIDC_CA_IN_CONTAINER="/etc/achilles/oidc/ca.pem"

# True when $1 holds a single quote or a line break, or ends in a backslash:
# such a value can't be written as KEY='value' for compose's env-file parser.
# It reads \' as an escaped quote, so a value ending in an odd number of
# backslashes never closes its quote (compose then fails, printing the next
# line's value). Every trailing backslash is refused, even counts too.
unquotable() {
  [[ "$1" == *"'"* || "$1" == *$'\n'* || "$1" == *$'\r'* || "$1" == *"\\" ]]
}
UNQUOTABLE_RULE="must not contain a single quote or a line break, or end in a backslash."

# private_temp FILE: sets PRIVATE_TMP to a new, empty, mode-600 file beside
# FILE (FILE.tmp-XXXXXX, a name the root .gitignore matches). The env files are written there and renamed over FILE,
# so they are private from birth, a run that stops mid-write leaves the
# previous file whole (its ENCRYPTION_SECRET included), and a symlink at FILE
# is replaced, never written through. It is in TEMP_PATHS, so on_exit removes
# it when the run stops before the rename.
PRIVATE_TMP=""
private_temp() {
  PRIVATE_TMP="$(mktemp "$1.tmp-XXXXXX")" || die "could not write in $(dirname "$1")"
  TEMP_PATHS+=("$PRIVATE_TMP")
  chmod 600 "$PRIVATE_TMP" || die "could not write in $(dirname "$1")"
}

# sweep_private_temps FILE: removes the FILE.tmp-* files an earlier run left
# when SIGKILL or a power loss stopped it before its rename (on_exit covers
# every other stop). They hold the secrets, and an untracked file under
# backend/ would make the checkout look modified.
sweep_private_temps() {
  local f
  for f in "$1".tmp-??????; do
    [ -e "$f" ] || [ -L "$f" ] || continue
    rm -f -- "$f"
  done
}

# env_line KEY VALUE: one KEY='value' line. Compose's env-file parser keeps a
# single-quoted value as written ($, #, spaces, double quotes, and backslashes
# anywhere but at the end), so every value is checked with unquotable in the
# validate phase first (a failure here would land in the file being written).
env_line() { printf "%s='%s'\n" "$1" "$2"; }

# ca_cert_problem FILE: sets CA_PROBLEM to why FILE cannot be the provider
# CA, or to nothing when it can. The backend's own rule (caCertProblem in
# backend/src/services/auth/providerFetch.ts): no "PRIVATE KEY" anywhere; at
# least one complete -----BEGIN CERTIFICATE----- ... -----END CERTIFICATE-----
# block (the shortest span from a BEGIN to the next END, as its regex
# matches); every such block parses. Text outside the blocks, and blocks of
# other types, are ignored. The reason never quotes the file.
CA_PROBLEM=""
ca_cert_problem() {
  local f="$1" dir n=0 block
  CA_PROBLEM=""
  command -v openssl >/dev/null 2>&1 \
    || die "openssl is needed to check OIDC_CA_CERT_FILE and was not found. Install it and run again."
  if grep -qF 'PRIVATE KEY' "$f"; then
    CA_PROBLEM="holds a private key. Give a file with certificates only."; return 0
  fi
  dir="$(mktemp -d)" || die "could not create a temporary folder to check OIDC_CA_CERT_FILE"
  TEMP_PATHS+=("$dir")
  awk -v dir="$dir" '
    { text = text $0 "\n" }
    END {
      b = "-----BEGIN CERTIFICATE-----"; e = "-----END CERTIFICATE-----"
      while ((i = index(text, b)) > 0) {
        text = substr(text, i + length(b))
        if ((j = index(text, e)) == 0) break
        n++
        printf "%s%s%s\n", b, substr(text, 1, j - 1), e > (dir "/" n ".pem")
        close(dir "/" n ".pem")
        text = substr(text, j + length(e))
      }
    }' "$f"
  for block in "$dir"/*.pem; do
    [ -e "$block" ] || continue
    n=$((n + 1))
    if ! openssl x509 -noout -in "$block" >/dev/null 2>&1; then
      CA_PROBLEM="holds a certificate block that cannot be read."
      break
    fi
  done
  rm -rf -- "$dir"
  if [ -z "$CA_PROBLEM" ] && [ "$n" -eq 0 ]; then
    CA_PROBLEM="holds no certificate (no -----BEGIN CERTIFICATE----- block)."
  fi
}

# A backend/.env line that sets AUTH_MODE, and one that sets it to oidc, as
# Compose's env-file parser and dotenv read them: an optional "export",
# leading spaces, "=" with spaces around it (or ": "), the value bare or in
# single or double quotes, an optional "# comment", a CRLF ending. The backend
# trims the value and accepts exactly "oidc", in lower case. Commented-out
# lines do not match. scripts/start.sh holds the same two lines (a test
# compares them).
AUTH_MODE_LINE='^[[:space:]]*(export[[:space:]]+)?AUTH_MODE([[:space:]]*=|:[[:space:]])'
AUTH_MODE_OIDC_LINE='^[[:space:]]*(export[[:space:]]+)?AUTH_MODE([[:space:]]*=|:[[:space:]])[[:space:]]*(oidc|"[[:space:]]*oidc[[:space:]]*"|'"'"'[[:space:]]*oidc[[:space:]]*'"'"')[[:space:]]*(#.*)?$'

# existing_is_oidc: succeeds when backend/.env, as an earlier run (or a hand)
# left it, signs in with OIDC: its LAST AUTH_MODE line says oidc, as the last
# one wins for Compose. Read, never sourced.
existing_is_oidc() {
  local last
  [ -f "${REPO_ROOT}/backend/.env" ] || return 1
  last="$(grep -E "$AUTH_MODE_LINE" "${REPO_ROOT}/backend/.env" | tail -n 1)" || true
  grep -qE "$AUTH_MODE_OIDC_LINE" <<<"$last"
}

# sign_in_error_lines: reads the backend's log on stdin and prints its last
# sign-in or organization refusal (the marker line and its "   - " lines).
# The backend restarts in a loop, so the log holds the same block many times.
sign_in_error_lines() {
  awk '
    index($0, "❌ Sign-in configuration:") || index($0, "❌ Organization check failed") ||
    index($0, "❌ This install already stores data") { n = 0; blk[++n] = $0; open = 1; next }
    open && /^[ \t]+- / { blk[++n] = $0; next }
    { open = 0 }
    END { for (i = 1; i <= n; i++) print blk[i] }'
}

# HOSTS_ENTRY=true: keep exactly one "<ip> <domain> # projectachilles" line in
# the hosts file, replacing any earlier one in place. The values are checked
# first so nothing but an address and a hostname can reach the file.
HOSTS_FILE="${ACHILLES_HOSTS_FILE_OVERRIDE:-/etc/hosts}"
HOSTS_MARK="# projectachilles"
update_hosts() {
  local line="$1" src="$HOSTS_FILE" tmp
  [ -e "$src" ] || src=/dev/null
  tmp="$(mktemp)"
  if ! awk -v line="$line" -v mark="$HOSTS_MARK" '
      function ours(s,  n) {
        n = length(mark)
        return length(s) > n && substr(s, length(s) - n + 1) == mark && substr(s, length(s) - n, 1) ~ /[ \t]/
      }
      ours($0) { if (!done) { print line; done = 1 }; next }
      { print }
      END { if (!done) print line }
    ' "$src" > "$tmp"; then
    rm -f "$tmp"
    die "could not read ${HOSTS_FILE}"
  fi
  if cmp -s "$tmp" "$HOSTS_FILE"; then
    rm -f "$tmp"
    c_ok "${HOSTS_FILE} already maps ${ACHILLES_DOMAIN}"
    return 0
  fi
  if ! as_root tee "$HOSTS_FILE" < "$tmp" > /dev/null; then
    rm -f "$tmp"
    die "could not write ${HOSTS_FILE}"
  fi
  rm -f "$tmp"
  c_ok "Mapped ${ACHILLES_DOMAIN} in ${HOSTS_FILE}"
}
if [ "${HOSTS_ENTRY:-}" = true ]; then
  hosts_ip="${CADDY_BIND_IP#\[}"; hosts_ip="${hosts_ip%\]}"
  hosts_name="${ACHILLES_DOMAIN:-}"; hosts_name="${hosts_name%.}"
  if [ -z "$hosts_ip" ] || [ -z "$hosts_name" ]; then
    die "HOSTS_ENTRY=true needs ACHILLES_DOMAIN and CADDY_BIND_IP set in ${CONFIG_FILE}."
  fi
  [[ "$hosts_ip" =~ ^[0-9A-Fa-f:.]+$ ]] \
    || die "HOSTS_ENTRY=true: CADDY_BIND_IP '${CADDY_BIND_IP}' is not an IP address."
  [[ "$hosts_name" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] \
    || die "HOSTS_ENTRY=true: ACHILLES_DOMAIN '${ACHILLES_DOMAIN}' is not a hostname."
  # Like the firewall phase, render-only leaves the host alone; the override
  # lets tests exercise the write against a temp file.
  if [ "$RENDER_ONLY" = 0 ] || [ -n "${ACHILLES_HOSTS_FILE_OVERRIDE:-}" ]; then
    update_hosts "${hosts_ip} ${hosts_name} ${HOSTS_MARK}"
  else
    c_ok "Render-only: not writing ${HOSTS_FILE}"
  fi
fi
ok config

# ---------------------------------------------------------------------------
# 2. Collect + validate required values
# ---------------------------------------------------------------------------
phase validate "Validating settings"
case "$AUTH_MODE" in
  clerk|oidc) : ;;
  *) die 'AUTH_MODE must be "clerk" or "oidc"' ;;
esac
# Messages name the key, never the value: it may be a token.
for _k in "${OWN_LIBRARY_KEYS[@]}"; do
  if unquotable "${!_k:-}"; then die "${_k} ${UNQUOTABLE_RULE}"; fi
done
# backend/.env is rewritten from the config on every run, so a config that
# lost AUTH_MODE (an old copy, a hand-made one) would quietly switch an OIDC
# install to Clerk.
# PREV_OIDC also decides whether a failed start shows the way back to Clerk.
PREV_OIDC=0
if existing_is_oidc; then PREV_OIDC=1; fi
if [ "$AUTH_MODE" != oidc ] && [ "$PREV_OIDC" = 1 ] \
  && ! flag_on "${ACHILLES_SWITCH_AUTH_MODE:-}"; then
  die "This install signs in with OIDC (backend/.env), but ${CONFIG_FILE} does not say AUTH_MODE=oidc. Add AUTH_MODE and the OIDC_* settings to it; running on would switch the install to Clerk. To switch on purpose: achilles-installer auth set --mode clerk (without the installer: run again with ACHILLES_SWITCH_AUTH_MODE=1)."
fi
prompt_var ACHILLES_DOMAIN "Public domain (e.g. achilles.example.com)"
OIDC_CA_SRC=""
if [ "$AUTH_MODE" = oidc ]; then
  prompt_var OIDC_ISSUER "OIDC issuer URL (https://...)"
  prompt_var OIDC_CLIENT_ID "OIDC client ID"
  prompt_var OIDC_CLIENT_SECRET "OIDC client secret" yes
  # Messages name the key, never the value: it may be the client secret.
  for _k in "${OIDC_KEYS[@]}"; do
    if unquotable "${!_k:-}"; then die "${_k} ${UNQUOTABLE_RULE}"; fi
  done
  if unquotable "$ACHILLES_DOMAIN"; then die "ACHILLES_DOMAIN ${UNQUOTABLE_RULE}"; fi
  # Cheap checks only; the backend checks every setting when it starts. The
  # scheme and host are compared in lower case, as URL parsing reads them;
  # the value is written as typed.
  case "$OIDC_ISSUER" in
    *@*) die "OIDC_ISSUER cannot hold a user name or password." ;;
  esac
  case "${OIDC_ISSUER,,}" in
    https://?*|http://localhost|http://localhost[:/]*|http://127.0.0.1|http://127.0.0.1[:/]*) : ;;
    'http://[::1]'|'http://[::1]'[:/]*) : ;;
    *) die "OIDC_ISSUER must start with https:// (http:// only for localhost, 127.0.0.1 or [::1])." ;;
  esac
  case "${OIDC_LOGOUT:-}" in
    ''|local|provider) : ;;
    *) die "Invalid OIDC_LOGOUT (expected: local | provider)" ;;
  esac
  case "${OIDC_TOKEN_AUTH_METHOD:-}" in
    ''|basic|post) : ;;
    *) die "Invalid OIDC_TOKEN_AUTH_METHOD (expected: basic | post)" ;;
  esac
  # A path on this server, absolute or relative to the repository root. The
  # backend-env phase copies it to deploy/oidc/ca.pem for the container. When
  # the path is not there at all (a remote re-run from another machine, or a
  # config naming the path inside the container), the copy an earlier run
  # installed is used, if it is a regular file. Whatever file is used passes
  # the backend's own check before anything is copied.
  if [ -n "${OIDC_CA_CERT_FILE:-}" ]; then
    case "$OIDC_CA_CERT_FILE" in
      /*) OIDC_CA_SRC="$OIDC_CA_CERT_FILE" ;;
      *)  OIDC_CA_SRC="${REPO_ROOT}/${OIDC_CA_CERT_FILE}" ;;
    esac
    if [ ! -e "$OIDC_CA_SRC" ] && [ -f "$OIDC_CA_COPY" ] && [ ! -L "$OIDC_CA_COPY" ]; then
      warn "OIDC_CA_CERT_FILE (${OIDC_CA_SRC}) is not there; using the installed copy deploy/oidc/ca.pem."
      OIDC_CA_SRC="$OIDC_CA_COPY"
    fi
    if [ ! -f "$OIDC_CA_SRC" ] || [ ! -r "$OIDC_CA_SRC" ]; then
      die "OIDC_CA_CERT_FILE (${OIDC_CA_SRC}) is not a readable file."
    fi
    ca_cert_problem "$OIDC_CA_SRC"
    [ -z "$CA_PROBLEM" ] || die "OIDC_CA_CERT_FILE (${OIDC_CA_SRC}) ${CA_PROBLEM}"
  fi
  # The config's `set -a` exported them, and Compose prefers the shell's
  # value over the root .env: the frontend would get a key OIDC mode left out.
  unset CLERK_PUBLISHABLE_KEY VITE_CLERK_PUBLISHABLE_KEY
else
  if [ -n "${OIDC_ISSUER:-}" ]; then
    warn 'OIDC settings are present but AUTH_MODE is not "oidc": this install will sign in with Clerk.'
  fi
  prompt_var CLERK_PUBLISHABLE_KEY "Clerk publishable key (pk_live_...)"
  prompt_var CLERK_SECRET_KEY "Clerk secret key (sk_live_...)" yes
fi

case "$TLS_MODE" in
  acme-http)
    prompt_var ACME_EMAIL "Email for Let's Encrypt" ;;
  acme-dns)
    prompt_var ACME_EMAIL "Email for Let's Encrypt"
    prompt_var CADDY_DNS_PROVIDER "Caddy DNS provider (e.g. cloudflare)"
    CADDY_DNS_MODULE="${CADDY_DNS_MODULE:-github.com/caddy-dns/${CADDY_DNS_PROVIDER}}"
    prompt_var CADDY_DNS_TOKEN "DNS provider API token" yes ;;
  internal)
    : ;;
  byo)
    [ -f "${CADDY_DIR}/certs/cert.pem" ] || die "TLS_MODE=byo: ${CADDY_DIR}/certs/cert.pem not found"
    [ -f "${CADDY_DIR}/certs/key.pem" ]  || die "TLS_MODE=byo: ${CADDY_DIR}/certs/key.pem not found" ;;
  achilles-ca)
    prompt_var CADDY_BIND_IP "LAN IP for Caddy to listen on (e.g. 10.0.5.20)"
    prompt_var CA_ZONE "DNS zone the CA may issue for (e.g. corp.example.com)"
    domain_lc="${ACHILLES_DOMAIN,,}"; domain_lc="${domain_lc%.}"
    zone_lc="${CA_ZONE,,}"; zone_lc="${zone_lc%.}"
    case "$domain_lc" in
      "$zone_lc"|*".${zone_lc}") : ;;
      *) die "ACHILLES_DOMAIN '${ACHILLES_DOMAIN}' is outside CA_ZONE '${CA_ZONE}': the CA can only issue certificates in that zone." ;;
    esac
    case "$CA_INCLUDE_IP" in
      true|false) : ;;
      *) die "Invalid CA_INCLUDE_IP='${CA_INCLUDE_IP}' (expected: true | false)" ;;
    esac
    case "$CA_ROTATE" in
      true|false) : ;;
      *) die "Invalid CA_ROTATE='${CA_ROTATE}' (expected: true | false)" ;;
    esac ;;
  *)
    die "Invalid TLS_MODE='${TLS_MODE}' (expected: acme-http | acme-dns | internal | byo | achilles-ca)" ;;
esac

case "$ES_MODE" in
  self) : ;;
  cloud)
    prompt_var ELASTICSEARCH_CLOUD_ID "Elastic Cloud ID"
    prompt_var ELASTICSEARCH_API_KEY "Elastic Cloud API key" yes ;;
  *) die "Invalid ES_MODE='${ES_MODE}' (expected: self | cloud)" ;;
esac

# LAN_SUBNETS: comma-separated CIDRs the firewall phase opens 80/443 to.
# Parsed into LAN_CIDRS (trimmed, empty entries dropped); shape-checked here so
# a typo can't reach ufw/firewall-cmd.
LAN_CIDRS=()
if [ -n "${LAN_SUBNETS:-}" ]; then
  IFS=',' read -r -a _lan_raw <<< "$LAN_SUBNETS"
  for _c in "${_lan_raw[@]}"; do
    _c="${_c//[[:space:]]/}"
    [ -n "$_c" ] || continue
    valid_cidr "$_c" || die "invalid LAN_SUBNETS entry '${_c}' (expected CIDR like 10.0.5.0/24)"
    LAN_CIDRS+=("$_c")
  done
fi

PUBLIC_URL="https://${ACHILLES_DOMAIN}"
# OIDC mode: the origin as the backend derives it from PUBLIC_APP_URL (URL
# parsing lower-cases the host); providers compare the redirect URI exactly.
OIDC_PUBLIC_URL="https://${ACHILLES_DOMAIN,,}"
# How to check the API once it is up: the closing lines print it, and so does
# OIDC mode's wait for the backend. The achilles-ca root is in a root-only
# (0700) folder, so reading it needs sudo.
if [ "$TLS_MODE" = "achilles-ca" ]; then
  HEALTH_CMD="sudo curl -s --cacert ${CA_DIR}/public/root.crt ${PUBLIC_URL}/api/health"
else
  HEALTH_CMD="curl -sk ${PUBLIC_URL}/api/health"
fi
# Test hook: how long OIDC mode waits for the backend to report healthy.
HEALTH_WAIT="${ACHILLES_HEALTH_WAIT_SECONDS:-90}"
[[ "$HEALTH_WAIT" =~ ^[0-9]+$ ]] || HEALTH_WAIT=90

# CADDY_BIND_IP: bare for `ca init --ip`, bracketed when IPv6 for compose's
# port syntax. Empty = compose publishes on every IPv4 and IPv6 address.
BIND_IP_BARE="${CADDY_BIND_IP#\[}"; BIND_IP_BARE="${BIND_IP_BARE%\]}"
case "$BIND_IP_BARE" in
  *:*) CADDY_BIND_IP_ENV="[${BIND_IP_BARE}]" ;;
  *)   CADDY_BIND_IP_ENV="$BIND_IP_BARE" ;;
esac

CADDY_IMAGE="caddy:2.10.0-alpine"
[ "$TLS_MODE" = "acme-dns" ] && CADDY_IMAGE="projectachilles-caddy:dns-${CADDY_DNS_PROVIDER}"

# Blank secrets: reuse the value an earlier run wrote to backend/.env, else
# generate one. Never regenerate on a re-run: settings the backend encrypted
# with ENCRYPTION_SECRET would become unreadable.
existing_secret() {
  [ -f "${REPO_ROOT}/backend/.env" ] || return 0
  sed -n "s/^$1=//p" "${REPO_ROOT}/backend/.env" | tail -n1
}
SESSION_SECRET="${SESSION_SECRET:-$(existing_secret SESSION_SECRET)}"
ENCRYPTION_SECRET="${ENCRYPTION_SECRET:-$(existing_secret ENCRYPTION_SECRET)}"
CLI_AUTH_SECRET="${CLI_AUTH_SECRET:-$(existing_secret CLI_AUTH_SECRET)}"
SESSION_SECRET="${SESSION_SECRET:-$(gen_secret)}"
ENCRYPTION_SECRET="${ENCRYPTION_SECRET:-$(gen_secret)}"
CLI_AUTH_SECRET="${CLI_AUTH_SECRET:-$(gen_secret)}"
# OIDC sign-in needs 32 characters (the backend refuses to start otherwise).
# A new secret cannot open what the old one sealed: the backend has no
# fallback to a previous secret.
if [ "$AUTH_MODE" = oidc ] && [ "${#ENCRYPTION_SECRET}" -lt 32 ]; then
  die "ENCRYPTION_SECRET must be at least 32 characters for OIDC sign-in (the existing one is shorter). Set a longer one in ${CONFIG_FILE}; settings saved under the old one must then be entered again."
fi

# Compose names containers and volumes <project>_<name>, and left alone takes
# the project from the checkout's directory name, so a dev clone and
# /opt/projectachilles would share one project and its volumes. The root .env
# pins it: achilles-server on a fresh install, the directory name (what
# compose used) on an install from before this setting, so its volumes stay.
PREV_PROJECT=""
if [ -f "${REPO_ROOT}/.env" ]; then
  PREV_PROJECT="$(sed -n 's/^COMPOSE_PROJECT_NAME=//p' "${REPO_ROOT}/.env" | tail -n1)"
  if [ -z "$PREV_PROJECT" ] && grep -q '^# Generated by deploy-server.sh' "${REPO_ROOT}/.env"; then
    PREV_PROJECT="$(basename "$REPO_ROOT" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9_-' | sed 's/^[-_]*//')"
  fi
fi
export COMPOSE_PROJECT_NAME="${COMPOSE_PROJECT_NAME:-${PREV_PROJECT:-achilles-server}}"
[[ "$COMPOSE_PROJECT_NAME" =~ ^[a-z0-9][a-z0-9_-]*$ ]] \
  || die "COMPOSE_PROJECT_NAME '${COMPOSE_PROJECT_NAME}' must be lowercase letters, digits, '-' or '_', starting with a letter or digit."
if [ -n "$PREV_PROJECT" ] && [ "$COMPOSE_PROJECT_NAME" != "$PREV_PROJECT" ]; then
  die "COMPOSE_PROJECT_NAME is '${COMPOSE_PROJECT_NAME}' but this install runs as '${PREV_PROJECT}' (its data is in the ${PREV_PROJECT}_* volumes). Remove COMPOSE_PROJECT_NAME from ${CONFIG_FILE} to keep using them."
fi
c_ok "Settings validated — domain=${ACHILLES_DOMAIN}, TLS=${TLS_MODE}, ES=${ES_MODE}"
ok validate

# ---------------------------------------------------------------------------
# 3. Install Docker if needed
# ---------------------------------------------------------------------------
if [ "$RENDER_ONLY" = 0 ]; then
  phase docker "Checking Docker"
  if ! command -v docker >/dev/null 2>&1; then
    warn "Docker not found — installing via get.docker.com"
    curl -fsSL https://get.docker.com | $SUDO sh
    c_ok "Docker installed"
  else
    c_ok "Docker present ($(docker --version))"
  fi
  if ! docker compose version >/dev/null 2>&1; then
    die "Docker Compose v2 plugin not available. Install 'docker-compose-plugin' and re-run."
  fi
  DOCKER="docker"; docker info >/dev/null 2>&1 || DOCKER="$SUDO docker"
  # Never take over another checkout's stack: `up` would recreate its
  # containers from this compose file and mount its volumes.
  OTHER_DIR="$($DOCKER ps -a --filter "label=com.docker.compose.project=${COMPOSE_PROJECT_NAME}" \
    --format '{{.Label "com.docker.compose.project.working_dir"}}' 2>/dev/null \
    | grep -vxF -e "$REPO_ROOT" -e '' | head -n1 || true)"
  if [ -n "$OTHER_DIR" ]; then
    die "Compose project '${COMPOSE_PROJECT_NAME}' already belongs to ${OTHER_DIR}. Set COMPOSE_PROJECT_NAME to another name in ${CONFIG_FILE}, or run the installer from that directory."
  fi
  ok docker
fi

# ---------------------------------------------------------------------------
# 4. ProjectAchilles CA (achilles-ca only)
# ---------------------------------------------------------------------------
if [ "$TLS_MODE" = "achilles-ca" ]; then
  phase ca "Preparing the ProjectAchilles CA"
  if [ ! -f "$ACHILLES_INSTALLER_BIN" ] || [ ! -x "$ACHILLES_INSTALLER_BIN" ]; then
    fail ca "achilles-installer binary not found or not executable at ${ACHILLES_INSTALLER_BIN}; set ACHILLES_INSTALLER_BIN to its path."
  fi
  inter_before="$(ca_intermediate_sum)"
  ca_args=(ca init --dir "$CA_DIR" --zone "$CA_ZONE" --ip "$BIND_IP_BARE")
  if [ "$CA_INCLUDE_IP" = true ]; then ca_args+=(--include-ip); fi
  # CA_ROTATE replaces only a root whose constraints differ, so re-runs with
  # the flag still set keep the root they rotated to.
  if [ "$CA_ROTATE" = true ]; then ca_args+=(--rotate --if-changed); fi
  ca_args+=(--label "${ORGANIZATION_NAME:-$ACHILLES_DOMAIN}")
  installer "${ca_args[@]}" || fail ca "achilles-installer ca init failed (see the output above)."
  [ "$(ca_intermediate_sum)" = "$inter_before" ] || CA_CHANGED=1
  c_ok "CA ready in ${CA_DIR}"
  ok ca
fi

# ---------------------------------------------------------------------------
# 5. Render Caddy snippets into deploy/caddy/rendered/ (gitignored)
# ---------------------------------------------------------------------------
phase caddy-render "Configuring Caddy TLS (${TLS_MODE})"
GLOBAL_SRC="${CADDY_DIR}/global.caddy"
SITES_SRC="${CADDY_DIR}/sites-extra.caddy"
if [ "$TLS_MODE" = "achilles-ca" ]; then
  GLOBAL_SRC="${CADDY_DIR}/extras/achilles-ca.global.caddy"
  SITES_SRC="${CADDY_DIR}/extras/achilles-ca.sites.caddy"
fi
# Created here so Docker never creates it (root-owned and empty: Caddy would
# fail on the missing imports).
mkdir -p "$RENDERED_DIR"
cp "${CADDY_DIR}/tls-modes/${TLS_MODE}.caddy" "${RENDERED_DIR}/tls.caddy"
cp "$GLOBAL_SRC" "${RENDERED_DIR}/global.caddy"
cp "$SITES_SRC" "${RENDERED_DIR}/sites-extra.caddy"
c_ok "Wrote ${RENDERED_DIR}/{tls,global,sites-extra}.caddy"
ok caddy-render

# ---------------------------------------------------------------------------
# 6. Write backend/.env (single source of truth for app config)
# ---------------------------------------------------------------------------
phase backend-env "Writing backend/.env"
sweep_private_temps "${REPO_ROOT}/backend/.env"
# The provider CA goes where compose mounts it on the backend. Written through
# a temp file and a rename, so a symlink at deploy/oidc/ca.pem is replaced,
# never written through. A copy left by an earlier run is never deleted: an
# operator's OIDC_CA_CERT_FILE may be that very file. The folder is created in
# every mode (compose mounts it on the backend), so Docker never creates it.
mkdir -p "$(dirname "$OIDC_CA_COPY")" || die "could not create $(dirname "$OIDC_CA_COPY")"
if [ -n "$OIDC_CA_SRC" ]; then
  if [ ! -L "$OIDC_CA_COPY" ] && [ "$OIDC_CA_SRC" -ef "$OIDC_CA_COPY" ]; then
    c_ok "OIDC_CA_CERT_FILE is already deploy/oidc/ca.pem"
  else
    ca_tmp="$(mktemp "$(dirname "$OIDC_CA_COPY")/.ca.pem.XXXXXX")" || die "could not write in $(dirname "$OIDC_CA_COPY")"
    TEMP_PATHS+=("$ca_tmp")
    if ! { cp -- "$OIDC_CA_SRC" "$ca_tmp" && chmod 0644 "$ca_tmp" && mv -f -- "$ca_tmp" "$OIDC_CA_COPY"; }; then
      rm -f -- "$ca_tmp"
      die "could not copy OIDC_CA_CERT_FILE to ${OIDC_CA_COPY}"
    fi
    c_ok "Copied OIDC_CA_CERT_FILE to deploy/oidc/ca.pem"
  fi
fi
private_temp "${REPO_ROOT}/backend/.env"
{
  echo "# Generated by deploy-server.sh on $(date -u +%FT%TZ) — do not commit."
  echo "NODE_ENV=production"
  echo "PORT=3000"
  if [ "$AUTH_MODE" != oidc ]; then
    echo "CLERK_PUBLISHABLE_KEY=${CLERK_PUBLISHABLE_KEY}"
    echo "CLERK_SECRET_KEY=${CLERK_SECRET_KEY}"
  fi
  echo "SESSION_SECRET=${SESSION_SECRET}"
  echo "ENCRYPTION_SECRET=${ENCRYPTION_SECRET}"
  echo "CLI_AUTH_SECRET=${CLI_AUTH_SECRET}"
  echo "CORS_ORIGIN=${PUBLIC_URL}"
  echo "AGENT_SERVER_URL=${PUBLIC_URL}"
  [ -n "${ORGANIZATION_NAME:-}" ] && echo "ORGANIZATION_NAME=${ORGANIZATION_NAME}"
  [ -n "${ORG_NAMES:-}" ] && echo "ORG_NAMES=${ORG_NAMES}"
  [ -n "${CONSOLE_ORG_CODE:-}" ]  && echo "CONSOLE_ORG_CODE=${CONSOLE_ORG_CODE}"
  [ -n "${CONSOLE_ORG_NAME:-}" ]  && echo "CONSOLE_ORG_NAME=${CONSOLE_ORG_NAME}"
  [ -n "${CONSOLE_ORG_COLOR:-}" ] && echo "CONSOLE_ORG_COLOR=${CONSOLE_ORG_COLOR}"
  if [ "$ES_MODE" = "self" ]; then
    echo "ELASTICSEARCH_NODE=http://elasticsearch:9200"
  else
    echo "ELASTICSEARCH_CLOUD_ID=${ELASTICSEARCH_CLOUD_ID}"
    echo "ELASTICSEARCH_API_KEY=${ELASTICSEARCH_API_KEY}"
  fi
  echo "ELASTICSEARCH_INDEX_PATTERN=${ELASTICSEARCH_INDEX_PATTERN}"
  [ -n "${TESTS_REPO_URL:-}" ]  && echo "TESTS_REPO_URL=${TESTS_REPO_URL}"
  [ -n "${TESTS_REPO_URL:-}" ]  && echo "TESTS_REPO_BRANCH=${TESTS_REPO_BRANCH}"
  [ -n "${AGENT_REPO_URL:-}" ]  && echo "AGENT_REPO_URL=${AGENT_REPO_URL}"
  [ -n "${AGENT_REPO_URL:-}" ]  && echo "AGENT_REPO_BRANCH=${AGENT_REPO_BRANCH}"
  [ -n "${GITHUB_TOKEN:-}" ]    && echo "GITHUB_TOKEN=${GITHUB_TOKEN}"
  # Own test library: single-quoted (checked in validate), only when set.
  [ -n "${TESTS_REPO_TOKEN:-}" ]    && env_line TESTS_REPO_TOKEN "$TESTS_REPO_TOKEN"
  [ -n "${TESTS_REPO_USERNAME:-}" ] && env_line TESTS_REPO_USERNAME "$TESTS_REPO_USERNAME"
  if [ -n "${CUSTOM_TESTS_REPO_URL:-}" ]; then
    env_line CUSTOM_TESTS_REPO_URL "$CUSTOM_TESTS_REPO_URL"
    [ -n "${CUSTOM_TESTS_REPO_BRANCH:-}" ] && env_line CUSTOM_TESTS_REPO_BRANCH "$CUSTOM_TESTS_REPO_BRANCH"
  fi
  [ -n "${CUSTOM_TESTS_REPO_TOKEN:-}" ]    && env_line CUSTOM_TESTS_REPO_TOKEN "$CUSTOM_TESTS_REPO_TOKEN"
  [ -n "${CUSTOM_TESTS_REPO_USERNAME:-}" ] && env_line CUSTOM_TESTS_REPO_USERNAME "$CUSTOM_TESTS_REPO_USERNAME"
  # Sign-in, OIDC mode: single-quoted (checked in validate), empty keys left
  # out so the backend's defaults apply.
  if [ "$AUTH_MODE" = oidc ]; then
    env_line AUTH_MODE oidc
    env_line PUBLIC_APP_URL "$OIDC_PUBLIC_URL"
    for _k in "${OIDC_KEYS[@]}"; do
      [ -n "${!_k:-}" ] || continue
      if [ "$_k" = OIDC_CA_CERT_FILE ]; then
        env_line "$_k" "$OIDC_CA_IN_CONTAINER"
      else
        env_line "$_k" "${!_k}"
      fi
    done
  fi
} > "$PRIVATE_TMP"
mv -f -- "$PRIVATE_TMP" "${REPO_ROOT}/backend/.env" || die "could not write ${REPO_ROOT}/backend/.env"
c_ok "Wrote backend/.env (mode 600)"
ok backend-env

# ---------------------------------------------------------------------------
# 7. Write root .env (compose interpolation)
# ---------------------------------------------------------------------------
phase root-env "Writing root .env"
sweep_private_temps "${REPO_ROOT}/.env"
COMPOSE_PROFILES=""
[ "$ES_MODE" = "self" ] && COMPOSE_PROFILES="elasticsearch"
private_temp "${REPO_ROOT}/.env"
{
  echo "# Generated by deploy-server.sh on $(date -u +%FT%TZ) — do not commit."
  echo "ACHILLES_DOMAIN=${ACHILLES_DOMAIN}"
  echo "ACME_EMAIL=${ACME_EMAIL:-}"
  echo "CADDY_IMAGE=${CADDY_IMAGE}"
  echo "CADDY_DNS_PROVIDER=${CADDY_DNS_PROVIDER:-}"
  echo "CADDY_DNS_TOKEN=${CADDY_DNS_TOKEN:-}"
  if [ "$AUTH_MODE" != oidc ]; then
    echo "CLERK_PUBLISHABLE_KEY=${CLERK_PUBLISHABLE_KEY}"
    echo "VITE_CLERK_PUBLISHABLE_KEY=${CLERK_PUBLISHABLE_KEY}"
  fi
  echo "SEED_ES=${SEED_ES}"
  echo "COMPOSE_PROFILES=${COMPOSE_PROFILES}"
  # Empty unless set: compose then publishes on every IPv4 and IPv6 address.
  echo "CADDY_BIND_IP=${CADDY_BIND_IP_ENV}"
  echo "COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME}"
  # Only achilles-ca mounts a CA; other modes fall back to deploy/caddy/no-ca.
  if [ "$TLS_MODE" = "achilles-ca" ]; then
    echo "ACHILLES_CA_DIR=${CA_DIR}"
  fi
} > "$PRIVATE_TMP"
mv -f -- "$PRIVATE_TMP" "${REPO_ROOT}/.env" || die "could not write ${REPO_ROOT}/.env"
c_ok "Wrote .env (mode 600)"
ok root-env

# ---------------------------------------------------------------------------
# 7b. Host firewall (LAN installs only)
# ---------------------------------------------------------------------------
# Opens 80/tcp, 443/tcp and 443/udp to each LAN subnet on a host whose firewall
# is ALREADY active. Never enables a firewall and never touches port 22.
FW_PORTS=("80 tcp" "443 tcp" "443 udp")

# Every firewall-tool call runs as `as_root env LC_ALL=C ...` (env after sudo,
# so it survives) because we parse English output ("Status: active", ALLOW).
fw_ufw()  { as_root env LC_ALL=C ufw "$@"; }
fw_fcmd() { as_root env LC_ALL=C firewall-cmd "$@"; }

# Root's PATH has /usr/sbin; the invoking user's may not (Debian).
# shellcheck disable=SC2016  # $1 is expanded by the inner sh, on purpose
root_has() { as_root sh -c 'command -v "$1" >/dev/null 2>&1' _ "$1"; }

# ufw_ipv6_enabled: /etc/default/ufw IPV6=no means ufw rejects IPv6 rules.
UFW_DEFAULTS="${ACHILLES_UFW_DEFAULTS_OVERRIDE:-/etc/default/ufw}"
ufw_ipv6_enabled() {
  local v
  v="$(as_root cat "$UFW_DEFAULTS" 2>/dev/null | sed -n 's/^IPV6=//p' | tail -n1 | tr -d '"[:space:]')" || true
  [ "${v,,}" != "no" ]
}

# Returns 0 when `ufw status` already lists ALLOW for $1/$2 from $3. IPv6 rules
# print as `80/tcp (v6)   ALLOW   2001:db8::/32`, so match fields, not columns.
ufw_has_rule() {
  fw_ufw status 2>/dev/null | awk -v want="$1/$2" -v cidr="$3" '
    $1 == want { a = 0; c = 0
      for (i = 2; i <= NF; i++) { if ($i == "ALLOW") a = 1; if ($i == cidr) c = 1 }
      if (a && c) found = 1 }
    END { exit !found }'
}

firewall_ufw() {
  local cidr entry port proto v6_ok=1
  ufw_ipv6_enabled || v6_ok=0
  for cidr in "${LAN_CIDRS[@]}"; do
    if [[ "$cidr" == *:* ]] && [ "$v6_ok" = 0 ]; then
      warn "ufw has IPV6=no; skipping IPv6 subnet ${cidr}"
      continue
    fi
    for entry in "${FW_PORTS[@]}"; do
      read -r port proto <<< "$entry"
      if ufw_has_rule "$port" "$proto" "$cidr"; then
        c_ok "ufw: ${port}/${proto} from ${cidr} already allowed"
      else
        fw_ufw allow from "$cidr" to any port "$port" proto "$proto" comment projectachilles >/dev/null \
          || fail firewall "ufw allow ${port}/${proto} from ${cidr} failed"
        c_ok "ufw: allowed ${port}/${proto} from ${cidr}"
      fi
    done
  done
}

firewall_firewalld() {
  local cidr entry port proto family rule added=0
  for cidr in "${LAN_CIDRS[@]}"; do
    family=ipv4; [[ "$cidr" == *:* ]] && family=ipv6
    for entry in "${FW_PORTS[@]}"; do
      read -r port proto <<< "$entry"
      rule="rule family=\"${family}\" source address=\"${cidr}\" port port=\"${port}\" protocol=\"${proto}\" accept"
      if fw_fcmd --permanent "--query-rich-rule=${rule}" >/dev/null 2>&1; then
        c_ok "firewalld: ${port}/${proto} from ${cidr} already allowed"
      else
        fw_fcmd --permanent "--add-rich-rule=${rule}" >/dev/null \
          || fail firewall "firewall-cmd add rule ${port}/${proto} from ${cidr} failed"
        added=1
        c_ok "firewalld: allowed ${port}/${proto} from ${cidr}"
      fi
    done
  done
  if [ "$added" = 1 ]; then
    fw_fcmd --reload >/dev/null || fail firewall "firewall-cmd --reload failed"
  fi
}

if [ "${#LAN_CIDRS[@]}" -gt 0 ] && { [ "$RENDER_ONLY" = 0 ] || [ "${ACHILLES_FIREWALL_TEST:-}" = 1 ]; }; then
  phase firewall "Opening 80/443 to the LAN subnets"
  ufw_active=0; firewalld_active=0
  if root_has ufw && [ "$(fw_ufw status 2>/dev/null | head -n1)" = "Status: active" ]; then
    ufw_active=1
  fi
  if root_has firewall-cmd && [ "$(fw_fcmd --state 2>/dev/null || true)" = "running" ]; then
    firewalld_active=1
  fi
  if [ "$ufw_active" = 1 ]; then
    [ "$firewalld_active" = 0 ] || warn "firewalld is also active; only ufw rules were added"
    firewall_ufw
  elif [ "$firewalld_active" = 1 ]; then
    firewall_firewalld
  else
    warn "No active host firewall — ports are reachable from any network that can route to ${CADDY_BIND_IP:-this host}"
  fi
  ok firewall
fi

# ---------------------------------------------------------------------------
# 8. Bring the stack up
# ---------------------------------------------------------------------------
# sources_clean: succeeds when nothing under backend/ or frontend/ differs from
# HEAD. --untracked-files=all overrides a host status.showUntrackedFiles=no (a
# new source file is built into the image); --no-optional-locks keeps a root
# run from rewriting a user-owned .git/index. Fails outside a git checkout.
sources_clean() {
  local dirty
  dirty="$(git -C "$REPO_ROOT" --no-optional-locks status --porcelain --untracked-files=all \
    -- backend frontend 2>/dev/null)" || return 1
  [ -z "$dirty" ]
}

# prebuilt_reuse_blocker: prints nothing and succeeds when the backend and
# frontend images were built from the checked-out commit (their
# io.projectachilles.commit label, set by docker-compose.server.yml), so `up`
# can skip the rebuild. Otherwise prints the one reason it can't and fails.
# The appliance ships the images pre-built and is often offline, so a rebuild
# has to say why. CHECKOUT_HEAD and SOURCES_CLEAN are set before `up`
# (ACHILLES_GIT_COMMIT is empty both outside git and when the tree is dirty).
prebuilt_reuse_blocker() {
  if [ "$FORCE_BUILD" != 0 ]; then
    echo "ACHILLES_FORCE_BUILD is set"; return 1
  fi
  if [ -z "$CHECKOUT_HEAD" ]; then
    echo "no commit for this checkout"; return 1
  fi
  if [ "$SOURCES_CLEAN" != 1 ]; then
    echo "backend/ or frontend/ has local changes"; return 1
  fi
  local svc
  for svc in backend frontend; do
    if ! image_at_commit "${COMPOSE_PROJECT_NAME}-${svc}"; then
      echo "no ${COMPOSE_PROJECT_NAME}-${svc} image built from ${ACHILLES_GIT_COMMIT:0:12}"; return 1
    fi
  done
}

# image_at_commit IMAGE: succeeds when IMAGE exists and its
# io.projectachilles.commit label is ACHILLES_GIT_COMMIT (never when that is
# empty).
image_at_commit() {
  local label
  [ -n "$ACHILLES_GIT_COMMIT" ] || return 1
  label="$($DOCKER image inspect --format '{{ index .Config.Labels "io.projectachilles.commit" }}' \
    "$1" 2>/dev/null)" || return 1
  [ "$label" = "$ACHILLES_GIT_COMMIT" ]
}

# retag_appliance_images: the appliance ships its images as achilles-server-*
# (the default project name). A restore can bring a backup's other
# COMPOSE_PROJECT_NAME (older installs use their directory name), and compose
# would then rebuild: online only, 10+ minutes, a second copy of the images.
# When the project's own images are not at HEAD but both achilles-server-*
# images are, tag those to the project's names so `up` reuses them.
retag_appliance_images() {
  local svc need=0
  [ "$COMPOSE_PROJECT_NAME" != achilles-server ] || return 0
  [ "$FORCE_BUILD" = 0 ] && [ -n "$ACHILLES_GIT_COMMIT" ] || return 0
  for svc in backend frontend; do
    image_at_commit "${COMPOSE_PROJECT_NAME}-${svc}" || need=1
    image_at_commit "achilles-server-${svc}" || return 0
  done
  [ "$need" = 1 ] || return 0
  c_info "Tagging the appliance's pre-built achilles-server-* images as ${COMPOSE_PROJECT_NAME}-* (built from ${ACHILLES_GIT_COMMIT:0:12})"
  for svc in backend frontend; do
    $DOCKER tag "achilles-server-${svc}" "${COMPOSE_PROJECT_NAME}-${svc}" \
      || c_warn "Could not tag achilles-server-${svc} as ${COMPOSE_PROJECT_NAME}-${svc}"
  done
}

# checkout_commit: HEAD of this checkout, or nothing when REPO_ROOT is not the
# top of its own git repository (no .git, an unborn repo, or a copy without
# .git sitting inside another repository).
checkout_commit() {
  local top
  top="$(git -C "$REPO_ROOT" rev-parse --show-toplevel 2>/dev/null)" || return 0
  [ "$(cd "$top" && pwd -P)" = "$(cd "$REPO_ROOT" && pwd -P)" ] || return 0
  git -C "$REPO_ROOT" rev-parse --verify -q HEAD 2>/dev/null || true
}

# checkout_release_tag: the v<x>.<y>.<z> tag HEAD is exactly on, or nothing.
# The backend gets it at run time as GIT_TAG and only then calls itself an
# official release (About dialog); a commit after the tag has no such tag.
checkout_release_tag() {
  git -C "$REPO_ROOT" describe --tags --exact-match --match 'v[0-9]*' HEAD 2>/dev/null || true
}

# caddy_predates_caddyfile: 0 = the running Caddy container started before
# deploy/caddy/Caddyfile was last modified (same second counts: one extra
# restart, never a missed one), 1 = it did not, or Caddy is not running (it
# reads the file whenever it next starts), 2 = could not check.
caddy_predates_caddyfile() {
  local cid started started_s file_s
  cid="$($DOCKER compose -f "$COMPOSE_FILE" ps -q caddy 2>/dev/null)" || return 2
  cid="$(printf '%s\n' "$cid" | head -n1)"
  [ -n "$cid" ] || return 1
  started="$($DOCKER inspect -f '{{.State.StartedAt}}' "$cid" 2>/dev/null)" || return 2
  started_s="$(date -d "$started" +%s 2>/dev/null)" || return 2
  file_s="$(stat -c %Y "${CADDY_DIR}/Caddyfile" 2>/dev/null)" || return 2
  [ "$file_s" -ge "$started_s" ] || return 1
}

# compose_up ARGS...: `docker compose up -d ARGS` in the repo. sudo's env_reset
# drops exported variables, so through sudo the commit and tag are passed explicitly.
compose_up() {
  local -a via=()
  if [ "$DOCKER" != docker ]; then
    [ -z "$SUDO" ] || via=("$SUDO")
    via+=(env "ACHILLES_GIT_COMMIT=${ACHILLES_GIT_COMMIT}" "ACHILLES_GIT_TAG=${ACHILLES_GIT_TAG}")
  fi
  ( cd "$REPO_ROOT" && "${via[@]}" docker compose -f "$COMPOSE_FILE" up -d "$@" )
}

# backend_came_up: OIDC mode, after `up` returned 0. Compose's own wait may
# not fail on a backend that refuses to start (it keeps polling a "starting"
# container, or skips the wait), so ask Docker for the backend container's
# state every 3 seconds, for at most HEALTH_WAIT seconds. Succeeds when it is
# healthy, or still starting when the wait ends (a warning: a slow first
# start is not a failure). Fails, with BACKEND_DOWN set to what was seen,
# when it is restarting, exited, dead or unhealthy, or restarted since the
# first look. A state that cannot be read counts as still starting.
BACKEND_DOWN=""
backend_came_up() {
  local cid="" state status health count first="" announced=0 deadline=$((SECONDS + HEALTH_WAIT))
  local fmt='{{.State.Status}} {{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}} {{.RestartCount}}'
  while :; do
    if [ -z "$cid" ]; then
      cid="$($DOCKER compose -f "$COMPOSE_FILE" ps -a -q backend 2>/dev/null | head -n1)" || cid=""
    fi
    state=""
    if [ -n "$cid" ]; then
      state="$($DOCKER inspect -f "$fmt" "$cid" 2>/dev/null)" || state=""
    fi
    status="" health="" count=""
    read -r status health count _ <<< "$state" || true
    case "$status" in
      restarting|exited|dead) BACKEND_DOWN="is ${status}"; return 1 ;;
    esac
    if [ "$health" = unhealthy ]; then BACKEND_DOWN="is unhealthy"; return 1; fi
    if [[ "$count" =~ ^[0-9]+$ ]]; then
      [ -n "$first" ] || first="$count"
      if [ "$count" -gt "$first" ]; then
        BACKEND_DOWN="keeps restarting (restart count ${first}, then ${count})"; return 1
      fi
    fi
    [ "$health" != healthy ] || return 0
    if [ "$announced" = 0 ]; then
      announced=1
      c_info "Waiting for the backend to report healthy (up to ${HEALTH_WAIT} s)…"
    fi
    if [ "$SECONDS" -ge "$deadline" ]; then
      warn "The backend is not healthy yet after ${HEALTH_WAIT} seconds; it may still be starting. Check it with: ${HEALTH_CMD}"
      return 0
    fi
    sleep 3
  done
}

# show_backend_refusal: OIDC mode, after a failed start. Prints the backend's
# own sign-in or organization refusal from its log since this run's `up`
# began (UP_SINCE), so an older container's refusal is never shown.
show_backend_refusal() {
  local lines
  lines="$($DOCKER compose -f "$COMPOSE_FILE" logs --no-color --no-log-prefix --since "$UP_SINCE" --tail 60 backend 2>/dev/null \
    | sign_in_error_lines)" || true
  [ -n "$lines" ] || return 0
  printf 'The backend did not start (docker compose logs backend):\n%s\n' "$lines" >&2
  case "$lines" in
    *"$OIDC_CA_IN_CONTAINER"*) printf '(%s is deploy/oidc/ca.pem on this server)\n' "$OIDC_CA_IN_CONTAINER" >&2 ;;
  esac
}

# start_stack ARGS...: compose_up. In OIDC mode a backend that refuses its
# sign-in settings exits, restarts and never becomes healthy: when `up` fails,
# or returns 0 but backend_came_up finds the backend down, print the
# backend's own reason from its log. Returns non-zero when the stack did not
# come up.
UP_SINCE=""
start_stack() {
  local rc=0
  [ "$AUTH_MODE" != oidc ] || UP_SINCE="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  compose_up "$@" || rc=$?
  [ "$AUTH_MODE" = oidc ] || return "$rc"
  if [ "$rc" -eq 0 ]; then
    backend_came_up && return 0
    rc=1
    printf 'The backend did not come up after docker compose up: it %s.\n' "$BACKEND_DOWN" >&2
  fi
  show_backend_refusal
  if [ "$PREV_OIDC" = 0 ]; then
    printf 'To go back to Clerk sign-in: achilles-installer auth set --mode clerk (without the installer: remove AUTH_MODE=oidc from %s and run this script again with ACHILLES_SWITCH_AUTH_MODE=1).\n' "$CONFIG_FILE" >&2
  fi
  return "$rc"
}

if [ "$RENDER_ONLY" = 0 ]; then
  phase up "Building and starting the stack (this can take several minutes)"
  # Compose stamps the images with it (label, and the backend's GIT_COMMIT
  # build arg that /api/health reports). Empty outside a git checkout, and
  # when backend/ or frontend/ is modified: an image built from a patched tree
  # must never look like HEAD's, or reverting the patch would reuse it.
  ACHILLES_GIT_COMMIT=""
  CHECKOUT_HEAD="$(checkout_commit)"
  SOURCES_CLEAN=0
  # The release tag is a run-time value (compose `environment:`), not a build
  # arg: the images may be reused from an earlier build of the same commit.
  # Empty, like the commit, when the sources are modified.
  ACHILLES_GIT_TAG=""
  if sources_clean; then
    SOURCES_CLEAN=1
    ACHILLES_GIT_COMMIT="$CHECKOUT_HEAD"
    [ -z "$CHECKOUT_HEAD" ] || ACHILLES_GIT_TAG="$(checkout_release_tag)"
  fi
  export ACHILLES_GIT_COMMIT ACHILLES_GIT_TAG
  if [ "$TLS_MODE" = "acme-dns" ]; then
    c_info "Building custom Caddy image with DNS plugin (${CADDY_DNS_MODULE})"
    $DOCKER build -t "$CADDY_IMAGE" \
      --build-arg "CADDY_DNS_MODULE=${CADDY_DNS_MODULE}" \
      "${CADDY_DIR}"
    c_ok "Built ${CADDY_IMAGE}"
  fi
  retag_appliance_images
  if REBUILD_REASON="$(prebuilt_reuse_blocker)"; then
    c_ok "Using the pre-built images for ${ACHILLES_GIT_COMMIT:0:12}"
    start_stack
  else
    c_info "Rebuilding the backend and frontend images: ${REBUILD_REASON}"
    start_stack --build
  fi
  c_ok "Containers started"
  # OIDC mode: Caddy reads deploy/caddy/Caddyfile only at start (its admin API
  # is off), and `up` leaves a running Caddy alone when only that bind-mounted
  # file changed, so an upgraded install would keep logging the sign-in
  # callback's code and state. Restart it once when it started before the
  # file last changed (ca-renew.sh's comparison). achilles-ca's own restart
  # below does it then (--force), so Caddy never restarts twice in one run.
  CADDY_STALE=0
  if [ "$AUTH_MODE" = oidc ]; then
    stale_rc=0
    caddy_predates_caddyfile || stale_rc=$?
    case "$stale_rc" in
      0) CADDY_STALE=1; c_ok "Restarting Caddy: it started before deploy/caddy/Caddyfile last changed" ;;
      1) : ;;
      *) warn "Could not compare Caddy's start time with deploy/caddy/Caddyfile. If Caddy ran before this upgrade, restart it: docker compose -f docker-compose.server.yml restart caddy" ;;
    esac
    if [ "$CADDY_STALE" = 1 ] && [ "$TLS_MODE" != "achilles-ca" ]; then
      $DOCKER compose -f "$COMPOSE_FILE" restart caddy || fail up "could not restart Caddy (see the output above)."
    fi
  fi
  # `up` leaves a running Caddy alone when only the bind-mounted CA files
  # changed (rotation, `ca init --rotate`, `ca renew`), and Caddy reads them
  # only at start. Restart it, with its cached leaves deleted, when the
  # intermediate is newer than the container: the timer's own check
  # (ca-renew.sh), so a re-run with nothing changed restarts nothing. When
  # this run's `ca` phase changed the intermediate (a rotation, or a CA created
  # for an install that ran another TLS mode), always do it (--force): `up`
  # may have recreated Caddy, so its start time is fresh, but the caddy-data
  # volume still caches leaves from the previous CA.
  if [ "$TLS_MODE" = "achilles-ca" ]; then
    caddy_ca_check=(env "ACHILLES_CA_DIR=${CA_DIR}" "ACHILLES_REPO_ROOT=${REPO_ROOT}"
      /bin/sh "${SCRIPT_DIR}/ca-renew.sh" --restart-only)
    if [ "$CA_CHANGED" = 1 ] || [ "$CADDY_STALE" = 1 ]; then caddy_ca_check+=(--force); fi
    ca_as_root "${caddy_ca_check[@]}" || fail up "could not restart Caddy onto the current CA (see the output above)."
  fi
  ok up
fi

# ---------------------------------------------------------------------------
# 9. Post-install: export internal root CA when relevant
# ---------------------------------------------------------------------------
if [ "$RENDER_ONLY" = 0 ] && [ "$TLS_MODE" = "internal" ]; then
  phase ca-export "Exporting Caddy internal root CA for agents/browsers"
  ROOT_CA_SRC="/data/caddy/pki/authorities/local/root.crt"
  ROOT_CA_DST="${CADDY_DIR}/certs/root-ca.crt"
  for _ in $(seq 1 15); do
    if $DOCKER compose -f "$COMPOSE_FILE" exec -T caddy test -f "$ROOT_CA_SRC" 2>/dev/null; then
      $DOCKER compose -f "$COMPOSE_FILE" exec -T caddy cat "$ROOT_CA_SRC" > "$ROOT_CA_DST"
      c_ok "Root CA written to ${ROOT_CA_DST}"
      break
    fi
    sleep 2
  done
  [ -s "$ROOT_CA_DST" ] || warn "Root CA not exported yet — re-run after Caddy finishes starting: docker compose -f $COMPOSE_FILE exec caddy cat $ROOT_CA_SRC"
  ok ca-export
fi

# ---------------------------------------------------------------------------
# 10. Endpoint bootstrap scripts, root fingerprint pinned (achilles-ca only)
# ---------------------------------------------------------------------------
if [ "$TLS_MODE" = "achilles-ca" ]; then
  phase bootstrap "Rendering endpoint bootstrap scripts"
  installer ca bootstrap --dir "$CA_DIR" --host "$ACHILLES_DOMAIN" --out "$ONPREM_DIR" \
    || fail bootstrap "achilles-installer ca bootstrap failed (see the output above)."
  ok bootstrap
fi

# ---------------------------------------------------------------------------
# 11. Weekly intermediate-CA renewal timer (achilles-ca only)
# ---------------------------------------------------------------------------
# scripts/ca-renew.sh renews when < 180 days remain, and restarts Caddy (which
# reads the CA files only at start) whenever the intermediate is newer than the
# running container. The service runs as root, so it runs
# root-owned copies of ca-renew.sh and achilles-installer in LIB_DIR: the repo
# copies may be writable by the (non-root) install user, and running them
# would hand that user root. Copies and units are rewritten only when their
# content changes, so a re-run does not reload systemd.
if [ "$RENDER_ONLY" = 0 ] && [ "$TLS_MODE" = "achilles-ca" ]; then
  phase renew-timer "Installing the weekly CA renewal timer"
  if ! command -v systemctl >/dev/null 2>&1; then
    warn "systemctl not found: no renewal timer installed. Run ${SCRIPT_DIR}/ca-renew.sh weekly yourself."
  else
    # Always (re)asserted: root:root 0755 even if the directory already exists.
    as_root install -d -o root -g root -m 0755 "$LIB_DIR" \
      || fail renew-timer "could not create ${LIB_DIR}"
    install_root_copy "$ACHILLES_INSTALLER_BIN" "${LIB_DIR}/achilles-installer"
    install_root_copy "${SCRIPT_DIR}/ca-renew.sh" "${LIB_DIR}/ca-renew.sh"
    unit_tmp="$(mktemp -d)"
    cat > "${unit_tmp}/${RENEW_UNIT}.service" <<EOF
# Installed by ProjectAchilles scripts/deploy-server.sh; re-running it rewrites this file.
[Unit]
Description=Renew the ProjectAchilles intermediate CA when it nears expiry
Wants=docker.service
After=docker.service

[Service]
Type=oneshot
Environment="ACHILLES_INSTALLER_BIN=${LIB_DIR}/achilles-installer"
Environment="ACHILLES_CA_DIR=${CA_DIR}"
Environment="ACHILLES_REPO_ROOT=${REPO_ROOT}"
ExecStart=/bin/sh "${LIB_DIR}/ca-renew.sh"
EOF
    cat > "${unit_tmp}/${RENEW_UNIT}.timer" <<EOF
# Installed by ProjectAchilles scripts/deploy-server.sh; re-running it rewrites this file.
[Unit]
Description=Weekly ProjectAchilles intermediate CA renewal check

[Timer]
OnCalendar=weekly
Persistent=true

[Install]
WantedBy=timers.target
EOF
    units_changed=0
    for f in "${RENEW_UNIT}.service" "${RENEW_UNIT}.timer"; do
      if ! cmp -s "${unit_tmp}/${f}" "${SYSTEMD_DIR}/${f}"; then
        as_root install -m 0644 "${unit_tmp}/${f}" "${SYSTEMD_DIR}/${f}" \
          || fail renew-timer "could not install ${SYSTEMD_DIR}/${f}"
        units_changed=1
      fi
    done
    rm -rf "$unit_tmp"
    if [ "$units_changed" = 1 ]; then
      as_root systemctl daemon-reload || fail renew-timer "systemctl daemon-reload failed"
    fi
    if ! systemctl is-enabled --quiet "${RENEW_UNIT}.timer" || ! systemctl is-active --quiet "${RENEW_UNIT}.timer"; then
      as_root systemctl enable --now "${RENEW_UNIT}.timer" \
        || fail renew-timer "could not enable ${RENEW_UNIT}.timer"
    elif [ "$units_changed" = 1 ]; then
      as_root systemctl restart "${RENEW_UNIT}.timer" \
        || fail renew-timer "could not restart ${RENEW_UNIT}.timer"
    fi
    c_ok "${RENEW_UNIT}.timer active (weekly)"
  fi
  ok renew-timer
fi

if [ "$RENDER_ONLY" = 1 ]; then
  echo
  c_ok "Render-only run complete: config files written; Docker was not touched."
  exit 0
fi

# ---------------------------------------------------------------------------
# Done
# ---------------------------------------------------------------------------
echo
c_ok "ProjectAchilles is deploying at ${PUBLIC_URL}"
echo
echo "Next steps:"
if [ "$TLS_MODE" = "achilles-ca" ]; then
  echo "  • DNS: ensure ${ACHILLES_DOMAIN} resolves to ${BIND_IP_BARE} for every endpoint."
else
  echo "  • DNS: ensure an A record points ${ACHILLES_DOMAIN} at this server's IP."
fi
case "$TLS_MODE" in
  acme-http) echo "  • TLS: Caddy will fetch a Let's Encrypt cert once DNS + ports 80/443 are reachable." ;;
  acme-dns)  echo "  • TLS: Caddy will fetch a Let's Encrypt cert via DNS-01 (no inbound 80/443 needed)." ;;
  internal)  echo "  • TLS: self-signed. Install deploy/caddy/certs/root-ca.crt in browsers, and in each"
             echo "         endpoint's OS trust store (Windows: LocalMachine\\Root) BEFORE running the"
             echo "         agent with --enroll: enrollment trusts only the OS trust store." ;;
  byo)       echo "  • TLS: using your cert at deploy/caddy/certs/. Ensure clients trust its issuing CA." ;;
  achilles-ca)
             echo "  • TLS: ProjectAchilles CA for ${CA_ZONE}. Endpoints must trust its root BEFORE --enroll:"
             echo "         run ${ONPREM_DIR}/bootstrap-windows.ps1 (or: sudo bash bootstrap-unix.sh <TOKEN>) on each endpoint."
             echo "         It fetches http://${ACHILLES_DOMAIN}/ca/root.cer and checks the pinned fingerprint."
             echo "         Fleets: distribute ${CA_DIR}/public/root.cer by GPO (trust only, no tokens)." ;;
esac
echo "  • Logs:    docker compose -f docker-compose.server.yml logs -f"
echo "  • Status:  docker compose -f docker-compose.server.yml ps"
echo "  • Health:  ${HEALTH_CMD}"
if [ "$AUTH_MODE" = oidc ]; then
  echo "  • Sign-in: OIDC (${OIDC_ISSUER})"
  echo "  • Register this redirect URI at the provider: ${OIDC_PUBLIC_URL}/api/auth/oidc/callback"
  echo "  • The first administrator is whoever holds the admin role value at the provider."
fi
