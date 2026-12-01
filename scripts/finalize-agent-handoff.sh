#!/bin/sh
# Run in a normal terminal: this task's sandbox cannot write the source .git.
set -eu

script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
cd -- "$script_dir/.."
expected_branch=codex/finance-016-upcoming-expenses
branch=$(git symbolic-ref --quiet --short HEAD)
if [ "$branch" != "$expected_branch" ]; then
  printf 'Expected %s; found %s. No files staged.\n' "$expected_branch" "$branch" >&2
  exit 1
fi
if [ "$#" -gt 1 ]; then
  printf 'Usage: sh %s [imported-handoff-ref]\n' "$0" >&2
  exit 1
fi
git diff --check
git add -A
if ! git diff --cached --quiet; then
  git commit -m 'chore: preserve working branch and prepare agent handoff'
fi
printf 'Working checkpoint: %s\n' "$(git rev-parse HEAD)"

source_ref=${1:-naaseh-handoff/handoff/agent-handoff-20261130}
if ! source_commit=$(git rev-parse --verify --quiet --end-of-options "$source_ref^{commit}"); then
  printf 'Checkpoint saved; imported ref is missing: %s\n' "$source_ref" >&2
  printf 'Import that ref, then rerun this script. No push was performed.\n' >&2
  exit 2
fi
source_path=handoff/NAASEH_AGENT_HANDOFF.md
git cat-file -e "$source_commit:$source_path"
destination=handoff/agent-20261130/imported
mkdir -p "$destination"
if [ -e "$destination/NAASEH_AGENT_HANDOFF.md" ]; then
  printf 'Imported handoff already exists. Inspect it before replacing it.\n' >&2
  exit 2
fi
git show "$source_commit:$source_path" > "$destination/NAASEH_AGENT_HANDOFF.md"
python3 - "$source_ref" "$source_commit" "$source_path" <<'PY'
import json, pathlib, sys
ref, commit, path = sys.argv[1:]
out = pathlib.Path('handoff/agent-20261130/imported/provenance.json')
out.write_text(json.dumps({'source_ref': ref, 'source_commit': commit,
    'source_path': path, 'status': 'Copied verbatim; agent synthesis still required.'}, indent=2) + '\n')
PY
git add -- "$destination"
git commit -m 'docs: preserve imported November 30 agent handoff with provenance'
printf 'Handoff source preserved at %s.\n' "$(git rev-parse HEAD)"
printf 'Next agent must read both handoffs and finish the synthesis. No push was performed.\n'
git status --short
