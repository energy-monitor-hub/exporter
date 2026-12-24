import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';
import type { OAuthSession } from '../src/oauth/session.js';
import { CredentialFile } from '../src/secrets/credentials.js';
import { newKey } from '../src/secrets/crypto.js';
import { CredentialSetup, type DeviceSetup, type SetupDeps } from '../src/setup.js';
import { ecoflowPlugin } from '../src/sources/ecoflow.js';
import type { AnyDevicePlugin, DeviceCredentials } from '../src/sources/types.js';

const creds = { username: 'me@example.org', password: 'secret', sn: 'TESTSN0001' };
const stored = (c: Record<string, unknown> = creds) => ({ device: 'ecoflow-mqtt', credentials: c });
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

function fakeSession(state: 'ok' | 'logged-out', clientId = 'client-1') {
  const s = { state: state === 'ok' ? { state, clientId } : { state }, getAccessToken: vi.fn(async () => 'token') };
  return s as unknown as OAuthSession & { state: { state: string; clientId?: string } };
}

function deps(over: Partial<SetupDeps> = {}, verify: AnyDevicePlugin['verify'] = vi.fn(async () => undefined)) {
  const key = newKey();
  const applied: DeviceCredentials[] = [];
  const running = new Map<string, string>();
  // The EcoFlow plugin, without its network check.
  const plugin: AnyDevicePlugin = { ...ecoflowPlugin, verify };
  const d: SetupDeps = {
    file: new CredentialFile(join(mkdtempSync(join(tmpdir(), 'setup-')), 'credentials.json')),
    db: {} as SupabaseClient,
    session: fakeSession('ok'),
    fromEnv: [],
    plugin,
    pluginById: (id) => (id === plugin.id ? plugin : undefined),
    start: vi.fn(async (id: string, d: DeviceSetup) => {
      applied.push(d.credentials);
      running.set(id, d.credentials.sn);
    }),
    stop: vi.fn(async (id: string) => void running.delete(id)),
    log,
    fetchKey: vi.fn(async () => key),
    forgetKey: vi.fn(async () => undefined),
    ...over,
  };
  return { d, key, applied, plugin, running };
}

describe('CredentialSetup', () => {
  it('starts in needs-setup, saves encrypted and applies', async () => {
    const { d, applied } = deps();
    const s = new CredentialSetup(d);
    expect(s.status()).toMatchObject({ state: 'needs-setup', canEdit: true });
    await s.save({ ...creds, username: '  me@example.org ' });
    expect(d.plugin.verify).toHaveBeenCalledOnce();
    expect(applied).toEqual([creds]);
    expect(d.file.exists()).toBe(true);
    expect(s.status()).toMatchObject({ state: 'ready', accounts: [{ label: 'm…@example.org', stations: [{ sn: '…0001' }] }] });
  });

  it('does not store credentials EcoFlow rejects', async () => {
    const { d } = deps({}, async () => Promise.reject(new Error('EcoFlow: wrong password')));
    await expect(new CredentialSetup(d).save(creds)).rejects.toThrow('wrong password');
    expect(d.file.exists()).toBe(false);
  });

  it('rejects invalid input with a readable message', async () => {
    const { d } = deps();
    await expect(new CredentialSetup(d).save({ ...creds, sn: 'x' })).rejects.toThrow('sn:');
  });

  it('needs the exporter login before saving', async () => {
    const { d } = deps({ session: fakeSession('logged-out') });
    const s = new CredentialSetup(d);
    expect(s.status().canEdit).toBe(false);
    await expect(s.save(creds)).rejects.toThrow('log in first');
  });

  it('unlocks stored credentials after a restart', async () => {
    const { d, key, applied } = deps();
    d.file.write(key, 'client-1', [stored()]);
    const s = new CredentialSetup(d);
    expect(s.status().state).toBe('locked');
    await s.unlock();
    expect(applied).toEqual([creds]);
    expect(s.status().state).toBe('ready');
    await s.unlock(); // no-op once ready
    expect(applied).toHaveLength(1);
  });

  it('stays locked while logged out and errors on a deleted key', async () => {
    const { d, key } = deps({ session: fakeSession('logged-out') });
    d.file.write(key, 'client-1', [stored()]);
    const s = new CredentialSetup(d);
    await s.unlock();
    expect(s.status().state).toBe('locked');

    const other = deps({ fetchKey: async () => newKey() });
    other.d.file.write(key, 'client-1', [stored()]);
    const s2 = new CredentialSetup(other.d);
    await s2.unlock();
    expect(s2.status()).toMatchObject({ state: 'error' });
    expect(other.d.start).not.toHaveBeenCalled();
  });

  it('forgets: stops, deletes the file and the server key', async () => {
    const { d } = deps();
    const s = new CredentialSetup(d);
    await s.save(creds);
    await s.forget();
    expect(d.stop).toHaveBeenCalled();
    expect(d.forgetKey).toHaveBeenCalled();
    expect(d.file.exists()).toBe(false);
    expect(s.status().state).toBe('needs-setup');
  });

  it('is read-only when .env has the credentials', async () => {
    const { d } = deps({ fromEnv: [{ plugin: ecoflowPlugin, credentials: creds }] });
    const s = new CredentialSetup(d);
    expect(s.status()).toMatchObject({ state: 'env', canEdit: false });
    await expect(s.save(creds)).rejects.toThrow('.env');
    await expect(s.forget()).rejects.toThrow('.env');
  });

  it('describes the form from the plugin', () => {
    const { d } = deps();
    const form = new CredentialSetup(d).status().form;
    expect(form.device).toBe('ecoflow-mqtt');
    expect(form.fields.map((f) => f.name)).toEqual(['username', 'password', 'sn', 'apiHost']);
    expect(form.envVars).toContain('DEVICE_SN');
  });

  it('refuses a stored file of an unknown kind of device', async () => {
    const { d, key } = deps();
    d.file.write(key, 'client-1', [{ device: 'nope', credentials: creds }]);
    const s = new CredentialSetup(d);
    await s.unlock();
    expect(s.status()).toMatchObject({ state: 'error', reason: expect.stringContaining('unknown kind of device') });
    expect(d.start).not.toHaveBeenCalled();
  });

  it('validates stored credentials with the plugin schema', async () => {
    const { d, key } = deps();
    d.file.write(key, 'client-1', [stored({ ...creds, apiHost: 'evil.example.org' })]);
    const s = new CredentialSetup(d);
    await s.unlock();
    expect(s.status()).toMatchObject({ state: 'error', reason: expect.stringContaining('apiHost') });
  });

  it('adds a station to a known account by its serial number alone', async () => {
    const { d, key, running } = deps();
    const s = new CredentialSetup(d);
    await s.save(creds);
    const account = s.status().accounts[0]!.id;
    await s.save({ account, sn: 'TESTSN0002' });
    expect(d.plugin.verify).toHaveBeenCalledOnce();
    expect(s.status().accounts).toMatchObject([{ id: account, stations: [{ sn: '…0001' }, { sn: '…0002' }] }]);
    expect([...running.values()]).toEqual(['TESTSN0001', 'TESTSN0002']);
    expect(d.file.read(key, 'client-1').map((x) => x.credentials)).toEqual([creds, { ...creds, sn: 'TESTSN0002' }]);
    await expect(s.save({ account, sn: 'TESTSN0002' })).rejects.toThrow('already added');
    await expect(s.save({ ...creds, username: 'other@example.org' })).rejects.toThrow('another account');
    await expect(s.save({ account: 'gone', sn: 'TESTSN0003' })).rejects.toThrow('reload');

    const restarted = new CredentialSetup(d);
    await restarted.unlock();
    expect(restarted.status().accounts[0]!.stations).toHaveLength(2);
  });

  it('replaces the password for every station of the account, and only of that one', async () => {
    const { d, applied } = deps();
    const s = new CredentialSetup(d);
    await s.save(creds);
    const account = s.status().accounts[0]!.id;
    await s.save({ account, sn: 'TESTSN0002' });
    await s.save({ username: 'other@example.org', password: 'x', sn: 'TESTSN0003' });
    applied.length = 0;
    await s.save({ account, password: 'new' });
    expect(applied).toEqual([
      { ...creds, password: 'new' },
      { ...creds, sn: 'TESTSN0002', password: 'new' },
    ]);
    expect(s.status().accounts.map((a) => a.stations.length)).toEqual([2, 1]);
  });

  it('removes one station; the last one takes the credentials with it', async () => {
    const { d, running } = deps();
    const s = new CredentialSetup(d);
    await s.save(creds);
    await s.save({ account: s.status().accounts[0]!.id, sn: 'TESTSN0002' });
    const [first, second] = s.status().accounts[0]!.stations;
    await s.remove(first!.id);
    expect([...running.values()]).toEqual(['TESTSN0002']);
    expect(d.file.exists()).toBe(true);
    await s.remove(second!.id);
    expect(d.file.exists()).toBe(false);
    expect(d.forgetKey).toHaveBeenCalledOnce();
    expect(s.status().state).toBe('needs-setup');
  });

  it('does not overwrite stored stations that are not open yet', async () => {
    const { d, key } = deps();
    d.file.write(key, 'client-1', [stored()]);
    await expect(new CredentialSetup(d).save({ ...creds, sn: 'TESTSN0002' })).rejects.toThrow('not open yet');
  });

  it('starts every station of .env, also when one cannot start', async () => {
    const setups = ['TESTSN0001', 'TESTSN0002'].map((sn) => ({ plugin: ecoflowPlugin, credentials: { ...creds, sn } }));
    const start = vi.fn().mockRejectedValueOnce(new Error('boom')).mockResolvedValue(undefined);
    await new CredentialSetup(deps({ fromEnv: setups, start }).d).startFromEnv();
    expect(start).toHaveBeenCalledTimes(2);
  });
});
