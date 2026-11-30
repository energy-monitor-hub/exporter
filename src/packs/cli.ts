/**
 * Decoder packs, maintainer side (issue #43). Not used by a running exporter.
 *
 *   npm run packs -- check                         validate every decoders/**\/*.json
 *   npm run packs -- proto <pack.json> <file.proto>  embed the .proto as the pack's JSON descriptor
 *   npm run packs -- index <out dir> [stable|beta]   copy packs, write index.json, sign it (CI)
 *   npm run packs -- releases <out dir> <image>      sign releases/releases.json for exporters (CI, #44)
 *   npm run packs -- release-check                 releases/releases.json is valid; deploy/ pins its newest stable release
 *   npm run packs -- verify-signed <dir> <image>   check <dir>/decoders and <dir>/releases as an exporter would (CI, before publishing)
 *   npm run packs -- keygen                        new Ed25519 key pair (once, by the operator)
 *
 * Signing reads the private key from DECODER_SIGNING_KEY (PKCS#8 PEM, or its base64 DER).
 * `index` and `releases` validate with the full schemas, then sign with sign.ts. CI signs with
 * sign.ts alone (`node src/packs/sign.ts`), in a job that installs nothing (src/packs/sign.ts).
 */
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { protoDescriptor } from './descriptor.js';
import { DEFAULT_IMAGE_SOURCE } from '../destinations.js';
import { compareVersions, releaseListSchema, releaseManifestSchema } from '../update/schema.js';
import { packFiles as listPacks, signIndex, signingKey, signReleases } from './sign.js';
import { parsePack, publicKeys, verifyIndex, verifyPack, verifySignature } from './verify.js';

const ROOT = new URL('../../', import.meta.url).pathname;
const DECODERS = join(ROOT, 'decoders');

const packFiles = () => listPacks(DECODERS);

function check(): void {
  const ids = new Set<string>();
  for (const f of packFiles()) {
    const pack = parsePack(readFileSync(f));
    if (ids.has(pack.id)) throw new Error(`${f}: duplicate id ${pack.id}`);
    ids.add(pack.id);
    console.log(`ok ${relative(ROOT, f)} (${pack.id} v${pack.version})`);
  }
}

function embedProto(packFile: string, protoFile: string): void {
  const pack = JSON.parse(readFileSync(packFile, 'utf8')) as Record<string, unknown>;
  pack.proto = protoDescriptor(protoFile);
  writeFileSync(packFile, `${JSON.stringify(pack, null, 2)}\n`);
  parsePack(readFileSync(packFile));
  console.log(`embedded ${relative(ROOT, protoFile)} into ${relative(ROOT, packFile)}`);
}

/** Validated with the full pack schema first, then built and signed by sign.ts (what CI runs, without npm). */
function buildIndex(outDir: string, channel: 'stable' | 'beta'): void {
  const key = signingKey();
  check();
  const index = signIndex(outDir, channel, key, ROOT);
  console.log(`index.json: ${index.packs.length} pack(s), sequence ${index.sequence}, channel ${channel}`);
}

/** releases/releases.json -> signed releases.json (+ .sig) for the exporters' update check. */
function buildReleases(outDir: string, image: string): void {
  const key = signingKey();
  releaseListSchema.parse(JSON.parse(readFileSync(join(ROOT, 'releases', 'releases.json'), 'utf8')));
  const m = releaseManifestSchema.parse(signReleases(outDir, image, key, ROOT));
  console.log(`releases.json: ${m.releases.length} release(s), sequence ${m.sequence}`);
}

/** The compose files whose default image is the newest stable release (release.yml moves the pin). */
const PINNED_FILES = ['deploy/compose.yaml', 'deploy/docker-compose.yml'];

/**
 * releases/releases.json is valid, and every compose file starts the release new installs should
 * get: the newest stable one that is not revoked (while none is stable yet: any one not revoked).
 */
function releaseCheck(): void {
  const list = releaseListSchema.parse(JSON.parse(readFileSync(join(ROOT, 'releases', 'releases.json'), 'utf8')));
  const live = list.releases.filter((r) => !r.revoked).sort((a, b) => compareVersions(b.version, a.version));
  const stable = live.find((r) => r.channel === 'stable');
  const allowed = (stable ? [stable] : live).map((r) => `${DEFAULT_IMAGE_SOURCE.image}:v${r.version}@${r.digest}`);
  if (allowed.length === 0) throw new Error('releases/releases.json: no release that is not revoked');
  const pins = new Set<string>();
  for (const f of PINNED_FILES) {
    const text = readFileSync(join(ROOT, f), 'utf8');
    const found = [...text.matchAll(/ghcr\.io\/[a-z0-9._/-]+:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}/g)].map((m) => m[0]);
    const bad = found.find((p) => !allowed.includes(p));
    if (found.length === 0 || bad) {
      throw new Error(`${f}: the default image must be ${stable ? allowed[0] : 'a release that is not revoked'} (found ${bad ?? 'none'})`);
    }
    found.forEach((p) => pins.add(p));
  }
  if (pins.size > 1) throw new Error(`deploy/ pins different images: ${[...pins].join(', ')}`);
  console.log(`ok releases/releases.json (${list.releases.length} release(s)); deploy/ pins ${[...pins][0] ?? ''}`);
}

/**
 * The signed files as exporters will check them: signatures against the compiled-in keys (plus
 * DECODER_PUBLIC_KEYS), schemas, pack hashes, and that the release list names `image`. Runs where
 * the key is not, before the files are published.
 */
function verifySigned(dir: string, image: string): void {
  const keys = publicKeys((process.env.DECODER_PUBLIC_KEYS ?? '').split(',').map((k) => k.trim()).filter(Boolean));
  const read = (f: string) => readFileSync(join(dir, f));
  const index = verifyIndex(read('decoders/index.json'), read('decoders/index.json.sig').toString('utf8'), keys);
  for (const e of index.packs) verifyPack(read(`decoders/${e.file}`), e);
  const body = read('releases/releases.json');
  verifySignature(body, read('releases/releases.json.sig').toString('utf8'), keys, 'release list');
  const m = releaseManifestSchema.parse(JSON.parse(body.toString('utf8')));
  if (m.image !== image.toLowerCase()) throw new Error(`the release list is for ${m.image}, not ${image}`);
  console.log(`ok signed index (${index.packs.length} pack(s)) and release list (${m.releases.length} release(s), ${m.image})`);
}

function keygen(): void {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  console.log('Public key (add to TRUSTED_KEYS in src/packs/verify.ts, or DECODER_PUBLIC_KEYS):');
  console.log(publicKey.export({ format: 'der', type: 'spki' }).toString('base64'));
  console.log('\nPrivate key (store ONLY as the DECODER_SIGNING_KEY secret of the GitHub environment, then clear this terminal):');
  console.log(privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64'));
}

const [cmd, ...args] = process.argv.slice(2);
try {
  if (cmd === 'check') check();
  else if (cmd === 'proto' && args[0] && args[1]) embedProto(args[0], args[1]);
  else if (cmd === 'index' && args[0]) buildIndex(args[0], args[1] === 'beta' ? 'beta' : 'stable');
  else if (cmd === 'releases' && args[0] && args[1]) buildReleases(args[0], args[1]);
  else if (cmd === 'release-check') releaseCheck();
  else if (cmd === 'verify-signed' && args[0] && args[1]) verifySigned(args[0], args[1]);
  else if (cmd === 'keygen') keygen();
  else {
    console.error('usage: npm run packs -- check | proto <pack.json> <file.proto> | index <out dir> [stable|beta] | releases <out dir> <image> | release-check | verify-signed <dir> <image> | keygen');
    process.exitCode = 2;
  }
} catch (err) {
  console.error((err as Error).message);
  process.exitCode = 1;
}
