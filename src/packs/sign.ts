/**
 * Builds and signs what exporters download from the dashboard's hosting: the decoder pack index
 * and the release list. Node's own modules only, no package imports, so CI runs it straight from
 * a checkout with nothing installed:
 *
 *   node src/packs/sign.ts index <out dir> [stable|beta]
 *   node src/packs/sign.ts releases <out dir> <image>
 *
 * The private key (DECODER_SIGNING_KEY: PKCS#8 PEM, or its base64 DER) is only ever read in that
 * job, which runs no `npm ci` and no build: no dependency's code can see it (the dashboard's
 * deploy-web.yml). The full schemas (zod, protobufjs) check the same files in jobs without the
 * key (`npm run packs -- check` / `release-check`, this repository's CI), and exporters check
 * everything again after the signature. The checks here are a second, smaller fence.
 *
 * Type stripping (Node >= 22.18) runs this file as is: no enums, no namespaces, `import type`
 * only for this project's modules.
 */
import { createHash, createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PackIndex } from './schema.js';
import type { Release, ReleaseManifest } from '../update/schema.js';

/** Same values as src/packs/schema.ts and src/update/schema.ts (a test keeps them equal). */
export const INDEX_FORMAT = 'ecoflow-dashboard/decoder-index/1';
export const RELEASES_FORMAT = 'ecoflow-dashboard/releases/1';
/** How long a published index or list stays valid; CI publishes on every deploy, and weekly. */
export const SIGNED_TTL_DAYS = 30;
const MAX_PACK_BYTES = 512 * 1024;

const SEMVER = /^\d+\.\d+\.\d+$/;
const IMAGE = /^[a-z0-9.-]+(:\d+)?(\/[a-z0-9._-]+)+$/;

export function signingKey(raw: string | undefined = process.env.DECODER_SIGNING_KEY): KeyObject {
  if (!raw) throw new Error('DECODER_SIGNING_KEY is not set');
  const key = raw.includes('BEGIN') ? createPrivateKey(raw) : createPrivateKey({ key: Buffer.from(raw, 'base64'), format: 'der', type: 'pkcs8' });
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('DECODER_SIGNING_KEY must be an Ed25519 key');
  return key;
}

function fail(what: string): never {
  throw new Error(what);
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function packFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...packFiles(p));
    else if (name.endsWith('.json')) out.push(p);
  }
  return out.sort();
}

/** The index entry of one pack file (the fields the index repeats, defaults as in the pack schema). */
export function indexEntry(file: string, bytes: Uint8Array): PackIndex['packs'][number] {
  if (bytes.length > MAX_PACK_BYTES) fail(`${file}: larger than ${MAX_PACK_BYTES} bytes`);
  const pack: unknown = JSON.parse(Buffer.from(bytes).toString('utf8'));
  if (!isObject(pack) || !isObject(pack.match)) fail(`${file}: not a decoder pack`);
  const { id, version } = pack;
  const { vendor, productCodes } = pack.match;
  const fallback = pack.match.fallback ?? false;
  const minExporterVersion = pack.minExporterVersion ?? '0.1.0';
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9-]{1,63}$/.test(id)) fail(`${file}: bad id`);
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) fail(`${file}: bad version`);
  if (typeof vendor !== 'string' || vendor.length < 1 || vendor.length > 40) fail(`${file}: bad match.vendor`);
  if (!Array.isArray(productCodes) || productCodes.length > 32 || !productCodes.every((c) => typeof c === 'string' && /^[A-Z0-9]{2,8}$/.test(c))) {
    fail(`${file}: bad match.productCodes`);
  }
  if (typeof fallback !== 'boolean') fail(`${file}: bad match.fallback`);
  if (typeof minExporterVersion !== 'string' || !SEMVER.test(minExporterVersion)) fail(`${file}: bad minExporterVersion`);
  return {
    id,
    version,
    vendor,
    productCodes: productCodes as string[],
    fallback,
    file: `${id}-${version}.json`,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    bytes: bytes.length,
    min_exporter_version: minExporterVersion,
  };
}

/** index.json for every pack under `decodersDir`, and the pack files to publish next to it. */
export function buildIndex(decodersDir: string, channel: 'stable' | 'beta', now: Date): { index: PackIndex; files: Map<string, Uint8Array> } {
  const index: PackIndex = {
    format: INDEX_FORMAT,
    // Seconds since the epoch: grows with every publish without keeping a counter anywhere.
    sequence: Math.floor(now.getTime() / 1000),
    channel,
    published_at: now.toISOString(),
    expires_at: new Date(now.getTime() + SIGNED_TTL_DAYS * 86400_000).toISOString(),
    packs: [],
  };
  const files = new Map<string, Uint8Array>();
  for (const f of packFiles(decodersDir)) {
    const bytes = readFileSync(f);
    const entry = indexEntry(f, bytes);
    if (index.packs.some((p) => p.id === entry.id)) fail(`${f}: duplicate id ${entry.id}`);
    index.packs.push(entry);
    files.set(entry.file, bytes);
  }
  return { index, files };
}

const RELEASE_KEYS = ['version', 'digest', 'channel', 'published_at', 'min_db_migration', 'notes', 'revoked'];

function release(r: unknown, i: number): Release {
  const at = `releases[${i}]`;
  if (!isObject(r)) fail(`${at}: not an object`);
  const extra = Object.keys(r).find((k) => !RELEASE_KEYS.includes(k));
  if (extra) fail(`${at}: unknown field ${extra}`);
  const { version, digest, channel, published_at, min_db_migration, notes } = r;
  const revoked = r.revoked ?? false;
  if (typeof version !== 'string' || !SEMVER.test(version)) fail(`${at}: bad version`);
  if (typeof digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(digest)) fail(`${at}: bad digest`);
  if (channel !== 'stable' && channel !== 'beta') fail(`${at}: bad channel`);
  if (typeof published_at !== 'string' || Number.isNaN(Date.parse(published_at))) fail(`${at}: bad published_at`);
  if (typeof min_db_migration !== 'string' || !/^\d{14}$/.test(min_db_migration)) fail(`${at}: bad min_db_migration`);
  if (typeof notes !== 'string' || notes.length > 500) fail(`${at}: bad notes`);
  if (typeof revoked !== 'boolean') fail(`${at}: bad revoked`);
  return { version, digest, channel, published_at, min_db_migration, notes, revoked };
}

/** releases/releases.json (the maintained list) -> the manifest exporters download. */
export function buildReleases(listFile: string, image: string, now: Date): ReleaseManifest {
  const name = image.toLowerCase();
  if (!IMAGE.test(name)) fail(`bad image ${image}`);
  const list: unknown = JSON.parse(readFileSync(listFile, 'utf8'));
  if (!isObject(list) || !Array.isArray(list.releases) || Object.keys(list).length !== 1) fail(`${listFile}: not a release list`);
  if (list.releases.length > 200) fail(`${listFile}: too many releases`);
  return {
    format: RELEASES_FORMAT,
    sequence: Math.floor(now.getTime() / 1000),
    published_at: now.toISOString(),
    expires_at: new Date(now.getTime() + SIGNED_TTL_DAYS * 86400_000).toISOString(),
    image: name,
    releases: list.releases.map(release),
  };
}

/** `<name>` (pretty JSON) and `<name>.sig` (base64 Ed25519 over the exact bytes). */
export function writeSigned(outDir: string, name: string, value: unknown, key: KeyObject): void {
  mkdirSync(outDir, { recursive: true });
  const body = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
  writeFileSync(join(outDir, name), body);
  writeFileSync(join(outDir, `${name}.sig`), `${sign(null, body, key).toString('base64')}\n`);
}

const ROOT = resolve(new URL('../../', import.meta.url).pathname);

export function signIndex(outDir: string, channel: 'stable' | 'beta', key: KeyObject, root = ROOT): PackIndex {
  const { index, files } = buildIndex(join(root, 'decoders'), channel, new Date());
  mkdirSync(outDir, { recursive: true });
  for (const [file, bytes] of files) writeFileSync(join(outDir, file), bytes);
  writeSigned(outDir, 'index.json', index, key);
  return index;
}

export function signReleases(outDir: string, image: string, key: KeyObject, root = ROOT): ReleaseManifest {
  const manifest = buildReleases(join(root, 'releases', 'releases.json'), image, new Date());
  writeSigned(outDir, 'releases.json', manifest, key);
  return manifest;
}

function main(argv: string[]): void {
  const [cmd, out, arg] = argv;
  if (cmd === 'index' && out) {
    const index = signIndex(out, arg === 'beta' ? 'beta' : 'stable', signingKey());
    console.log(`index.json: ${index.packs.length} pack(s), sequence ${index.sequence}, channel ${index.channel}`);
  } else if (cmd === 'releases' && out && arg) {
    const m = signReleases(out, arg, signingKey());
    console.log(`releases.json: ${m.releases.length} release(s), sequence ${m.sequence}, image ${m.image}`);
  } else {
    console.error('usage: node src/packs/sign.ts index <out dir> [stable|beta] | releases <out dir> <image>');
    process.exit(2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
}
