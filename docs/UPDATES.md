# Exporter updates

**English** · [Українська](uk/UPDATES.md)

New device models and decoder fixes arrive as signed decoder packs
([DECODER_PACKS.md](DECODER_PACKS.md)), without a new image. This page is about the rest:
new versions of the exporter itself.

## How an update works

With Docker Compose (`deploy/compose.yaml` without a clone, or `deploy/docker-compose.yml` in a
clone) the status page has an **Update to vX.Y.Z** button. Nothing to edit, nothing to run.

- The exporter checks the release list: `EXPORTER_UPDATES=notify` (default) or `off`;
  `EXPORTER_CHANNEL=stable` (default) or `beta`;
  the list is `<dashboard>/releases/releases.json` of the project's dashboard, or of `DASHBOARD_URL`,
  or `EXPORTER_RELEASES_URL` (the updater reads them from the exporter container's environment).
  Without a trusted key nothing is fetched. About a minute after start and then daily it fetches `releases.json` and
  its signature (Ed25519, the same keys as decoder packs), refuses an expired or older list, and
  compares the versions. The request carries no identifiers; the hosting sees the IP address and
  the time.
- When there is a newer version on your channel, the status page says so and shows the button.
  If the running version was revoked, the banner is red.
- The button asks the **updater**, a second small container from the same image. The exporter
  sends it only a version number. The updater then, by itself:
  1. fetches and verifies the signed release list again, and takes the version's **digest** from
     it (only a non-revoked version on your channel, newer than the running one);
  2. checks the image's **GitHub build provenance** for that digest (a Sigstore bundle from the
     GitHub attestations API): built by this repository's `exporter-image.yml` from the `vX.Y.Z`
     tag. The repository is the exporter's own setting, not something the list says, and the
     signing certificate must carry this repository's and its owner's **GitHub ids**, so a
     repository re-created or re-registered under the same name does not pass;
  3. pulls `ghcr.io/<owner>/<repo>@sha256:<digest>` and checks the pulled image is that digest;
  4. recreates the exporter container with it, keeping its volume, port, settings and compose
     labels;
  5. waits until the new exporter answers with the new version (and gets data from the station, if
     the old one did) and stays up for 20 s; otherwise it removes it and starts the old one again
     (**rollback**), within 4 minutes.
- **Automatic mode** (a switch on the status page, off by default): the updater installs `stable`
  releases by itself (never `beta`), checking 2 minutes after start and every 6 hours. A version
  that failed is not retried for a day.
- The installed version is remembered in the updater's own volume. A later `docker compose up`
  keeps the updated container; if something recreates the exporter from an older image, the
  updater puts the installed version back.
- The exporter restarts during an update: about a minute without samples (the queue on disk is
  kept).

### Why a separate container

Replacing a container needs the Docker socket, which is root on the host. The exporter (network,
your credentials, a web page) never gets it. The updater has it and is kept minimal:

- no published port: it answers only on the compose network, and only to the exporter container's
  address; its API is `GET /status`, `POST /update {version}`, `POST /auto {enabled}`;
- it starts only digests from a list signed with a trusted key, with matching build provenance;
  the exporter cannot name an image, and the list cannot name another registry or repository
  either: a list for another image is refused (by the exporter's update check too), so even a
  leaked signing key cannot point exporters at an image this repository did not build;
- it does not get `.env`: the release URL, channel, extra keys and the trusted image are read
  from the exporter container's settings (which the exporter process cannot change);
- read-only file system, no Linux capabilities, `no-new-privileges`;
- it contacts the release list URL, `api.github.com` (attestations) and the Sigstore TUF mirror
  (`tuf-repo-cdn.sigstore.dev`, the trust root; the copy shipped in the image is used when it is
  unreachable). The Docker daemon pulls from ghcr.io.

Settings (shell or a `.env` next to the compose file): `ECOFLOW_UPDATER=0` leaves the updater out
(the page then explains how to update by hand); `UPDATER_ATTESTATION=off` skips the provenance
check (forks without attestations, local registries); `DOCKER_SOCKET=/run/user/<uid>/docker.sock`
for rootless Docker or Podman.

The updater updates the exporter, not itself: it changes rarely, and `docker compose pull &&
docker compose up -d` refreshes it with the exporter.

### What a new install starts

`deploy/compose.yaml` and `deploy/docker-compose.yml` start the newest **stable** release, pinned
by digest (`ghcr.io/<owner>/<repo>:vX.Y.Z@sha256:<digest>`; while no release is stable yet, a
beta one). `release.yml` moves the pin when it makes a release stable, and `npm run packs --
release-check` (CI, and the dashboard's deploy) fails unless the pin is that release and it is
not revoked. The `:main` tag (every merge, before any beta period) is never the default; use it
only to try unreleased code: `ECOFLOW_EXPORTER_IMAGE=ghcr.io/<owner>/<repo>:main`.

A fork sets, in `.env` next to the compose file: `ECOFLOW_EXPORTER_IMAGE` (its release, by
digest) and `ECOFLOW_IMAGE_REPO=ghcr.io/<you>/<repo>` (or `EXPORTER_IMAGE_REPO`), the only image
its updater and update check accept; `EXPORTER_REPOSITORY_ID` and `EXPORTER_OWNER_ID` (numbers
from `gh api repos/<you>/<repo> --jq '.id, .owner.id'`) pin its repository like the project's.

The project's ids are compiled in (`DEFAULT_IMAGE_SOURCE` in `src/destinations.ts`). **Re-creating
the repository changes its id**: exporters then refuse its new releases until they run an image
with the new id (update by hand once: `ECOFLOW_EXPORTER_IMAGE=...@sha256:<digest>`, or set
`EXPORTER_REPOSITORY_ID`).

### By hand (no updater, `docker run`, a single binary)

```bash
make exporter-update                                   # the pinned stable release (in a clone)
# or pin the exact release from the banner (deploy/.env or the shell):
ECOFLOW_EXPORTER_IMAGE=ghcr.io/<owner>/<repo>@sha256:<digest> make exporter-update
```

A digest never changes, so a pinned exporter stays exactly as it is until you change the line.
With `docker run`, switch to `deploy/compose.yaml` once (README) to get the button. The single
executable is updated by installing the new file from the release ([NATIVE.md](NATIVE.md)).

## Releasing (maintainer)

Fully automatic: merging a pull request is the only step (`.github/workflows/release.yml`,
`exporter-image.yml`). The **PR title** says what the change is (`pr-title.yml` checks it; squash
merges make it the commit on `main`):

| Title | Release |
|---|---|
| `feat: …` / `feat(scope): …` | minor (0.4.2 → 0.5.0) |
| `fix: …`, `perf: …` | patch (0.4.2 → 0.4.3) |
| `feat!: …` (any type with `!`), or `BREAKING CHANGE:` in the PR body | major (minor while the version is 0.x) |
| `docs:`, `ci:`, `chore:`, `refactor:`, `test:`, `build:`, `revert:` | none |

After a merge that calls for a release, `release.yml`:

1. raises the version in `package.json` and the lockfile through the PR "chore(release): vX.Y.Z",
   which it merges itself (main takes changes only through pull requests);
2. creates the tag `vX.Y.Z` and its GitHub release (notes = titles of the PRs since the previous
   tag), then starts `exporter-image.yml` and `exporter-binaries.yml` on the tag. The image
   workflow checks the tag against `package.json`, builds amd64 + arm64 with **SLSA build
   provenance**, pushes `exporter:vX.Y.Z` (release tags are never cleaned up); the binaries are
   attested and attached to the release. (A tag created with `GITHUB_TOKEN` starts no workflows,
   so `release.yml` starts them with `workflow_dispatch` on the tag: the provenance names
   `exporter-image.yml` at `refs/tags/vX.Y.Z`, which the updater requires.)
3. The image run adds the `releases/releases.json` entry (digest, `"channel": "beta"`, notes from
   the PR titles without their type) through "chore(release-list): vX.Y.Z beta", merged the same
   way. The dashboard publishes the signed list after its submodule bump (its `bump-exporter.yml`:
   Run workflow, or once a day). It signs in a job of its own that installs nothing
   (`node src/packs/sign.ts`, [DECODER_PACKS.md](DECODER_PACKS.md)), so no dependency's code
   can reach the key.
4. **Beta period**: a daily run of `release.yml` makes the newest release `stable` once it has been
   beta for 7 days and is not revoked ("chore(release-list): vX.Y.Z stable"), and moves the
   compose files' pin to it. Only then do stable exporters (and auto mode) see it, and new
   installs start it. This is a test period for the project's own code on beta
   installs, not the npm quarantine: dependencies already pass their 7 days before they are
   installed (`min-release-age`), so a release never waits for them. Shorter by hand (a PR changing
   `"channel"`):
   - a **bug fix or small change** with no new dependencies: `stable` after 1–2 days on beta
     without problem reports;
   - a **hotfix for a broken `stable` release**: revoke the broken one and mark the fix `stable`
     at once (auto mode installs only `stable`, so otherwise auto-updating exporters stay on the
     revoked version until the fix gets there).

   Such a PR also moves the compose files' pin to the newest stable release (`npm run packs --
   release-check` names it).
5. Kill switch: `"revoked": true` on a bad release (a PR by hand; it also stops the automatic
   `stable`; if the compose files pin it, the same PR moves the pin to the previous good stable
   release, which `release-check` enforces). Exporters running it show a red banner and are never offered it (no button, no auto
   mode, and the updater refuses it); the button offers the newest non-revoked release instead. A
   bad **beta** never reached stable exporters: revoke it and ship the fix as a new beta with its
   own beta period.

The bot commits as `github-actions[bot]`. Its pull requests are merged with `GITHUB_TOKEN`, which
starts no workflows, so they never start a release again. Needs the repository setting "Allow GitHub
Actions to create and approve pull requests". **Run workflow** on `release` does the same by hand:
`auto` (the level of the commits since the previous tag) or a chosen level, e.g. to release changes
merged as `chore`. Release tags are protected by a ruleset (the dashboard's
`infra/exporter-repo.tf`): nobody may move or delete a `v*` tag. GitHub does not let a repository
ruleset reserve tag *creation* for GitHub Actions, so `exporter-image.yml` and
`exporter-binaries.yml` build a release only from a commit on `main` (which takes changes only
through pull requests): a tag pushed onto any other commit builds nothing and so never reaches the
release list. To redo a wrong tag, an admin lifts the ruleset there first and deletes the **tag**
too, not only the release: a release published again on an existing tag reuses it and builds
nothing.

`min_db_migration` is the newest migration the release needs on the server. Apply migrations
before marking a release stable.

## Checking an image by hand

```bash
docker buildx imagetools inspect ghcr.io/<owner>/<repo>@sha256:<digest> \
  --format '{{ json .Provenance }}'
```

The provenance names the repository, the commit and the workflow that built the image. Compare
the digest with the one in `releases.json` and in the release run's summary.

## Not done (yet)

- The updater does not update itself (see above). The desktop app will use the platform's own
  signed updater instead.
- Showing the update on the web dashboard as well (today: the status page and the logs).
