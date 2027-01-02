#!/usr/bin/env bash
# One step of a deploy of Ambient Cloud from GitHub (.github/workflows/deploy.yml):
#   ops/deploy-cloud.sh convex|core|teams
# Everything it needs is in the environment: CONVEX_DEPLOY_KEY, or DEPLOY_SSH_KEY,
# DEPLOY_KNOWN_HOSTS and DEPLOY_CORE_HOST or DEPLOY_TEAM_HOSTS (user@host, one per line).
# The log is public: hosts are masked before anything can print them.
set -euo pipefail
cd "$(dirname "$0")/.."

need() { [ -n "${!1:-}" ] || { echo "$1 isn't set in the production environment (ops/README.md)" >&2; exit 1; }; }

mask() { [ -z "${GITHUB_ACTIONS:-}" ] || printf '::add-mask::%s\n' "$1"; }

# An SSH setup for this run only: the key, and the servers' known host keys, so a machine that
# answers in a server's place gets nothing.
use_ssh() {
  need DEPLOY_SSH_KEY; need DEPLOY_KNOWN_HOSTS
  dir=$(mktemp -d); trap 'rm -rf "$dir"' EXIT
  (umask 077; printf '%s\n' "$DEPLOY_SSH_KEY" > "$dir/key"; printf '%s\n' "$DEPLOY_KNOWN_HOSTS" > "$dir/known_hosts")
  mkdir "$dir/bin"
  # deploy.sh calls `ssh`, and rsync does: both find this one first.
  printf '#!/bin/sh\nexec %q -i %q -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=%q -o ConnectTimeout=20 "$@"\n' \
    "$(command -v ssh)" "$dir/key" "$dir/known_hosts" > "$dir/bin/ssh"
  chmod 755 "$dir/bin/ssh"
  PATH="$dir/bin:$PATH"
  # The children don't need them any more.
  unset DEPLOY_SSH_KEY DEPLOY_KNOWN_HOSTS
}

case "${1:-}" in
  convex)
    need CONVEX_DEPLOY_KEY
    (cd control && npx --no-install convex deploy)
    # It regenerates these; deploy.sh ships what git has.
    git checkout -q -- control/convex/_generated
    ;;
  core)
    need DEPLOY_CORE_HOST
    mask "$DEPLOY_CORE_HOST"; mask "${DEPLOY_CORE_HOST#*@}"
    use_ssh
    ops/deploy.sh core "$DEPLOY_CORE_HOST"
    ;;
  teams)
    need DEPLOY_TEAM_HOSTS
    mapfile -t hosts < <(printf '%s\n' "$DEPLOY_TEAM_HOSTS" | tr -d '\r' | sed 's/[[:space:]]//g; /^$/d')
    for host in "${hosts[@]}"; do mask "$host"; mask "${host#*@}"; done
    use_ssh
    # One at a time, and the rest stay as they are when one fails.
    n=0
    for host in "${hosts[@]}"; do
      n=$((n + 1)); echo "team server $n of ${#hosts[@]}"
      ops/deploy.sh team "$host"
    done
    ;;
  *) echo "usage: ops/deploy-cloud.sh convex|core|teams" >&2; exit 2 ;;
esac
