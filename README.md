# Energy Monitor Hub: exporter

**English** · [Українська](README.uk.md)

A small local program that reads telemetry from an **EcoFlow** power station (Delta 3 Max Plus today) through EcoFlow's private MQTT API, the one the mobile app uses, decodes the protobuf messages (cell voltages, grid voltage and frequency, temperatures, SOH, balancing, power outages) and writes them to **your own Supabase project**, where a dashboard reads them.

This repository is public so you can check what runs on your machine: the exporter is the only part that ever sees your EcoFlow password. The dashboard (web app, database schema, hosting) lives in a separate repository; the two meet only through the [database contract](docs/DB_CONTRACT.md).

## Where your credentials go

Read the code paths yourself; these are the only places your secrets travel:

| Secret | Where it is used | Where it is stored |
|---|---|---|
| EcoFlow e-mail and password | sent only to EcoFlow's own login API (`ECOFLOW_API_HOST`, default `api.ecoflow.com`) to get MQTT credentials: `src/auth/` | `.env` (if you put them there) or `/data/credentials.json`, encrypted with AES-256-GCM: `src/secrets/` |
| Key for `credentials.json` | random 256-bit key, kept in your Supabase project per exporter (`exporter_key`), handed out only to this exporter's token, deleted when you revoke it | never on the volume |
| Station serial number | MQTT topics at EcoFlow, `devices.sn` in your Supabase | `.env` or `credentials.json` |
| Dashboard login | OAuth 2.1 + PKCE against your Supabase Auth; the exporter never sees your dashboard password | `/data/oauth.json` (`0600`) |

Nothing is sent to the authors of this project. The exporter talks to exactly three kinds of hosts: EcoFlow (login API and MQTT broker), the Supabase project of your dashboard, and the dashboard site itself for its `exporter.json` (which Supabase project and public anon key to use), signed decoder packs and the release list (plain GET requests with no identifiers). Out of the box the dashboard is the project's hosted one (`https://energy-monitor-hub.web.app`, `src/destinations.ts`); the status page's **Where data goes** card shows every address in use (read-only). Model census and sample uploads (below) are off until you consent on the status page, and go to your own Supabase.

## Verify what you run

- The image and binaries are built by GitHub Actions in this repository ([exporter-image.yml](.github/workflows/exporter-image.yml), [exporter-binaries.yml](.github/workflows/exporter-binaries.yml)) with a signed **build provenance attestation** that ties each image digest and binary to the commit and workflow that built it:
  ```bash
  gh attestation verify oci://ghcr.io/<owner>/<repo>@sha256:<digest> --repo <owner>/<repo>
  gh attestation verify ecoflow-exporter-linux-x64 --repo <owner>/<repo>
  ```
- Or build it yourself from this source: `docker compose -f deploy/docker-compose.yml up -d --build`, or `npm ci && npm run build && npm start`.
- Every dependency is pinned to an exact version and checked against a 7-day quarantine (below).

## Recording fixtures

The script signs in to EcoFlow like the mobile app, connects to MQTT and saves every message as is. Run it locally (plain Node 22, or a devcontainer): a cloud CI or sandbox usually can't reach the broker.

```bash
cp .env.example .env              # ECOFLOW_USERNAME, ECOFLOW_PASSWORD, DEVICE_SN
npm ci
make record                       # records until you press Ctrl+C
make record ARGS="--minutes 20"   # or stops by itself
```

- Files land in `test/fixtures/<start time>/`: `00001-<time>-<cmdFunc>-<cmdId>.bin` and `index.json` (topic, type, cmdFunc/cmdId of every header, sizes).
- The SN, userId and battery module serials are replaced with `XXXX…` / `0000…` of the same length, both in the files and in `index.json`. Check before committing anyway: `grep -rl "<your SN>" test/fixtures` must find nothing.
- At the start and then every 5 minutes the script asks the device for all values (as the app and ioBroker do). Turn it off with `--no-quotas`, change the period with `--quota-every 120` (seconds).
- If login fails on `api.ecoflow.com`, try `ECOFLOW_API_HOST=api-e.ecoflow.com` in `.env`.
- What to record: 10–15 minutes of normal operation, charging from the grid, discharging and, most valuable of all, the grid going down and coming back.
- Connection drops: mqtt.js reconnects every 5 s; if the broker rejects the credentials, the script signs in again with a growing pause (up to 5 min). Messages during an outage are not recorded.

## Without Docker

You need npm ≥ 11.10 (Node 22 ships npm 10, which ignores the quarantine): `npm install -g npm@12.2.3`.

```bash
npm ci
npm run dev        # tsx watch src/index.ts
npm test
npm run build && npm start
```

## Running the exporter in production

### Connecting a new exporter (no clone, no build)

The dashboard's **Exporters** page (`/exporters`) has the steps with this instance's values filled in, so a new user only copies and pastes. Without the dashboard, the same by hand:

1. In an empty folder, put [`deploy/compose.yaml`](deploy/compose.yaml) and start the prebuilt image (amd64 and arm64). Nothing to configure: it connects to the project's dashboard.

   ```bash
   curl -fsSLO https://raw.githubusercontent.com/<owner>/<repo>/main/deploy/compose.yaml
   docker compose up -d
   ```

   This starts the exporter and its updater, so new versions install from the status page with one click ([docs/UPDATES.md](docs/UPDATES.md)). Plain `docker run` works too, without the button:

   ```bash
   docker run -d --name ecoflow-exporter --restart unless-stopped \
     -p 127.0.0.1:9101:9101 -v ecoflow-exporter:/data \
     ghcr.io/<owner>/<repo>:vX.Y.Z@sha256:<digest>
   ```

   (the newest stable release, as `deploy/compose.yaml` pins it)

   Without Docker, install the single-file binary from the GitHub release instead ([docs/NATIVE.md](docs/NATIVE.md)).
2. Open the status page **http://127.0.0.1:9101/** on that machine, press **Log in**, sign in to the dashboard and approve the request.
3. On the same page, fill in the **Accounts and stations** card (EcoFlow app e-mail and password, station serial number). Data starts flowing.

Everything the exporter keeps lives in the one `/data` volume: the write queue, the login token, the encrypted EcoFlow credentials (the key stays in Supabase), the dashboard's last `exporter.json` and cached decoder packs.

**Other destinations (development):** the exporter reads `<dashboard>/exporter.json` (published by the dashboard's build) for its Supabase project and anon key, and takes decoder packs and the release list from the same site. `.env` can point it elsewhere: `DASHBOARD_URL=<site>` moves all of them, and `SUPABASE_URL` + `SUPABASE_ANON_KEY`, `DECODER_INDEX_URL` and `EXPORTER_RELEASES_URL` override each one on its own (a local Supabase, for example). The status page shows these addresses but cannot change them. Moving to another Supabase project means logging in again and entering the EcoFlow account again (the old login and the key of the stored credentials belong to the old project). To update: press **Update to vX.Y.Z** on the status page when it offers one (with `docker run`: `docker pull` the image, `docker rm -f ecoflow-exporter`, and run it again; or switch to the compose file, which keeps the same data volume). If the ghcr package is private, `docker login ghcr.io` first (see "Exporter image in ghcr.io").

### With docker compose (from a clone)

```bash
make exporter-update     # pulls the prebuilt image from ghcr.io (amd64 or arm64) and starts it
# the same without make:
docker compose -f deploy/docker-compose.yml pull
docker compose -f deploy/docker-compose.yml up -d
```

This starts the newest stable release (pinned by digest) and the updater: the status page installs later releases with one click. To try unreleased code: `ECOFLOW_EXPORTER_IMAGE=ghcr.io/<owner>/<repo>:main make exporter-update`. A fork sets `ECOFLOW_EXPORTER_IMAGE` to its own release and `ECOFLOW_IMAGE_REPO=ghcr.io/<you>/<repo>` in `.env` (the only image its updater accepts, [docs/UPDATES.md](docs/UPDATES.md#what-a-new-install-starts)). To build the image locally from the current code: `ECOFLOW_EXPORTER_IMAGE=ecoflow-exporter:local docker compose -f deploy/docker-compose.yml up -d --build`.

No `.env` is needed; for other destinations while developing, see above. The exporter never needs the `service_role` key.

### Exporter login

The exporter writes to Supabase on behalf of the user who approved it (Supabase's OAuth 2.1 server, PKCE), and RLS lets it write only that user's devices. Once, on the machine that runs the exporter:

```bash
docker compose -f deploy/docker-compose.yml run --rm --service-ports login
# dev stack (from source):
docker compose -f deploy/docker-compose.yml -f deploy/docker-compose.dev.yml run --rm --service-ports login
# without Docker: npm run login
```

1. The exporter registers itself as a separate OAuth client (named after `OAUTH_CLIENT_NAME`, for example "Home server") and prints a link.
2. Open it, sign in to the dashboard and approve the request on the `/oauth/consent` page.
3. The browser comes back to `http://127.0.0.1:9102/callback` and the login finishes by itself. If the exporter runs on another machine and that page didn't open, copy its address from the address bar and paste it into the exporter's terminal.

The tokens are stored in `/data/oauth.json` (the same volume as the buffer; the file is secret, `0600`). A running exporter picks up a new login by itself, no restart needed. The access token lives for an hour and the exporter refreshes it. The list of connected exporters and a "Revoke" button are on the dashboard's "Exporters" page (`/exporters`). After a revoke the exporter can't refresh its token (within an hour at most), rows wait in the buffer, and `/healthz` shows `auth.state = revoked`: log in again.

A device appears in `devices` on its first write (RPC `ensure_device`, up to 10 devices per user). A device written earlier by an old `service_role` exporter goes to whoever's exporter first sends the same serial number (or straight to the project's only user, if there is just one).

### Setting up the EcoFlow account

Instead of putting `ECOFLOW_USERNAME`, `ECOFLOW_PASSWORD` and `DEVICE_SN` in `.env`, you can enter them on the status page (below). Leave them out of `.env`, start the exporter, open **http://127.0.0.1:9101/**:

1. **Log in** (the Supabase login above). The form needs it: the encryption key is kept with this exporter's login.
2. Fill in the **Accounts and stations** card: the app account's e-mail and password, the station's serial number, the server (EU accounts can pick `api-e`). "Check and save" signs in to EcoFlow first and stores nothing if that fails.
3. The exporter connects to the station right away. After a restart it logs in to Supabase, fetches the key, decrypts the file and connects, with nothing to type.
4. More stations: **Add station** in the account's block takes the serial number only; **Add another account** takes a station of another EcoFlow account. **Remove** stops reading one station, what it has written stays.

How it is protected:

- The credentials are encrypted with AES-256-GCM in `/data/credentials.json` (`CREDENTIALS_PATH`, `0600`). The random 256-bit key is **not** on the volume: Supabase keeps it, one per exporter (`public.exporter_keys`), and hands it out only to a token issued to that exporter (`client_id` claim), never to the web app's session. The server never sees the password.
- **Revoking the exporter** on the dashboard's Exporters page deletes its key, so any copy of the volume or a backup becomes useless. "Forget credentials" on the status page deletes the file and the key.
- The setup form answers only through a loopback host name (`127.0.0.1` / `localhost`) and, natively, only to connections from this computer, even when `UI_ALLOWED_HOSTS` and `LISTEN_HOST` open the page to your LAN.
- Honest limits: while the exporter is **not** revoked, whoever copies the whole volume also has `oauth.json` and can fetch the key (refresh token rotation will then log your exporter out, which is your signal to revoke it). Malware running on the same machine can read the process memory. A restart needs internet to fetch the key; EcoFlow's MQTT is a cloud service, so without internet there is no data anyway.
- Logging in again from another port registers a new exporter with a new key: enter the credentials again then.

To read several stations of one account from `.env`, list them: `DEVICE_SN=<sn1>,<sn2>`. Stations of different accounts need the status page.

Credentials in `.env` still work and win over the page (it then shows them as "From .env" and cannot change them).

### Exporter status page

The exporter serves a simple status page itself: **http://127.0.0.1:9101/** (the same port as `/healthz`; in Docker it is published on `127.0.0.1` only). It shows:

- the accounts and their stations, each account's connection and a "Reconnect" button (shared by its stations);
- with several stations, a card for each one (state, charge, input/output, grid); the one you press is shown in detail below: connection, last message and sample, grid, values, outages, "Help support your model";
- the Supabase login state (`ok` / not done / revoked / error) and a "Log in" button: the same OAuth authorization as `login` above, without a terminal. The browser comes back to `http://127.0.0.1:9101/callback`; if it didn't (the page is open from another machine), paste the address it stopped at into the field on the page;
- the write queue (how many rows are waiting, the last error), the version and updates;
- the latest values (charge, input/output, AC, packs and cells) and a few recent outages from Supabase.

The page is plain HTML + JS in `src/ui/` (no build, no dependencies), with data from `GET /api/status`. Its colors, type and spacing come from the shared design tokens (`src/ui/tokens.css`, [docs/DESIGN.md](docs/DESIGN.md)). The UI is in English; the "UK" button switches it to Ukrainian. Logging in from the page registers a separate OAuth client (a different redirect address than `login` on `:9102`), so the dashboard's "Exporters" page may show one more row; you can revoke the old one.

The page only answers on `localhost` / IP addresses (DNS rebinding protection); add any other host name to `UI_ALLOWED_HOSTS`. If the port is published somewhere other than `127.0.0.1:9101`, set `UI_URL`. Natively the exporter listens on `127.0.0.1` only; `LISTEN_HOST=0.0.0.0` opens the page to your LAN (the Docker image already listens on `0.0.0.0` inside the container, and compose publishes the port on `127.0.0.1`).

A local domain for the container works the same way, e.g. OrbStack's `https://exporter.ecoflow.orb.local` (`<service>.<compose project>.orb.local`): `UI_ALLOWED_HOSTS=exporter.ecoflow.orb.local`, then recreate the container (`docker compose up -d`; a restart does not pick up `.env` changes). Through such a name the page shows the status and can start "Log in"; the credentials form, sharing a sample and updates still answer only on `127.0.0.1`. Keep `UI_URL` on `127.0.0.1`: the dashboard's consent page sends the login back only to a loopback address (a phishing guard), so after the consent the browser lands on `127.0.0.1`.

### Helping support a new model

If the exporter does not understand your station well (the status page shows the share of messages it decodes), the card **"Help support your model"** on the status page lets you share, each with its own consent shown right there:

- a **model census**: vendor, the first 4 characters of the serial number (the model family), firmware and the list of message types with counts. No values, no full serial;
- a **sample**: a recording of 5 to 15 minutes of the station's messages. Serial numbers, the account id and the e-mail are masked before anything leaves the computer, also inside XOR-ed payloads, and serial-like strings are masked too; if any identifier is still found, the sample is blocked. You see a summary (messages, size, how many identifiers were masked) and nothing is sent until you press **Send**.

The server decides whether it needs the sample (models already supported, or with 3 samples, are turned away; 1 upload an hour, 10 MB). You can download, delete and withdraw everything on the dashboard's **My data** page. These buttons only work from the computer the exporter runs on (`127.0.0.1`).

### What the exporter does

- Keeps the MQTT connection, decodes the messages (`src/decode/`, see [docs/DECODER.md](docs/DECODER.md)) and every `SAMPLE_INTERVAL_S` (10 s) writes a row to `telemetry_raw` and one row per pack to `pack_raw`. If nothing came from the station for more than 3 min, no rows are written (so stale data isn't drawn).
- **Local buffer**: everything goes to an SQLite file first (`BUFFER_PATH`, in Docker the `buffer` volume → `/data`) and is deleted from there only after Supabase confirms it. Without internet, rows wait and arrive later (all writes are idempotent). The limit is 500,000 rows; beyond that the oldest samples are dropped (outages never are).
- **Outages** (`outages`): from the station's grid flag. A row is inserted when the grid goes down and closed when it comes back, with SoC and the energy delivered in Wh. If the internet went down together with the power and MQTT was silent, start = the last moment the grid was still seen, end = the first moment it is seen again. An open outage survives a restart.
- **Blind stretches** (`exporter_gaps`): when nothing came from the station for over 2 minutes, the stretch is recorded with its cause: `sleep` (the host was suspended, e.g. a laptop lid; the process notices its clock jumping ahead), `stopped` (the exporter was not running) or `offline` (it ran but got nothing; a real outage usually takes the internet with it). An outage whose start or end fell into such a stretch is stored as a window (`start_latest_at`, `end_earliest_at`), shown with "≈". If the grid was there before and after a stretch but the battery dropped by more than standby drain (3 points + 0.3 per hour), an outage nobody saw is recorded as `inferred`, spanning the stretch.
- **Several stations**: one exporter reads several stations, of one or several EcoFlow accounts. Each has its own decoder, outages and rows, so one that is offline, or an account with a wrong password, does not stop the others. A dashboard user can have up to 10 stations.
- **Easy on the EcoFlow account**: the exporter must look no busier than the app. It keeps one login and one MQTT connection per account, whatever the number of stations, with an MQTT client id that stays the same between logins and restarts (community projects report a limit of about 10 different ids a day). Logins of several accounts are at least 5 s apart, full-snapshot requests to the stations of an account 2 s. A rejected password is not tried again by itself.
- **Watchdog**: if the connection is "alive" but no messages arrive for `MQTT_SILENCE_TIMEOUT_S` (180 s), the exporter connects again; while the silence goes on (a station switched off), it signs in with fresh credentials after 6, 12, 24 minutes and so on, at most once an hour.
- `/healthz` (for the container health check) shows, per station, the MQTT state, the last message, the grid and an open outage, and the queue; it answers 503 if nothing came from any station for 10 minutes.
- **Decoder packs**: new models and decoder fixes as signed data, never code, fetched from the dashboard's hosting (`<dashboard>/decoders/index.json`, or `DECODER_INDEX_URL`). See [docs/DECODER_PACKS.md](docs/DECODER_PACKS.md).
- **Updates**: the status page shows when a newer exporter is out (signed release list, image pinned by digest) and installs it with one click through a separate updater container, which checks the build provenance and rolls back if the new version does not start; the exporter never gets the Docker socket. See [docs/UPDATES.md](docs/UPDATES.md).
- **Without Docker**: one executable per OS (Linux, macOS, Windows) with a service installer. See [docs/NATIVE.md](docs/NATIVE.md).

## Exporter image in ghcr.io

GitHub Actions (`.github/workflows/exporter-image.yml`) builds the exporter image for `linux/amd64` and `linux/arm64` (Apple Silicon Macs) on every push to `main` that touches `src/`, `package*.json`, `Dockerfile`, …, and pushes it to the GitHub Container Registry of the repository it runs in: `ghcr.io/<owner>/<repo>`, `<owner>/<repo>` being this repository or your fork. Every pushed digest gets a build provenance attestation (see [Verify what you run](#verify-what-you-run)).

- `deploy/compose.yaml` and `deploy/docker-compose.yml` start this repository's newest stable release, pinned by digest; `ECOFLOW_EXPORTER_IMAGE` (in the shell or `.env`) starts another image ([docs/UPDATES.md](docs/UPDATES.md#what-a-new-install-starts)).
- Tags: `:vX.Y.Z` for releases (kept), `:main` (latest `main`, for trying unreleased code) and `:sha-<commit>`. At most 3 versions are kept (`:main` and the 2 before it); older ones are deleted after every push. Each build's size is shown in the run summary (≈ 67 MB per architecture).
- A PR only builds both architectures (as a check) and pushes nothing.
- Layer cache: GitHub Actions cache (`type=gha`), not counted as ghcr storage.
- Installs use a release by digest, never `:main`: a digest cannot change, and releases go through the beta period first. Everything inside the image (base image, npm) is pinned exactly too.
- New ghcr packages are private by default. To let anyone pull it without logging in, make the package public (package page → Package settings → Change visibility). Otherwise, log in on the machine that runs the exporter with your own account: `docker login ghcr.io -u <your-github-username>`, password a [classic token](https://github.com/settings/tokens/new?scopes=read:packages&description=ghcr%20pull) with only `read:packages` (ghcr doesn't accept fine-grained tokens).

## Development

```bash
cp .env.example .env     # local Supabase (SUPABASE_URL, SUPABASE_ANON_KEY); EcoFlow account optional
npm ci
make test                # vitest
make typecheck
make dev                 # docker compose watch: src/ synced, tsx watch restarts; status page http://127.0.0.1:9101
```

`make` lists every command. Decoding work happens on recorded fixtures (below), so tests need no station and no network. Database changes: [docs/DB_CONTRACT.md](docs/DB_CONTRACT.md).

## Dependencies: exact versions and a 7-day quarantine

Everything that gets installed has an exact version; there is no `latest` or `^`/`~` anywhere. New versions are taken only 7 days after they are published: broken releases (supply-chain attacks) are usually found and pulled sooner.

- **npm** (`.npmrc`): `save-exact=true`, `min-release-age=7` (npm ≥ 11.10 doesn't see versions younger than 7 days, transitive dependencies included), `engine-strict=true` (npm 10 simply refuses to install), `strict-allow-scripts=true` (dependency install scripts run only if allowed in `allowScripts` in `package.json`). Install only with `npm ci`; a new dependency: `npm install <pkg>@<version>`.
- **Check**: `make deps-check` (`scripts/check-deps.mjs`) fails if there is a range anywhere, a lockfile is out of sync with `package.json`, or any package in a lockfile is younger than 7 days. CI does the same (`.github/workflows/ci.yml`).
- **Docker**: base images with an exact tag and an `@sha256` digest; npm inside images is pinned.
- **Updates** are manual, from time to time: `make deps-outdated` shows new versions of npm dependencies and of pinned npm CLIs (`# npm-pin:` comment) that are already past the 7-day quarantine. Images (tag + digest) and GitHub Actions (commit SHA) are updated by hand, also only to versions older than 7 days.
- A new dependency with an install script (`npm install` mentions `install-scripts`): review what it does, then `npm install-scripts approve <pkg>`.

## Layout

```
src/            index.ts (start), server.ts + status.ts + ui/ (status page, /healthz), decode/ (protobuf → state), model/ (common model), exporter/ (samples, outages, buffer, writes), mqtt/, auth/ (EcoFlow login), oauth/ (Supabase login), secrets/, sources/ (device plugins, docs/DEVICE_PLUGINS.md), packs/ (signed decoder packs), update/ (release check), updater/ (the updater container), discovery/ (census, samples), proto/, db/
decoders/       decoder packs (data, signed and published by the dashboard's deploy)
releases/       releases.json: the release list the status page checks (signed the same way)
test/           vitest, fixtures/ (recorded MQTT, serials masked)
deploy/         docker-compose.yml (prod), docker-compose.dev.yml (watch)
packaging/      service installers for the single-file binaries
docs/           DB_CONTRACT.md, DEVICE_PLUGINS.md, DECODER.md, DECODER_PACKS.md, DATA_CATALOG.md, UPDATES.md, NATIVE.md, DESIGN.md; uk/ — Ukrainian
.github/        CI, image (ghcr.io) and binaries, with build provenance
scripts/        build-sea.mjs (binaries), check-deps.mjs (exact versions + quarantine)
```

## Translations

English is the primary language of the docs. Ukrainian translations live next to them: [README.uk.md](README.uk.md), [docs/uk/](docs/uk/). When the English text changes, update the translation in the same PR (or note in it that the translation lags).
