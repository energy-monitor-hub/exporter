import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z, ZodError } from 'zod';
import type { Logger } from './mqtt/client.js';
import type { OAuthSession } from './oauth/session.js';
import type { CredentialFile } from './secrets/credentials.js';
import { fetchExporterKey, forgetExporterKey } from './secrets/keys.js';
import type { AnyDevicePlugin, DeviceCredentials, FormField, Texts } from './sources/index.js';
import { maskSn } from './status.js';

/**
 * Where the device credentials come from, as the status page shows it:
 * - `env`: the plugin's variables in .env, e.g. ECOFLOW_USERNAME (the setup page is read-only);
 * - `needs-setup`: nothing stored yet, the page asks for them;
 * - `locked`: stored encrypted, waiting for the exporter login to fetch the key;
 * - `ready`: decrypted (in memory only) and handed to the device source;
 * - `error`: stored, but they cannot be opened (another exporter login, key deleted).
 */
export type SetupState = 'env' | 'needs-setup' | 'locked' | 'ready' | 'error';

export interface SetupStatus {
  state: SetupState;
  /** Set for `locked` / `error`. */
  reason?: string;
  /** Stations by account, once the credentials are open. */
  accounts: SetupAccount[];
  /** The setup form may be used (loopback host, Supabase configured, logged in). */
  canEdit: boolean;
  /** The form the page builds, from the device plugin (src/sources/). */
  form: SetupForm;
}

/** Ids are random and last until the exporter restarts. */
export interface SetupAccount {
  id: string;
  brand: string;
  /** Masked, e.g. `m…@example.org`. */
  label: string;
  stations: { id: string; sn: string }[];
}

export interface SetupForm {
  device: string;
  title: Texts;
  hint: Texts;
  privacy: Texts;
  fields: FormField[];
  envVars: string[];
}

/** One station: its credentials and the plugin that reads it. */
export interface DeviceSetup {
  plugin: AnyDevicePlugin;
  credentials: DeviceCredentials;
}

interface Entry {
  id: string;
  setup: DeviceSetup;
}

export interface SetupDeps {
  file: CredentialFile;
  db: SupabaseClient | undefined;
  session: OAuthSession | undefined;
  /** Stations from .env: they win, the page cannot change them. */
  fromEnv: readonly DeviceSetup[];
  /** Plugin the setup form is for (SOURCE). */
  plugin: AnyDevicePlugin;
  /** Finds the plugin a stored file names. */
  pluginById: (id: string) => AnyDevicePlugin | undefined;
  /** Start (or restart) a station with these credentials. */
  start: (id: string, d: DeviceSetup) => Promise<void>;
  /** Stop a station (removed, or credentials forgotten). */
  stop: (id: string) => Promise<void>;
  log: Logger;
  fetchKey?: (db: SupabaseClient) => Promise<Buffer>;
  forgetKey?: (db: SupabaseClient) => Promise<void>;
}

/** First Zod issue as one readable line. */
function describe(err: unknown): string {
  if (err instanceof ZodError) {
    const i = err.issues[0];
    return i ? `${i.path.join('.') || 'input'}: ${i.message}` : 'invalid input';
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Credentials from the setup page: verify with the device plugin, encrypt with this exporter's
 * server-held key, store on the data volume, start the stations. On restart: log in to
 * Supabase first, fetch the key, decrypt, then connect.
 */
export class CredentialSetup {
  private current: Pick<SetupStatus, 'state' | 'reason'>;
  private entries: Entry[] = [];
  private readonly accountIds = new Map<string, string>();
  private unlocking: Promise<void> | undefined;
  /** Changes run one after another: each rewrites the whole file. */
  private changes: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: SetupDeps) {
    if (d.fromEnv.length > 0) {
      this.current = { state: 'env' };
      this.entries = d.fromEnv.map((setup) => ({ id: randomUUID(), setup }));
    } else if (d.file.exists()) this.current = { state: 'locked', reason: 'waiting for the exporter login' };
    else this.current = { state: 'needs-setup' };
  }

  status(): SetupStatus {
    const canEdit = this.current.state !== 'env' && this.d.db !== undefined && this.d.session?.state.state === 'ok';
    const p = this.d.plugin;
    const form: SetupForm = { device: p.id, ...p.setup };
    return { ...this.current, accounts: this.accounts(), canEdit, form };
  }

  /** Starts the stations .env names. */
  async startFromEnv(): Promise<void> {
    if (this.current.state === 'env') await this.startAll(this.entries);
  }

  /**
   * Opens stored credentials and starts the stations. Safe to call often (start, after a login,
   * on a timer while locked): it does nothing unless the state is `locked` or `error`.
   */
  unlock(): Promise<void> {
    if (this.current.state !== 'locked' && this.current.state !== 'error') return Promise.resolve();
    this.unlocking ??= this.doUnlock().finally(() => (this.unlocking = undefined));
    return this.unlocking;
  }

  private async doUnlock(): Promise<void> {
    const { db, session, file } = this.d;
    if (!file.exists()) {
      this.current = { state: 'needs-setup' };
      return;
    }
    if (!db || !session) {
      this.current = { state: 'error', reason: 'the dashboard has not answered yet: stored credentials cannot be opened' };
      return;
    }
    const clientId = session.state.clientId;
    if (session.state.state !== 'ok' || !clientId) {
      // getAccessToken() refreshes the token and fills in the client id
      await session.getAccessToken().catch(() => undefined);
    }
    const auth = session.state;
    if (auth.state !== 'ok' || !auth.clientId) {
      this.current = { state: 'locked', reason: 'waiting for the exporter login' };
      return;
    }
    let entries: Entry[];
    try {
      const key = await (this.d.fetchKey ?? fetchExporterKey)(db);
      entries = file.read(key, auth.clientId).map((stored) => {
        const plugin = this.d.pluginById(stored.device);
        if (!plugin) throw new Error(`stored for an unknown kind of device (${stored.device}): update the exporter, or forget them`);
        return { id: randomUUID(), setup: { plugin, credentials: plugin.credentials.parse(stored.credentials) } };
      });
    } catch (err) {
      this.current = { state: 'error', reason: describe(err) };
      this.d.log.warn(`setup: stored credentials cannot be opened: ${describe(err)}`);
      return;
    }
    // "Forget" was pressed while the key was on its way.
    if (!file.exists()) return;
    this.entries = entries;
    this.current = { state: 'ready' };
    this.d.log.info('setup: credentials decrypted, connecting to the device');
    await this.startAll(entries);
  }

  /**
   * From the setup form: validate, check with the device's cloud or the device, encrypt, store,
   * connect. With `account` (an id from the status) the account's own fields may be left out:
   * a serial number alone adds a station to it, a password alone replaces its password.
   */
  save(input: unknown): Promise<void> {
    return this.change(() => this.doSave(input));
  }

  private async doSave(input: unknown): Promise<void> {
    const { clientId, db } = this.editable();
    if (this.current.state === 'locked' || this.current.state === 'error') {
      throw new Error('the stored credentials are not open yet: wait for that, or forget them first');
    }
    const { account, ...typed } = z.record(z.string(), z.unknown()).catch({}).parse(input);
    const member = account === undefined ? undefined : this.entries.find((e) => this.accountId(e.setup) === account);
    if (account !== undefined && !member) throw new Error('this account is not stored any more: reload the page');

    const { plugin } = member?.setup ?? this.d;
    let credentials: DeviceCredentials;
    try {
      credentials = plugin.credentials.parse({ ...member?.setup.credentials, ...typed });
    } catch (err) {
      throw new Error(describe(err));
    }
    const setup: DeviceSetup = { plugin, credentials };
    const same = (e: Entry) => this.accountId(e.setup) === this.accountId(setup);
    const existing = this.entries.find((e) => e.setup.plugin.id === plugin.id && e.setup.credentials.sn === credentials.sn);
    if (existing && !same(existing)) throw new Error('this station is already read through another account: remove it there first');

    const accountFields = plugin.setup.fields.filter((f) => !f.perStation).map((f) => f.name);
    const accountTyped = accountFields.some((name) => name in typed);
    if (accountTyped) await plugin.verify(credentials, this.d.log);
    else if (existing) throw new Error('this station is already added');

    const shared = Object.fromEntries(Object.entries(credentials).filter(([name]) => accountFields.includes(name)));
    const changed: Entry[] = [];
    const next = this.entries.map((e) => {
      if (!accountTyped || !same(e)) return e;
      const entry = { id: e.id, setup: { plugin, credentials: { ...shared, sn: e.setup.credentials.sn } } };
      changed.push(entry);
      return entry;
    });
    if (!existing) {
      const entry = { id: randomUUID(), setup };
      next.push(entry);
      changed.push(entry);
    }
    await this.write(db, clientId, next);
    this.entries = next;
    this.current = { state: 'ready' };
    this.d.log.info('setup: credentials saved (encrypted), connecting to the device');
    await this.startAll(changed);
  }

  /** Stop reading one station; the last one takes all credentials with it. */
  remove(id: string): Promise<void> {
    return this.change(async () => {
      const { clientId, db } = this.editable();
      const next = this.entries.filter((e) => e.id !== id);
      if (next.length === this.entries.length) throw new Error('this station is not stored any more: reload the page');
      if (next.length === 0) return this.doForget();
      await this.write(db, clientId, next);
      this.entries = next;
      await this.d.stop(id);
      this.d.log.info('setup: station removed');
    });
  }

  /** "Forget": stop the stations, delete the file and this exporter's key on the server. */
  forget(): Promise<void> {
    return this.change(() => this.doForget());
  }

  private async doForget(): Promise<void> {
    if (this.current.state === 'env') throw new Error('credentials come from .env; remove them there');
    this.d.file.remove();
    const { entries } = this;
    this.entries = [];
    this.accountIds.clear();
    this.current = { state: 'needs-setup' };
    await Promise.all(entries.map((e) => this.d.stop(e.id)));
    if (this.d.db) {
      await (this.d.forgetKey ?? forgetExporterKey)(this.d.db).catch((err: unknown) => this.d.log.warn(`setup: could not delete the key on the server: ${describe(err)}`));
    }
    this.d.log.info('setup: credentials forgotten');
  }

  private editable(): { db: SupabaseClient; clientId: string } {
    if (this.current.state === 'env') throw new Error('credentials come from .env; remove them there to use this page');
    const { db, session } = this.d;
    if (!db || !session) throw new Error('the dashboard has not answered yet (no Supabase project): try again in a minute');
    const { state, clientId } = session.state;
    if (state !== 'ok' || !clientId) throw new Error('log in first: the encryption key is kept with your exporter login');
    return { db, clientId };
  }

  private change<T>(run: () => Promise<T>): Promise<T> {
    const result = this.changes.then(run);
    this.changes = result.catch(() => undefined);
    return result;
  }

  private async write(db: SupabaseClient, clientId: string, entries: readonly Entry[]): Promise<void> {
    const key = await (this.d.fetchKey ?? fetchExporterKey)(db);
    const [first, ...rest] = entries.map(({ setup }) => ({ device: setup.plugin.id, credentials: { ...setup.credentials } }));
    if (first) this.d.file.write(key, clientId, [first, ...rest]);
  }

  private async startAll(entries: readonly Entry[]): Promise<void> {
    for (const { id, setup } of entries) {
      try {
        await this.d.start(id, setup);
      } catch (err) {
        this.d.log.error(`setup: a station could not be started: ${describe(err)}`);
      }
    }
  }

  private accountId({ plugin, credentials }: DeviceSetup): string {
    const key = `${plugin.id}|${plugin.accountKey(credentials)}`;
    let id = this.accountIds.get(key);
    if (!id) this.accountIds.set(key, (id = randomUUID()));
    return id;
  }

  private accounts(): SetupAccount[] {
    const accounts = new Map<string, SetupAccount>();
    for (const { id, setup } of this.entries) {
      const accountId = this.accountId(setup);
      const account = accounts.get(accountId) ?? { id: accountId, brand: setup.plugin.brand, label: setup.plugin.accountLabel(setup.credentials), stations: [] };
      account.stations.push({ id, sn: maskSn(setup.credentials.sn) });
      accounts.set(accountId, account);
    }
    return [...accounts.values()];
  }
}
