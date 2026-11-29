#!/usr/bin/env bash
# Prints the titles of the pull requests merged since the previous release tag, one per line
# (squash merges: one commit per PR, its subject is the PR title). The release PRs themselves
# ("chore(release): vX.Y.Z", "chore(release-list): ...", and the older "Release vX.Y.Z: version
# bump", "Release list: ...") are left out, and so are the changes users do not see (docs, ci,
# chore, refactor, test, build); the type prefix ("fix(ui): ") and the " (#N)" are cut off.
#   release-notes.sh <ref>   ref = the new release (tag or commit); needs full history and tags
set -euo pipefail
ref="${1:?usage: release-notes.sh <ref>}"
prev="$(git describe --tags --abbrev=0 --match 'v[0-9]*.[0-9]*.[0-9]*' "${ref}^" 2>/dev/null || true)"
range="${prev:+$prev..}$ref"
git log --no-merges --format=%s "$range" \
  | grep -Ev '^(Release (v[0-9]|list:)|(docs|ci|chore|refactor|test|build)(\([^)]*\))?: )' \
  | sed -E -e 's/ \(#[0-9]+\)$//' -e 's/^[a-z]+(\([^)]*\))?!?: //' \
  || true
