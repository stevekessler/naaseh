#!/bin/sh
# Fetch every origin branch once, create local tracking branches, and safely
# fast-forward existing local branches without checking out or merging anything.
set -eu

if [ "$#" -gt 1 ] || [ "${1:-}" = --help ] || [ "${1:-}" = -h ]; then
  printf 'Usage: sh %s [repository-directory]\n' "$0"
  exit 0
fi

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd -- "${1:-$script_dir/..}"
git rev-parse --show-toplevel >/dev/null
git remote get-url origin >/dev/null

# An explicit refspec fetches all branches without changing remote configuration.
git fetch --no-recurse-submodules origin '+refs/heads/*:refs/remotes/origin/*' --tags

current_branch=$(git symbolic-ref --quiet --short HEAD || true)
created=0
updated=0
skipped=0
remote_refs=$(git for-each-ref --format='%(refname)' refs/remotes/origin/)

while IFS= read -r remote_ref; do
  [ -n "$remote_ref" ] || continue
  # Ignore symbolic references such as origin/HEAD.
  if git symbolic-ref --quiet "$remote_ref" >/dev/null; then
    continue
  fi
  branch=${remote_ref#refs/remotes/origin/}
  local_ref="refs/heads/$branch"

  if ! git show-ref --verify --quiet "$local_ref"; then
    git branch --no-track "$branch" "$remote_ref"
    # Also works in single-branch clones without widening their fetch config.
    git config "branch.$branch.remote" origin
    git config "branch.$branch.merge" "refs/heads/$branch"
    created=$((created + 1))
    continue
  fi

  if [ "$(git rev-parse "$local_ref")" = "$(git rev-parse "$remote_ref")" ]; then
    continue
  fi

  if [ "$branch" = "$current_branch" ]; then
    printf 'Skipped checked-out branch: %s (remote content downloaded)\n' "$branch"
    skipped=$((skipped + 1))
    continue
  fi

  upstream=$(git for-each-ref --format='%(upstream)' "$local_ref")
  if [ -n "$upstream" ] && [ "$upstream" != "$remote_ref" ]; then
    printf 'Skipped branch tracking another upstream: %s\n' "$branch"
    skipped=$((skipped + 1))
    continue
  fi

  if git merge-base --is-ancestor "$local_ref" "$remote_ref"; then
    # Git refuses to move a branch checked out in any other worktree as well.
    if git branch --force "$branch" "$remote_ref"; then
      printf 'Updated: %s\n' "$branch"
      updated=$((updated + 1))
    else
      printf 'Skipped branch Git could not safely update: %s\n' "$branch"
      skipped=$((skipped + 1))
    fi
  else
    printf 'Preserved branch with local commits: %s\n' "$branch"
    skipped=$((skipped + 1))
  fi
done <<EOF
$remote_refs
EOF

printf '\nAll remote branch content downloaded. Created: %s; updated: %s; preserved: %s.\n' \
  "$created" "$updated" "$skipped"
printf 'Your checked-out branch and working files were left unchanged.\n'
