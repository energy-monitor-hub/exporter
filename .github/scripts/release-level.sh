#!/usr/bin/env bash
# Prints the release level of a range of commits on main: major, minor, patch or none.
# Squash merges make each commit subject a PR title, checked by pr-title.yml:
#   feat!: / fix!: / any type with "!", or "BREAKING CHANGE" in the body -> major
#   feat: -> minor;  fix: / perf: -> patch;  docs: ci: chore: refactor: test: build: revert: -> none
# The highest level in the range wins. While the version is 0.x, major becomes minor (0.x has no
# stable API: a breaking change raises 0.4.x to 0.5.0, not 1.0.0).
#   release-level.sh <range> <current version>
set -euo pipefail
range="${1:?range}" version="${2:?version}"
level=none
rank() { case "$1" in major) echo 3 ;; minor) echo 2 ;; patch) echo 1 ;; *) echo 0 ;; esac; }
raise() { if [ "$(rank "$1")" -gt "$(rank "$level")" ]; then level="$1"; fi; }
while IFS= read -r -d '' commit; do
  subject="${commit%%$'\n'*}"
  body="${commit#*$'\n'}"
  if [[ "$subject" =~ ^[a-z]+(\([^\)]*\))?!: ]] || grep -q '^BREAKING[ -]CHANGE' <<<"$body"; then
    raise major
  elif [[ "$subject" =~ ^feat(\([^\)]*\))?: ]]; then
    raise minor
  elif [[ "$subject" =~ ^(fix|perf)(\([^\)]*\))?: ]]; then
    raise patch
  fi
done < <(git log --no-merges --format='%s%n%b%x00' "$range")
if [ "$level" = major ] && [[ "$version" == 0.* ]]; then level=minor; fi
echo "$level"
