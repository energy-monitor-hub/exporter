import { createHash, randomUUID } from 'node:crypto';
import { DEFAULT_API_HOST, getMqttCredentials, login, type AuthOptions, type LoginResult, type MqttCredentials } from '../auth/client.js';
import { sleep } from '../mqtt/backoff.js';
import { EcoflowMqtt, type EcoflowMqttOptions } from '../mqtt/client.js';
import type { StateStore } from './types.js';

/** Logins of this exporter are at least this far apart, whatever the number of accounts. */
export const LOGIN_SPACING_MS = 5_000;
/** How long a login made to check a password can still open the connection. */
const VERIFIED_TTL_MS = 60_000;

type ConnectionOptions = Pick<EcoflowMqttOptions, 'requestQuotasEveryMs' | 'silenceTimeoutMs' | 'logger'>;

interface Account {
  mqtt: EcoflowMqtt;
  started: Promise<void>;
  /** Leases per station: two at once while a station switches to another decoder. */
  stations: Map<string, number>;
}

export interface AccountLease {
  readonly mqtt: EcoflowMqtt;
  /** Rejects when EcoFlow refuses the e-mail or password. */
  readonly started: Promise<void>;
  release(): Promise<void>;
}

export interface AccountPoolDeps {
  login?: (auth: AuthOptions) => Promise<LoginResult>;
  getCredentials?: (auth: AuthOptions, session?: LoginResult) => Promise<MqttCredentials>;
  connect?: EcoflowMqttOptions['connect'];
  sleep?: (ms: number) => Promise<void>;
}

const hostOf = (a: AuthOptions) => a.apiHost ?? DEFAULT_API_HOST;

/** The same EcoFlow account, whatever the password. */
export const ecoflowAccountKey = (a: AuthOptions) => `${hostOf(a)}|${a.username.toLowerCase()}`;

const passwordKey = (a: AuthOptions) => `${ecoflowAccountKey(a)}|${a.password}`;

/**
 * One login and one MQTT connection per EcoFlow account, shared by its stations: the exporter
 * must look no busier than the app. The last station to leave closes the connection.
 */
export class AccountPool {
  private readonly accounts = new Map<string, Account>();
  private readonly verified = new Map<string, { session: LoginResult; at: number }>();
  private nextLoginAt = 0;

  constructor(private readonly deps: AccountPoolDeps = {}) {}

  /** Checks the password; the login is used again by the connection that follows. */
  async verify(auth: AuthOptions): Promise<void> {
    if (this.accounts.has(passwordKey(auth))) return;
    await this.waitForSlot();
    const session = await (this.deps.login ?? login)(auth);
    this.verified.set(passwordKey(auth), { session, at: Date.now() });
  }

  acquire(auth: AuthOptions, sn: string, opts: ConnectionOptions, state?: StateStore): AccountLease {
    const key = passwordKey(auth);
    let account = this.accounts.get(key);
    if (!account) {
      const mqtt = new EcoflowMqtt({
        ...opts,
        auth: { ...auth, clientUuid: clientUuid(auth, state) },
        deviceSns: [sn],
        getCredentials: (a) => this.credentials(a),
        ...(this.deps.connect ? { connect: this.deps.connect } : {}),
      });
      mqtt.setMaxListeners(0);
      account = { mqtt, started: mqtt.start(), stations: new Map() };
      this.accounts.set(key, account);
      // Refused: nothing retries it, and entering the same password again must log in anew.
      const refused = account;
      refused.started.catch(() => this.drop(key, refused));
    }
    const current = account;
    const { mqtt, started, stations } = current;
    mqtt.addDevice(sn);
    stations.set(sn, (stations.get(sn) ?? 0) + 1);

    let released = false;
    const release = async (): Promise<void> => {
      if (released) return;
      released = true;
      const left = (stations.get(sn) ?? 1) - 1;
      if (left > 0) {
        stations.set(sn, left);
        return;
      }
      stations.delete(sn);
      if (stations.size > 0) {
        mqtt.removeDevice(sn);
        return;
      }
      this.drop(key, current);
      await mqtt.stop();
    };
    return { mqtt, started, release };
  }

  private drop(key: string, account: Account): void {
    if (this.accounts.get(key) === account) this.accounts.delete(key);
  }

  private async credentials(auth: AuthOptions): Promise<MqttCredentials> {
    const key = passwordKey(auth);
    const verified = this.verified.get(key);
    this.verified.delete(key);
    const session = verified && Date.now() - verified.at < VERIFIED_TTL_MS ? verified.session : undefined;
    if (!session) await this.waitForSlot();
    return (this.deps.getCredentials ?? getMqttCredentials)(auth, session);
  }

  private async waitForSlot(): Promise<void> {
    const now = Date.now();
    const at = Math.max(now, this.nextLoginAt);
    this.nextLoginAt = at + LOGIN_SPACING_MS;
    if (at > now) await (this.deps.sleep ?? sleep)(at - now);
  }
}

/** Kept on the data volume, so restarts and new logins do not look like new phones. */
function clientUuid(auth: AuthOptions, state: StateStore | undefined): string {
  const key = `mqtt_client:${createHash('sha256').update(ecoflowAccountKey(auth)).digest('hex').slice(0, 16)}`;
  const saved = state?.getState<string>(key);
  if (saved) return saved;
  const uuid = randomUUID();
  state?.setState(key, uuid);
  return uuid;
}
