import 'dotenv/config';
import { loadConfig } from './config.js';
import { createDbClient } from './db/client.js';
import { Flusher } from './exporter/flusher.js';
import { Outbox } from './exporter/outbox.js';
import { SuspendDetector } from './exporter/suspend.js';
import { SupabaseSink } from './exporter/sink.js';
import { beginLogin, type PendingLogin } from './oauth/flow.js';
import { OAuthSession } from './oauth/session.js';
import { createHttpServer } from './server.js';
import { buildStatus } from './status.js';
import { pluginById, type AnyDevicePlugin } from './sources/index.js';
import { Stations } from './stations.js';
import { CredentialFile } from './secrets/credentials.js';
import { CredentialSetup } from './setup.js';
import type { KeyObject } from 'node:crypto';
import { PackUpdater } from './packs/updater.js';
import { publicKeys } from './packs/verify.js';
import { UpdateChecker } from './update/checker.js';
import { UpdaterClient } from './update/updater-client.js';
import { exporterVersion as readVersion, selfCheck } from './selfcheck.js';
import { DashboardCacheFile, resolveDestinations, type DestinationEnv } from './destinations.js';

// `--version` and `--self-check` (installers and CI check the single executable with these).
if (process.argv[2] === '--version' || process.argv[2] === '--self-check') process.exit(selfCheck(process.argv[2]));

const config = loadConfig();
const log = console;
/** The kind of device the setup page and .env credentials are for (SOURCE, src/sources/). */
const plugin: AnyDevicePlugin = pluginById(config.source)!;

/** Exit code that asks the supervisor (Docker, systemd, launchd, Task Scheduler) to start the exporter again. */
const RESTART_EXIT_CODE = 75;

// Where data, decoder packs and the login go (src/destinations.ts): the project's dashboard, or
// what .env says (development). The status page shows it, read-only.
const destinationEnv: DestinationEnv = {
  dashboardUrl: config.dashboardUrl,
  dashboardUrlFromEnv: config.dashboardUrlFromEnv,
  supabaseUrl: config.supabaseUrl,
  supabaseAnonKey: config.supabaseAnonKey,
  decoderIndexUrlFromEnv: config.decoderIndexUrl,
};
const dashboardCache = new DashboardCacheFile(config.dashboardCachePath);

async function main(): Promise<void> {

  const destinations = await resolveDestinations(destinationEnv, dashboardCache);
  config.supabaseUrl = destinations.supabaseUrl;
  config.supabaseAnonKey = destinations.supabaseAnonKey;
  config.decoderIndexUrl = destinations.decoderIndexUrl;
  log.info(`exporter: dashboard ${destinations.dashboardUrl}${destinations.supabaseUrl ? `, Supabase ${destinations.supabaseUrl}` : ''}`);
  if (destinations.error) {
    // First start without network (nothing cached yet): keep trying, and start over once the
    // dashboard answers, so the Supabase client is built with what it says.
    log.warn(`exporter: cannot read the dashboard's settings yet (${destinations.error}); rows are only queued locally until it answers`);
    setInterval(() => {
      void resolveDestinations(destinationEnv, dashboardCache).then((d) => {
        if (d.supabaseUrl) {
          log.info('exporter: the dashboard answered; restarting to use it');
          void shutdown('dashboard reachable', RESTART_EXIT_CODE);
        }
      });
    }, 60_000).unref();
  }

  // Writes go to Supabase as the user who approved this exporter (OAuth, `npm run login`).
  const session = config.supabaseUrl ? new OAuthSession(config.oauthTokenPath, config.supabaseUrl) : undefined;
  const db = session ? createDbClient(config, () => session.getAccessToken()) : undefined;

  const outbox = new Outbox(config.bufferPath);
  // Host sleep (laptop lid): gaps it causes are told apart from gaps while running.
  const suspends = new SuspendDetector();
  suspends.start();

  // Signed decoder packs (issue #43): data only, verified against the keys compiled in.
  let packKeys: KeyObject[] = [];
  try {
    packKeys = publicKeys(config.decoderPublicKeys);
  } catch (err) {
    log.warn(`packs: DECODER_PUBLIC_KEYS ignored: ${(err as Error).message}`);
  }

  const exporterVersion = readVersion();

  const packs = new PackUpdater({
    indexUrl: config.decoderIndexUrl,
    mode: config.decoderUpdates,
    cacheDir: config.decoderCacheDir,
    keys: packKeys,
    exporterVersion,
    log,
  });
  packs.loadCached();

  const fromEnv = plugin.fromEnv(process.env).map((c) => ({ plugin, credentials: plugin.credentials.parse(c) }));

  // The device side runs only once credentials are known: from .env at once, or from the setup
  // page (stored encrypted, opened after the Supabase login).
  const stations = new Stations({
    config,
    outbox,
    packs,
    suspends,
    db,
    signedIn: () => session?.state.state === 'ok',
    exporterVersion,
    log,
    onRejected: () => {
      // Credentials from .env cannot change while running: exit once no station is left to read.
      // From the setup page the user can fix them, so keep serving the page.
      if (fromEnv.length > 0 && stations.list().every((s) => s.error)) process.exit(1);
    },
  });

  // Daily, and soon after the first station is known (credentials from the setup page can take a
  // while; without this the first check would be skipped until the next day).
  function firstPackCheck(): void {
    if (stations.list().length === 0) {
      setTimeout(firstPackCheck, 30_000).unref();
      return;
    }
    void stations.checkPacks();
  }
  setTimeout(firstPackCheck, 30_000).unref();
  setInterval(() => void stations.checkPacks(), 24 * 3600_000).unref();

  // New exporter versions (issue #44): shown on the status page; installed by the separate
  // updater container (src/updater/) when the user presses the button, never by the exporter.
  const updates = new UpdateChecker({
    manifestUrl: config.exporterReleasesUrl,
    mode: config.exporterUpdates,
    channel: config.exporterChannel,
    keys: packKeys,
    image: config.exporterImage.image,
    currentVersion: exporterVersion,
    log,
  });
  setTimeout(() => void updates.check(), 60_000).unref();
  setInterval(() => void updates.check(), 24 * 3600_000).unref();
  const updater = config.updaterUrl ? new UpdaterClient({ url: config.updaterUrl }) : undefined;

  const flusher = db
    ? new Flusher(
        outbox,
        new SupabaseSink(db, (sn) => stations.descriptor(sn) ?? { vendor: plugin.vendor, model: 'unknown' }),
        log,
        { intervalMs: config.sampleIntervalS * 1000 },
      )
    : undefined;

  const setup = new CredentialSetup({
    file: new CredentialFile(config.credentialsPath),
    db,
    session,
    fromEnv,
    plugin,
    pluginById,
    start: (id, d) => stations.start(id, d),
    stop: (id) => stations.stop(id),
    log,
  });

  const sampler = setInterval(() => stations.sample(new Date()), config.sampleIntervalS * 1000);

  /** Unhealthy when nothing came from any station for 10 minutes. */
  const STALE_MS = 10 * 60_000;
  const startedAt = new Date();
  const station = (id: string | undefined) => {
    const s = stations.get(id);
    if (!s) throw new Error(id === undefined ? 'no station yet' : 'this station is not read any more: reload the page');
    return s;
  };
  const queue = () => flusher?.status ?? { pending: outbox.size };

  // Exporter login from the status page: the browser comes back to <UI_URL>/callback.
  const LOGIN_TTL_MS = 15 * 60_000;
  let pending: { login: PendingLogin; expires: number } | undefined;
  const supabaseUrl = config.supabaseUrl;

  const server = createHttpServer({
    allowedHosts: config.uiAllowedHosts,
    peerCheck: config.uiPeerCheck,
    health: () => {
      const list = stations.list();
      const fresh = (at: Date | undefined) => at !== undefined && Date.now() - at.getTime() < STALE_MS;
      return {
        ok: list.some((s) => fresh(s.source.adapter.lastMessageAt)),
        // the updater checks that a new exporter came up with the version it installed
        version: exporterVersion,
        dbConfigured: db !== undefined,
        auth: session?.state,
        setup: setup.status().state,
        stations: list.map(({ source, exporter }) => ({
          connected: source.isConnected,
          lastMessageAt: source.adapter.lastMessageAt?.toISOString(),
          lastSampleAt: exporter.lastSample?.toISOString(),
          gridPresent: source.adapter.gridPresent,
          openOutageSince: exporter.outages.current?.startedAt,
        })),
        queue: queue(),
      };
    },
    ui: {
      status: async () =>
        buildStatus({
          stations: stations.list(),
          setup: setup.status(),
          decoders: packs.status(),
          destinations: {
            dashboardUrl: destinations.dashboardUrl,
            dashboardSource: destinations.dashboardSource,
            supabaseUrl: destinations.supabaseUrl ?? null,
            supabaseSource: destinations.supabaseSource ?? null,
            decoderIndexUrl: destinations.decoderIndexUrl,
            releasesUrl: config.exporterReleasesUrl,
            error: destinations.error ?? null,
          },
          updates: { ...updates.status(), updater: updater ? await updater.status() : { available: false } },
          queue,
          session,
          dbConfigured: db !== undefined,
          sampleIntervalS: config.sampleIntervalS,
          startedAt,
          canLogin: supabaseUrl !== undefined && session !== undefined,
          loginPending: pending !== undefined && pending.expires > Date.now(),
        }),
      ...(supabaseUrl && session
        ? {
            startLogin: async () => {
              const login = await beginLogin({
                supabaseUrl,
                tokenPath: config.oauthTokenPath,
                clientName: config.oauthClientName,
                redirectUri: `${config.uiUrl}/callback`,
              });
              if (login.registered) log.info(`login: registered exporter "${config.oauthClientName}"`);
              pending = { login, expires: Date.now() + LOGIN_TTL_MS };
              return { url: login.url };
            },
            finishLogin: async (callbackUrl: string) => {
              if (!pending || pending.expires < Date.now()) throw new Error('No login in progress (or it expired): start it again');
              await pending.login.finishFromUrl(callbackUrl);
              pending = undefined;
              session.reload();
              stations.invalidateOutages();
              log.info('login: new token saved, writing to Supabase again');
              // Check the new token now, so the page shows the result without waiting for the next flush.
              await session.getAccessToken().catch(() => undefined);
              void flusher?.flush().catch(() => undefined);
              // Stored credentials can be opened now (the key comes with the login).
              void setup.unlock();
            },
          }
        : {}),
      ...(updater
        ? {
            update: {
              request: (version: string) => updater.request(version),
              setAuto: (enabled: boolean) => updater.setAuto(enabled),
            },
          }
        : {}),
      reconnect: (id) => station(id).source.reconnect('reconnect requested from the status page'),
      saveCredentials: (body) => setup.save(body),
      removeStation: (id) => setup.remove(id),
      forgetCredentials: () => setup.forget(),
      discovery: {
        status: async (id) => stations.get(id)?.discovery.status() ?? { available: false, reason: 'no device connected' },
        act: (id, action, body) => station(id).discovery.act(action, body),
      },
    },
  });
  server.listen(config.port, config.listenHost, () => log.info(`exporter: status page ${config.uiUrl}/ (health: /healthz)`));

  flusher?.start();
  if (fromEnv.length > 0) {
    void setup.startFromEnv();
  } else {
    // Stored credentials: log in to Supabase, fetch the key, decrypt, connect. Retried while
    // locked (no login yet, network down), so a restart after a power cut recovers by itself.
    void setup.unlock();
    setInterval(() => void setup.unlock(), 60_000).unref();
    if (setup.status().state === 'needs-setup') log.info(`exporter: no device credentials yet; set them up on ${config.uiUrl}/`);
  }

  cleanup = async () => {
    clearInterval(sampler);
    await stations.stopAll();
    await flusher?.stop();
    outbox.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
}

let stopping = false;
/** Set by main(): stops the device side and the queue cleanly. */
let cleanup: (() => Promise<void>) | undefined;
async function shutdown(signal: string, exitCode = 0): Promise<void> {
  if (stopping) return;
  stopping = true;
  log.info(`${signal}: shutting down`);
  setTimeout(() => process.exit(exitCode || 1), 10_000).unref();
  await cleanup?.();
  process.exit(exitCode);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));

main().catch((err: unknown) => {
  log.error(`exporter: ${(err as Error).message}`);
  process.exit(1);
});
