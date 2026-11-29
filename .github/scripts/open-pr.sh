#!/usr/bin/env bash
# Commits the working tree changes as github-actions[bot] to a new branch, opens a pull request
# to main and starts ci.yml on that branch: a pull request opened with GITHUB_TOKEN does not
# start pull_request workflows, a workflow_dispatch does (its checks show on the PR).
#   open-pr.sh <branch> <title> <body file>
# Needs GH_TOKEN (contents, pull-requests and actions: write) and a checkout whose credentials
# can push. Fails if the branch already exists, so a run never overwrites an open PR.
set -euo pipefail
branch="${1:?branch}" title="${2:?title}" body="${3:?body file}"
if git ls-remote --exit-code --heads origin "refs/heads/$branch" >/dev/null; then
  echo "::error::branch $branch already exists (an open PR?): merge or close it and delete the branch first"
  exit 1
fi
git -c user.name='github-actions[bot]' -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
  commit --quiet --all --message "$title"
git push --quiet origin "HEAD:refs/heads/$branch"
url="$(gh pr create --base main --head "$branch" --title "$title" --body-file "$body")"
gh workflow run ci.yml --ref "$branch"
echo "Opened $url" | tee -a "$GITHUB_STEP_SUMMARY"
