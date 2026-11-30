import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fetchReleaseManifest } from '../src/update/checker.js';
import { RELEASES_FORMAT as RELEASES_SCHEMA_FORMAT, releaseListSchema } from '../src/update/schema.js';
import { INDEX_FORMAT as INDEX_SCHEMA_FORMAT } from '../src/packs/schema.js';
import { buildIndex, buildReleases, INDEX_FORMAT, RELEASES_FORMAT } from '../src/packs/sign.js';
import { verifyIndex, verifyPack } from '../src/packs/verify.js';

const ROOT = join(import.meta.dirname, '..');
const IMAGE = 'ghcr.io/example/exporter';

/** The signer as CI runs it: plain node, no packages, the key only in its environment. */
function runSigner(args: string[], key: string): string {
  return execFileSync(process.execPath, [join(ROOT, 'src/packs/sign.ts'), ...args], {
    env: { PATH: process.env.PATH ?? '', DECODER_SIGNING_KEY: key },
    cwd: tmpdir(),
    encoding: 'utf8',
  });
}

describe('signer (src/packs/sign.ts)', () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const der = privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64');

  it('uses the formats the exporter expects', () => {
    expect(INDEX_FORMAT).toBe(INDEX_SCHEMA_FORMAT);
    expect(RELEASES_FORMAT).toBe(RELEASES_SCHEMA_FORMAT);
  });

  it('signs the decoder index with plain node; the exporter accepts it and every pack', () => {
    const out = mkdtempSync(join(tmpdir(), 'sign-index-'));
    expect(runSigner(['index', out, 'stable'], der)).toMatch(/index.json: \d+ pack/);
    const body = readFileSync(join(out, 'index.json'));
    const index = verifyIndex(body, readFileSync(join(out, 'index.json.sig'), 'utf8'), [publicKey]);
    expect(index.packs.length).toBeGreaterThan(0);
    for (const e of index.packs) expect(verifyPack(readFileSync(join(out, e.file)), e).id).toBe(e.id);
  });

  it('signs the release list with plain node; the exporter accepts it for that image only', async () => {
    const out = mkdtempSync(join(tmpdir(), 'sign-releases-'));
    runSigner(['releases', out, 'GHCR.io/Example/Exporter'], der);
    const files: Record<string, Buffer> = { 'releases.json': readFileSync(join(out, 'releases.json')), 'releases.json.sig': readFileSync(join(out, 'releases.json.sig')) };
    const fetchFn = (async (url: string) => new Response(new Uint8Array(files[url.split('/').pop() ?? ''] ?? Buffer.alloc(0)))) as unknown as typeof fetch;
    const o = { url: 'https://site.example/releases/releases.json', keys: [publicKey], now: Date.now(), fetch: fetchFn };
    const m = await fetchReleaseManifest({ ...o, image: IMAGE });
    const list = releaseListSchema.parse(JSON.parse(readFileSync(join(ROOT, 'releases/releases.json'), 'utf8')));
    expect(m.releases).toEqual(list.releases);
    await expect(fetchReleaseManifest({ ...o, image: 'ghcr.io/other/exporter' })).rejects.toThrow(/not ghcr.io\/other\/exporter/);
  });

  it('verify-signed accepts what the signer wrote with a trusted key, and nothing else', () => {
    const out = mkdtempSync(join(tmpdir(), 'sign-verify-'));
    runSigner(['index', join(out, 'decoders')], der);
    runSigner(['releases', join(out, 'releases'), IMAGE], der);
    const pub = publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
    const cli = (image: string, keys: string) =>
      execFileSync(process.execPath, [join(ROOT, 'node_modules/tsx/dist/cli.mjs'), join(ROOT, 'src/packs/cli.ts'), 'verify-signed', out, image], {
        env: { PATH: process.env.PATH ?? '', DECODER_PUBLIC_KEYS: keys },
        encoding: 'utf8',
        stdio: 'pipe',
      });
    expect(cli(IMAGE, pub)).toMatch(/ok signed index/);
    expect(() => cli('ghcr.io/other/exporter', pub)).toThrow(/not ghcr.io\/other\/exporter/);
    expect(() => cli(IMAGE, '')).toThrow(/signature does not match/);
  });

  it('refuses without a key, and content the schemas would refuse', () => {
    expect(() => runSigner(['index', mkdtempSync(join(tmpdir(), 'sign-'))], '')).toThrow();
    expect(() => buildReleases(join(ROOT, 'package.json'), IMAGE, new Date())).toThrow(/not a release list/);
    expect(() => buildReleases(join(ROOT, 'releases/releases.json'), 'https://evil.example/x', new Date())).toThrow(/bad image/);
    const { index } = buildIndex(join(ROOT, 'decoders'), 'beta', new Date('2026-01-01T00:00:00Z'));
    expect(index).toMatchObject({ channel: 'beta', sequence: 1767225600 });
  });
});
