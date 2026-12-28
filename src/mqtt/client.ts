import { EventEmitter } from 'node:events';
import mqtt, { type IClientOptions, type MqttClient } from 'mqtt';
import { getMqttCredentials, type AuthOptions, type MqttCredentials } from '../auth/client.js';
import { EcoflowAuthError } from '../auth/errors.js';
import { backoffDelay, sleep } from './backoff.js';
import { encodeLatestQuotasRequest } from './quota.js';
import { deviceTopics, subscribeTopics, topicKind, topicSn, type TopicKind } from './topics.js';

export interface Logger {
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export interface EcoflowMessage {
  topic: string;
  /** Station the message is about, from the topic. */
  sn: string | undefined;
  kind: TopicKind;
  payload: Buffer;
  receivedAt: Date;
}

export interface EcoflowMqttEvents {
  connected: [info: { host: string; port: number; userId: string }];
  disconnected: [];
  message: [msg: EcoflowMessage];
}

export interface EcoflowMqttOptions {
  auth: AuthOptions;
  /** Stations read over this one connection; `addDevice` / `removeDevice` change the list while it runs. */
  deviceSns: readonly string[];
  /**
   * Ask the device for a full snapshot on connect and then every N ms (ioBroker does it every 5 min).
   * 0 disables it; then we only receive what the device pushes on its own.
   */
  requestQuotasEveryMs?: number;
  /**
   * Watchdog (issue #14): if the connection looks up but no message arrived for this long,
   * drop it and connect again: first with the same credentials, then with a new login, each
   * time after twice the wait (a station that is switched off must not cause a login every few
   * minutes). 0 disables it. The device pushes something every few seconds, and we ask for a
   * full snapshot every few minutes.
   */
  silenceTimeoutMs?: number;
  /** Delay between plain reconnect attempts done by mqtt.js. */
  reconnectPeriodMs?: number;
  logger?: Logger;
  /** Injection points for tests. */
  getCredentials?: (auth: AuthOptions) => Promise<MqttCredentials>;
  connect?: (url: string, opts: IClientOptions) => MqttClient;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Longest wait between reconnects of a connection that stays silent. */
const MAX_SILENCE_MS = 60 * 60_000;
/** Stations on one connection are asked for their snapshots this far apart, not all at once. */
export const QUOTA_SPACING_MS = 2_000;

/** CONNACK return codes that mean "these credentials are no good": MQTT 3.1.1 (4, 5) and 5.0 (134, 135). */
const AUTH_REFUSED = new Set([4, 5, 134, 135]);

export function isAuthRefusal(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'number' && AUTH_REFUSED.has(code);
}

/**
 * Keeps one MQTT connection to the EcoFlow broker alive, for all the stations of an account:
 * - network drops: mqtt.js reconnects every `reconnectPeriodMs` with the same credentials;
 * - broker refuses the credentials (they expire or get revoked): log in again and get fresh ones,
 *   with exponential backoff, forever (power/internet outages can last hours);
 * - wrong email/password on the very first login: `start()` rejects, retrying would not help.
 */
export class EcoflowMqtt extends EventEmitter<EcoflowMqttEvents> {
  private readonly opts: EcoflowMqttOptions;
  private readonly log: Logger;
  private readonly abort = new AbortController();
  private client: MqttClient | undefined;
  private creds: MqttCredentials | undefined;
  private readonly devices = new Map<string, { quotaTimer?: NodeJS.Timeout; lastMessageMs: number }>();
  private watchdogTimer: NodeJS.Timeout | undefined;
  private lastActivity = 0;
  private lastMessage: Date | undefined;
  /** Reconnects caused by silence since the last message. */
  private silentRestarts = 0;
  private connected = false;
  private everConnected = false;
  private reauthing = false;
  private authFailures = 0;

  constructor(opts: EcoflowMqttOptions) {
    super();
    this.opts = opts;
    this.log = opts.logger ?? console;
    for (const sn of opts.deviceSns) this.devices.set(sn, { lastMessageMs: 0 });
  }

  get isConnected(): boolean {
    return this.connected;
  }

  /** When the last MQTT message arrived. */
  get lastMessageAt(): Date | undefined {
    return this.lastMessage;
  }

  get userId(): string | undefined {
    return this.creds?.userId;
  }

  async start(): Promise<void> {
    this.creds = await this.acquireCredentials(true);
    if (this.abort.signal.aborted) return;
    this.open(this.creds);
    this.startWatchdog();
  }

  /** Read one more station over the same connection. */
  addDevice(sn: string): void {
    if (this.devices.has(sn)) return;
    this.devices.set(sn, { lastMessageMs: 0 });
    if (this.connected) this.subscribe(sn, 0);
  }

  removeDevice(sn: string): void {
    this.stopQuotas(sn);
    if (!this.devices.delete(sn) || !this.client || !this.connected || !this.creds) return;
    this.client.unsubscribe(subscribeTopics(deviceTopics(this.creds.userId, sn)), (err) => {
      if (err) this.log.warn(`mqtt: unsubscribe failed: ${err.message}`);
    });
  }

  /** Drop the connection and log in again (fresh credentials). */
  restart(reason: string): void {
    this.log.warn(`mqtt: ${reason}; reconnecting with fresh credentials`);
    void this.reauth();
  }

  /** Checked every 1/4 of the timeout; time is counted from the last message or (re)connect. */
  private startWatchdog(): void {
    const timeout = this.opts.silenceTimeoutMs ?? 0;
    if (timeout <= 0) return;
    this.lastActivity = Date.now();
    this.watchdogTimer = setInterval(() => {
      if (this.reauthing || this.abort.signal.aborted) return;
      const silent = Date.now() - this.lastActivity;
      const limit = Math.min(timeout * 2 ** this.silentRestarts, Math.max(timeout, MAX_SILENCE_MS));
      if (this.connected && silent >= limit) {
        this.lastActivity = Date.now();
        const fresh = this.silentRestarts++ > 0;
        this.log.warn(`mqtt: no messages for ${Math.round(silent / 1000)}s; reconnecting${fresh ? ' with fresh credentials' : ''}`);
        void this.reauth(fresh);
      }
    }, Math.max(1000, Math.floor(timeout / 4)));
    this.watchdogTimer.unref();
  }

  async stop(): Promise<void> {
    this.abort.abort();
    this.stopAllQuotas();
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = undefined;
    const client = this.client;
    this.client = undefined;
    if (client) await new Promise<void>((resolve) => client.end(false, {}, () => resolve()));
    this.setDisconnected();
  }

  /** Ask a station to send all its current values (answer arrives on get_reply). */
  requestQuotas(sn: string): void {
    if (!this.client || !this.connected || !this.creds) return;
    this.client.publish(deviceTopics(this.creds.userId, sn).get, Buffer.from(encodeLatestQuotasRequest()), { qos: 1 }, (err) => {
      if (err) this.log.warn(`mqtt: quota request failed: ${err.message}`);
    });
  }

  private async acquireCredentials(first: boolean): Promise<MqttCredentials> {
    const get = this.opts.getCredentials ?? getMqttCredentials;
    const wait = this.opts.sleep ?? sleep;
    for (let attempt = 0; ; attempt++) {
      try {
        const creds = await get(this.opts.auth);
        this.log.info(`auth: got MQTT credentials for ${creds.host}:${creds.port}`);
        return creds;
      } catch (err) {
        // Rejected email/password before we ever connected: fail fast so the user sees it.
        if (err instanceof EcoflowAuthError && first && !this.everConnected) throw err;
        if (this.abort.signal.aborted) throw err;
        const delay = backoffDelay(attempt);
        this.log.warn(`auth: ${(err as Error).message}; retrying in ${Math.round(delay / 1000)}s`);
        await wait(delay, this.abort.signal);
        if (this.abort.signal.aborted) throw err;
      }
    }
  }

  private open(creds: MqttCredentials): void {
    const connect = this.opts.connect ?? mqtt.connect;
    const client = connect(`mqtts://${creds.host}:${creds.port}`, {
      clientId: creds.clientId,
      username: creds.username,
      password: creds.password,
      protocolVersion: 4,
      clean: true,
      keepalive: 60,
      connectTimeout: 30_000,
      reconnectPeriod: this.opts.reconnectPeriodMs ?? 5_000,
      rejectUnauthorized: true,
    });
    this.client = client;

    client.on('connect', () => {
      if (client !== this.client) return;
      this.connected = true;
      this.everConnected = true;
      this.lastActivity = Date.now();
      this.authFailures = 0;
      this.log.info(`mqtt: connected to ${creds.host}:${creds.port}`);
      this.emit('connected', { host: creds.host, port: creds.port, userId: creds.userId });
      [...this.devices.keys()].forEach((sn, i) => this.subscribe(sn, i * QUOTA_SPACING_MS));
    });

    client.on('message', (topic, payload) => {
      if (client !== this.client) return;
      this.lastActivity = Date.now();
      this.lastMessage = new Date();
      this.silentRestarts = 0;
      const sn = topicSn(topic);
      const device = sn === undefined ? undefined : this.devices.get(sn);
      if (device) device.lastMessageMs = this.lastActivity;
      this.emit('message', { topic, sn, kind: topicKind(topic), payload, receivedAt: this.lastMessage });
    });

    client.on('close', () => {
      if (client === this.client) this.setDisconnected();
    });

    client.on('error', (err) => {
      if (client !== this.client) return;
      if (isAuthRefusal(err)) {
        this.log.warn(`mqtt: ${err.message}; logging in again`);
        void this.reauth();
      } else {
        this.log.warn(`mqtt: ${err.message}`);
      }
    });
  }

  private async reauth(fresh = true): Promise<void> {
    if (this.reauthing || this.abort.signal.aborted) return;
    this.reauthing = true;
    try {
      const old = this.client;
      this.client = undefined;
      old?.end(true);
      this.setDisconnected();
      const wait = this.opts.sleep ?? sleep;
      await wait(backoffDelay(this.authFailures++), this.abort.signal);
      if (this.abort.signal.aborted) return;
      if (fresh || !this.creds) this.creds = await this.acquireCredentials(false);
      if (this.abort.signal.aborted) return;
      this.open(this.creds);
    } catch (err) {
      if (!this.abort.signal.aborted) this.log.error(`auth: giving up: ${(err as Error).message}`);
    } finally {
      this.reauthing = false;
    }
  }

  /** One request per station, so a serial number the broker refuses does not affect the others. */
  private subscribe(sn: string, quotaDelayMs: number): void {
    const { client, creds } = this;
    if (!client || !creds) return;
    client.subscribe(subscribeTopics(deviceTopics(creds.userId, sn)), { qos: 1 }, (err) => {
      if (client !== this.client || !this.devices.has(sn)) return;
      if (err) this.log.error(`mqtt: subscribe failed: ${err.message}`);
      else this.startQuotas(sn, quotaDelayMs);
    });
  }

  private startQuotas(sn: string, delayMs: number): void {
    this.stopQuotas(sn);
    const device = this.devices.get(sn);
    const every = this.opts.requestQuotasEveryMs ?? 0;
    if (!device || every <= 0) return;
    const ask = () => {
      this.requestQuotas(sn);
      device.quotaTimer = setTimeout(again, every);
      device.quotaTimer.unref();
    };
    // A station that went quiet while the connection is alive may have lost its subscription.
    const again = () => {
      if (Date.now() - device.lastMessageMs >= every) this.subscribe(sn, 0);
      else ask();
    };
    if (delayMs === 0) return ask();
    device.quotaTimer = setTimeout(ask, delayMs);
    device.quotaTimer.unref();
  }

  private stopQuotas(sn: string): void {
    const device = this.devices.get(sn);
    if (!device) return;
    clearTimeout(device.quotaTimer);
    delete device.quotaTimer;
  }

  private stopAllQuotas(): void {
    for (const sn of this.devices.keys()) this.stopQuotas(sn);
  }

  private setDisconnected(): void {
    this.stopAllQuotas();
    if (!this.connected) return;
    this.connected = false;
    this.log.warn('mqtt: disconnected');
    this.emit('disconnected');
  }
}
