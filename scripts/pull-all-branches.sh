#!/bin/sh
# Fetch every branch from every configured remote, then create local origin
# tracking branches and safely fast-forward local origin branches.
set -eu

if [ "$#" -gt 1 ] || [ "${1:-}" = --help ] || [ "${1:-}" = -h ]; then
  printf 'Usage: sh %s [repository-directory]\n' "$0"
  exit 0
fi

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd -- "${1:-$script_dir/..}"
git rev-parse --show-toplevel >/dev/null
git remote get-url origin >/dev/null

# Explicit refspecs also handle remotes configured as single-branch clones.
# Keep each remote in its own namespace; branches with the same name may differ.
remotes=$(git remote)
while IFS= read -r remote; do
  [ -n "$remote" ] || continue
  printf 'Downloading all branches and tags from %s...\n' "$remote"
  git fetch --no-recurse-submodules "$remote" \
    "+refs/heads/*:refs/remotes/$remote/*" --tags
done <<EOF
$remotes
EOF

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

  worktree_path=$(git for-each-ref --format='%(worktreepath)' "$local_ref")
  if [ -n "$worktree_path" ]; then
    printf 'Preserved branch open in another worktree: %s (remote content downloaded)\n' "$branch"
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

printf '\nAll branch content and tags from configured remotes downloaded.\n'
printf 'Local origin branches created: %s; updated: %s; preserved: %s.\n' \
  "$created" "$updated" "$skipped"
printf 'Fetched content is stored in Git; viewing another branch requires git switch or git show.\n'
printf 'This does not merge branches, import bundles, or discover unconfigured remotes.\n'
printf 'Checked-out branches and working files were left unchanged.\n'
handoff_ref=naaseh-handoff/handoff/agent-handoff-20261130
if git rev-parse --verify --quiet --end-of-options "$handoff_ref^{commit}" >/dev/null; then
  printf 'November 30 handoff ref is available: %s\n' "$handoff_ref"
else
  printf 'November 30 handoff ref is still unavailable: %s\n' "$handoff_ref"
  printf 'Its source remote URL or Git bundle is needed if it is not on a configured remote.\n'
fi
