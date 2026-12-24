import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import type { MqttClient } from 'mqtt';
import { describe, expect, it, vi } from 'vitest';
import type { MqttCredentials } from '../src/auth/client.js';
import { EcoflowAuthError } from '../src/auth/errors.js';
import { loadConfig } from '../src/config.js';
import { Outbox } from '../src/exporter/outbox.js';
import { SuspendDetector } from '../src/exporter/suspend.js';
import type { DecoderPack } from '../src/packs/schema.js';
import { AccountPool, LOGIN_SPACING_MS } from '../src/sources/ecoflow-account.js';
import { ecoflowPlugin, EcoflowSource, type EcoflowCredentials } from '../src/sources/ecoflow.js';
import type { AnyDevicePlugin } from '../src/sources/index.js';
import { Stations } from '../src/stations.js';
import { buildStatus } from '../src/status.js';
import { loadSession } from './helpers/fixtures.js';

const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const recording = loadSession().slice(0, 200);

class FakeClient extends EventEmitter {
  ended = false;
  readonly clientId: string;
  constructor(opts: { clientId?: string }) {
    super();
    this.clientId = opts.clientId ?? '';
  }
  subscribe(_t: unknown, _o: unknown, cb: (err: null) => void): void {
    cb(null);
  }
  unsubscribe(): void {}
  publish(): void {}
  end(_f?: boolean, _o?: unknown, cb?: () => void): void {
    this.ended = true;
    cb?.();
  }
}

function fakePool(badPassword?: string) {
  const clients: FakeClient[] = [];
  const getCredentials = vi.fn(async (auth: { username: string; password: string; clientUuid?: string }): Promise<MqttCredentials> => {
    if (auth.password === badPassword) throw new EcoflowAuthError('login: wrong password', '2026');
    return { host: 'broker.example', port: 8883, protocol: 'mqtts', username: 'u', password: 'p', userId: '42', clientId: `ANDROID_${auth.clientUuid}_42` };
  });
  const login = vi.fn(async () => ({ token: 't', userId: '42' }));
  const waits: number[] = [];
  const pool = new AccountPool({
    getCredentials,
    login,
    sleep: async (ms) => void waits.push(ms),
    connect: (_url, opts) => {
      const c = new FakeClient(opts);
      clients.push(c);
      return c as unknown as MqttClient;
    },
  });
  return { pool, clients, getCredentials, login, waits };
}

const opts = { requestQuotasEveryMs: 0, silenceTimeoutMs: 0, logger: quiet };
const acc = (username: string, password = 'pw') => ({ username, password });

describe('AccountPool', () => {
  it('opens one connection per account and closes it with its last station', async () => {
    const { pool, clients, getCredentials } = fakePool();
    const a = pool.acquire(acc('a@example.org'), 'SN1', opts);
    const b = pool.acquire(acc('A@example.org'), 'SN2', opts);
    const other = pool.acquire(acc('b@example.org'), 'SN3', opts);
    await Promise.all([a.started, b.started, other.started]);
    expect(b.mqtt).toBe(a.mqtt);
    expect(getCredentials).toHaveBeenCalledTimes(2);
    expect(clients).toHaveLength(2);

    await a.release();
    await a.release();
    expect(clients[0]!.ended).toBe(false);
    await b.release();
    expect(clients[0]!.ended).toBe(true);
    expect(clients[1]!.ended).toBe(false);
    await other.release();
  });

  it('spaces out logins of several accounts and does not log in twice after a password check', async () => {
    const { pool, getCredentials, login, waits } = fakePool();
    await pool.verify(acc('a@example.org'));
    await pool.acquire(acc('a@example.org'), 'SN1', opts).started;
    expect(login).toHaveBeenCalledOnce();
    expect(getCredentials.mock.calls[0]!.at(1)).toEqual({ token: 't', userId: '42' });
    expect(waits).toEqual([]);
    await pool.acquire(acc('b@example.org'), 'SN2', opts).started;
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThan(LOGIN_SPACING_MS - 1000);
  });

  it('keeps the MQTT client id of an account across restarts', async () => {
    const outbox = new Outbox(':memory:');
    const ids: string[] = [];
    for (const name of ['a@example.org', 'a@example.org', 'b@example.org']) {
      const { pool, clients } = fakePool();
      await pool.acquire(acc(name), 'SN1', opts, outbox).started;
      ids.push(clients[0]!.clientId);
    }
    expect(ids[0]).toBe(ids[1]);
    expect(ids[2]).not.toBe(ids[0]);
  });

  it('logs in anew after a refused password', async () => {
    const { pool, getCredentials } = fakePool('bad');
    await expect(pool.acquire(acc('a@example.org', 'bad'), 'SN1', opts).started).rejects.toThrow('wrong password');
    await expect(pool.acquire(acc('a@example.org', 'bad'), 'SN1', opts).started).rejects.toThrow('wrong password');
    expect(getCredentials).toHaveBeenCalledTimes(2);
  });
});

function setup(badPassword?: string) {
  const fake = fakePool(badPassword);
  const plugin = {
    ...ecoflowPlugin,
    open: (c: EcoflowCredentials, ctx: Parameters<AnyDevicePlugin['open']>[1]) =>
      new EcoflowSource({ ...c, ...opts, pool: fake.pool, state: ctx.state, ...(ctx.adapter ? { adapter: ctx.adapter } : {}) }),
  } as unknown as AnyDevicePlugin;
  const outbox = new Outbox(':memory:');
  let pack: DecoderPack | undefined;
  const stations = new Stations({
    config: loadConfig({}),
    outbox,
    packs: { pick: () => pack, check: async () => undefined },
    suspends: new SuspendDetector(),
    db: undefined,
    signedIn: () => false,
    exporterVersion: '0.0.0',
    log: quiet,
  });
  const add = (id: string, sn: string, username = 'a@example.org', password = 'pw') => stations.start(id, { plugin, credentials: { sn, username, password } as never });
  return { ...fake, stations, outbox, add, usePack: (p: DecoderPack) => (pack = p) };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe('Stations', () => {
  it('decodes and samples stations of one connection apart', async () => {
    const { stations, clients, outbox, add } = setup();
    await add('1', 'SN1');
    await add('2', 'SN2');
    await settle();
    clients[0]!.emit('connect');
    for (const m of recording) clients[0]!.emit('message', '/app/device/property/SN2', Buffer.from(m.payload));
    stations.sample(new Date());
    expect(outbox.serials()).toEqual(['SN2']);
    expect(stations.get('1')!.source.adapter.lastMessageAt).toBeUndefined();

    const status = await buildStatus({
      stations: stations.list(),
      setup: { state: 'ready', accounts: [], canEdit: true, form: {} as never },
      queue: () => ({ pending: 0 }),
      session: undefined,
      dbConfigured: false,
      sampleIntervalS: 10,
      startedAt: new Date(),
      canLogin: false,
      loginPending: false,
    });
    expect(status.stations).toMatchObject([
      { id: '1', connected: true, reading: null },
      { id: '2', connected: true, error: null },
    ]);
    expect(status.stations[1]!.reading?.socPct).toBeGreaterThan(0);
    await stations.stopAll();
    expect(clients[0]!.ended).toBe(true);
  });

  it('keeps the other account running when one is refused', async () => {
    const { stations, clients, add } = setup('bad');
    await add('1', 'SN1', 'a@example.org', 'bad');
    await add('2', 'SN2', 'b@example.org');
    await settle();
    expect(stations.get('1')!.error).toContain('wrong password');
    expect(stations.get('2')!.error).toBeUndefined();
    expect(clients).toHaveLength(1);
    await stations.stopAll();
  });

  it('switches the decoder without a new login', async () => {
    const { stations, clients, getCredentials, add, usePack } = setup();
    await add('1', 'SN1');
    await settle();
    const pack = JSON.parse(readFileSync(new URL('../decoders/ecoflow/delta3maxplus.json', import.meta.url), 'utf8')) as DecoderPack;
    usePack(pack);
    await stations.checkPacks();
    expect(stations.get('1')!.pack).toBe(`${pack.id} v${pack.version}`);
    expect(getCredentials).toHaveBeenCalledOnce();
    expect(clients[0]!.ended).toBe(false);
    await stations.stopAll();
  });
});

describe('DEVICE_SN', () => {
  it('may list several stations of the account', () => {
    const env = { ECOFLOW_USERNAME: 'a@example.org', ECOFLOW_PASSWORD: 'p', DEVICE_SN: 'TESTSN0001, TESTSN0002,TESTSN0001' };
    expect(ecoflowPlugin.fromEnv(env).map((c) => c.sn)).toEqual(['TESTSN0001', 'TESTSN0002']);
    expect(ecoflowPlugin.fromEnv({ ...env, DEVICE_SN: '' })).toEqual([]);
  });
});
