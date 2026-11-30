#!/bin/sh
# Terraform for infra/capturadora (throwaway branch). Reads the main stack's state and AWS key
# from the unlocked main checkout, and keeps its own state outside the repository.
#
#   MAIN=/path/to/main/checkout ./tf.sh init|plan|apply|destroy|output
set -eu
cd "$(dirname "$0")"
tf=${TERRAFORM:-terraform}
main=${MAIN:-$(git worktree list --porcelain | sed -n '1s/^worktree //p')}
state_dir=${CAPTURADORA_STATE_DIR:-$HOME/.config/spainassist-capturadora}
mkdir -p "$state_dir"
chmod 700 "$state_dir"
case "${1:-}" in
  init)
    shift
    exec "$tf" init -backend-config="path=$state_dir/terraform.tfstate" "$@"
    ;;
  plan | apply | destroy | refresh | import)
    cmd=$1
    shift
    exec "$tf" "$cmd" -var-file="$main/infra/terraform/terraform.tfvars" \
      -var="main_state=$main/infra/terraform/terraform.tfstate" "$@"
    ;;
  *) exec "$tf" "$@" ;;
esac
