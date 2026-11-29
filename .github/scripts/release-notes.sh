#!/usr/bin/env bash
# Prints the titles of the pull requests merged since the previous release tag, one per line
# (squash merges: one commit per PR, its subject is the PR title). The release PRs themselves
# ("Release vX.Y.Z: version bump", "Release list: ...") are left out, and so is the " (#N)".
#   release-notes.sh <ref>   ref = the new release (tag or commit); needs full history and tags
set -euo pipefail
ref="${1:?usage: release-notes.sh <ref>}"
prev="$(git describe --tags --abbrev=0 --match 'v[0-9]*.[0-9]*.[0-9]*' "${ref}^" 2>/dev/null || true)"
range="${prev:+$prev..}$ref"
git log --no-merges --format=%s "$range" \
  | grep -Ev '^Release (v[0-9]|list:)' \
  | sed -E 's/ \(#[0-9]+\)$//' \
  || true
