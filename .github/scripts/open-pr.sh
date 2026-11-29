#!/usr/bin/env bash
# Commits the working tree changes as github-actions[bot] to a new branch, opens a pull request to
# main and squash-merges it right away (main takes changes only through pull requests; ours need no
# review: a version, a release list entry). Prints the merge commit on stdout.
#   open-pr.sh <branch> <title> <body file>
# Needs GH_TOKEN (contents and pull-requests: write) and a checkout whose credentials can push.
# A merge made with GITHUB_TOKEN starts no workflows, so it never starts release.yml again.
set -euo pipefail
branch="${1:?branch}" title="${2:?title}" body="${3:?body file}"
if git ls-remote --exit-code --heads origin "refs/heads/$branch" >/dev/null; then
  echo "::error::branch $branch already exists (a PR that failed to merge?): merge or close it and delete the branch first" >&2
  exit 1
fi
git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit --quiet --all --message "$title"
git push --quiet origin "HEAD:refs/heads/$branch"
url="$(gh pr create --base main --head "$branch" --title "$title" --body-file "$body")"
# GitHub computes mergeability in the background: retry for a short while.
for i in 1 2 3 4 5 6; do
  if gh pr merge "$url" --squash --delete-branch >&2; then break; fi
  if [ "$i" = 6 ]; then
    echo "::error::could not merge $url" >&2
    exit 1
  fi
  sleep $((i * 5))
done
sha="$(gh pr view "$url" --json mergeCommit --jq .mergeCommit.oid)"
echo "Merged $url as $sha" | tee -a "$GITHUB_STEP_SUMMARY" >&2
echo "$sha"
