#!/bin/sh
# Copies everything the collector has received to ./capturas (or $1), then rebuilds each run's
# trace.zip (services/capturadora-collector/src/rebuild-trace.ts). Needs the main checkout
# unlocked, for the server's SSH key.
set -eu
cd "$(dirname "$0")"
out=${1:-$PWD/capturas}
main=${MAIN:-$(git worktree list --porcelain | sed -n '1s/^worktree //p')}
key=$(mktemp)
trap 'rm -f "$key"' EXIT
(cd "$main/infra/terraform" && terraform output -raw ssh_private_key) >"$key"
ip=$(cd "$main/infra/terraform" && terraform output -raw ipv4_address)
mkdir -p "$out"
rsync -a -e "ssh -i $key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=$main/infra/terraform/.terraform/known_hosts" "root@$ip:/data/sa/capturadora/data/" "$out/"
for install in "$out"/*/*/; do
  node ../../services/capturadora-collector/src/rebuild-trace.ts "$install"
done
