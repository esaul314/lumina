#!/bin/bash
set -euo pipefail

# --- LUMINA AUTOMATED SERVER LAUNCHER ---
echo "Starting Lumina Ambient Server..."

# 1. Navigate to project root
cd "$(dirname "$0")"

# ponytail: the installed service already owns the launch configuration.
if [[ -z "${LUMINA_MANUAL_FEEDS_DIR:-}" || -z "${LUMINA_WRITER_LOCK_FILE:-}" ]]; then
  config_home="${XDG_CONFIG_HOME:-${HOME:+$HOME/.config}}"
  service_dir=""
  if command -v systemctl >/dev/null 2>&1; then
    service_dir="$(systemctl --user show lumina.service -p WorkingDirectory --value 2>/dev/null)" || service_dir=""
  fi
  if [[ -z "$service_dir" ]] &&
     { [[ -n "$config_home" && -e "$config_home/systemd/user/lumina.service" ]] ||
       [[ -n "${HOME:-}" && -e "$HOME/.config/systemd/user/lumina.service" ]]; }; then
    echo "Cannot determine the installed Lumina service; refusing an unmanaged launch." >&2
    exit 1
  fi
  if [[ -n "$service_dir" && "$service_dir" == "$(pwd -P)" ]]; then
    service_invocation=""
    if [[ -n "${INVOCATION_ID:-}" ]]; then
      if ! service_invocation="$(systemctl --user show lumina.service -p InvocationID --value 2>/dev/null)"; then
        echo "Cannot determine the installed Lumina service invocation; refusing an unmanaged launch." >&2
        exit 1
      fi
    fi
    # If the service itself uses launch.sh, continue inside that service; do not start it recursively.
    if [[ -z "$service_invocation" || "$service_invocation" != "${INVOCATION_ID:-}" ]]; then
      if [[ -n "${LUMINA_MANUAL_FEEDS_DIR:-}" || -n "${LUMINA_WRITER_LOCK_FILE:-}" ]]; then
        echo "Set both manual-feed owner settings for a direct launch, or neither to use the service." >&2
        exit 1
      fi
      if [[ -n "${LUMINA_REQUIRE_MANUAL_OWNER+x}" ]]; then
        echo "Owner requirement cannot be passed through service start; configure it in the service." >&2
        exit 1
      fi
      echo "Starting the installed Lumina user service."
      exec systemctl --user start lumina.service
    fi
  fi
fi

# ponytail: unmanaged development keeps its original foreground Node behavior.
if [[ "${1:-}" == "--dev" ]]; then exec node server.js; fi

NODE_BIN="${NODE_BIN:-$(command -v node)}"
NODE_VERSION="$(<.nvmrc)"
ACTUAL_NODE_VERSION="$("$NODE_BIN" --version)"
if [[ "$ACTUAL_NODE_VERSION" != "v$NODE_VERSION" ]]; then
  echo "Node runtime mismatch: expected v$NODE_VERSION, got $ACTUAL_NODE_VERSION." >&2
  exit 1
fi

# Do not create a second daemon when the systemd-managed instance already owns
# the public port. A duplicate daemon also creates a shared Chromium singleton
# handoff, which looks like a browser crash loop.
if ss -ltn 2>/dev/null | awk '$4 ~ /:5000$/ { found = 1 } END { exit found ? 0 : 1 }'; then
  echo "Lumina is already listening on port 5000; refusing duplicate launch."
  exit 1
fi

LOCK_FILE="${XDG_RUNTIME_DIR:-/tmp}/lumina-launch.lock"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "Another Lumina launch wrapper is already active; refusing duplicate launch."
  exit 1
fi

# ponytail: exec the pinned runtime directly; no npm/child supervisor wrapper.
echo "Lumina starting. Logs at server.log"
exec "$NODE_BIN" server.js > server.log 2>&1
