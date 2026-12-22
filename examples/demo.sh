#!/bin/sh
# Builds an invented repository with five worktrees, to see the pane at work.
# Usage: sh examples/demo.sh [new-directory]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
demo=${1:-$(mktemp -d)/demo}
[ ! -e "$demo" ] || { echo "$demo already exists" >&2; exit 1; }
mkdir -p "$demo/shop/src"
cd "$demo/shop"
git init -q
git symbolic-ref HEAD refs/heads/main
git config user.name demo
git config user.email demo@example.com
git config commit.gpgsign false
for name in search login; do
  mkdir -p "openspec/changes/$name"
  printf -- '- [ ] one\n- [ ] two\n- [ ] three\n' > "openspec/changes/$name/tasks.md"
done
cp "$here/spec-driven.json" .worktree-progress.json
git add -A
git commit -qm 'Start'
for name in search login payments invoices shipping; do
  git worktree add -q -b "feat/$name" "$demo/$name"
done
printf -- '- [x] one\n- [x] two\n- [ ] three\n' > "$demo/search/openspec/changes/search/tasks.md"
mkdir -p "$demo/search/src" "$demo/payments/openspec/changes/payments" "$demo/shipping/src"
echo 'search' > "$demo/search/src/search.js"
printf -- '- [x] one\n- [x] two\n- [x] three\n' > "$demo/login/openspec/changes/login/tasks.md"
echo '{ "stage": "Review", "agent": "reviewer", "waiting": "your answer on the timeout" }' > "$demo/login/.worktree-status.json"
echo '- [ ] one' > "$demo/payments/openspec/changes/payments/tasks.md"
echo 'shipping' > "$demo/shipping/src/shipping.js"
git -C "$demo/shipping" add -A
git -C "$demo/shipping" commit -qm 'Shipping'
git merge -q --no-ff -m 'Merge shipping' feat/shipping
echo "$demo/shop"
