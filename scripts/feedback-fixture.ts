/**
 * Writes src/lib/feedback/fixtures/attestation.json: synthetic Android key attestation chains
 * (test root → intermediate → leaf with a KeyDescription extension), made with openssl, for the
 * feedback tests. Nothing here is a real device or a real Google certificate.
 *   bun scripts/feedback-fixture.ts
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFeedbackService } from '../src/lib/feedback/service';

const T = Date.UTC(2026, 11, 2, 0, 0, 0);
const SECRET = 'feedback-test-secret';
const PKG = 'org.pkuinfo.harness';
const DIGEST = 'aa'.repeat(32);
const OTHER_DIGEST = 'bb'.repeat(32);

// ── DER encoding ──
const len = (n: number) => (n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255]);
const tlv = (tag: number[], body: number[]) => [...tag, ...len(body.length), ...body];
const seq = (...items: number[][]) => tlv([0x30], items.flat());
const set = (...items: number[][]) => tlv([0x31], items.flat());
const int = (n: number) => tlv([0x02], n < 128 ? [n] : [0, n]);
const enm = (n: number) => tlv([0x0a], [n]);
const oct = (b: number[] | Buffer) => tlv([0x04], [...b]);
const bool = (v: boolean) => tlv([0x01], [v ? 0xff : 0]);
/** [tag] EXPLICIT, high-tag-number form for tags ≥ 31. */
const ctx = (tag: number, inner: number[]) => {
  const t = tag < 31 ? [0xa0 | tag] : [0xbf, ...(tag >= 128 ? [0x80 | (tag >> 7), tag & 127] : [tag])];
  return tlv(t, inner);
};

function keyDescription(o: { challenge: string; level: number; pkg: string; digest: string; boot: number }) {
  const appId = seq(set(seq(oct(Buffer.from(o.pkg)), int(1))), set(oct(Buffer.from(o.digest, 'hex'))));
  const software = seq(ctx(709, oct(appId)));
  const rootOfTrust = seq(oct(Buffer.alloc(32, 7)), bool(true), enm(o.boot), oct(Buffer.alloc(32, 9)));
  const hardware = seq(ctx(704, rootOfTrust));
  return Buffer.from(
    seq(int(300), enm(o.level), int(300), enm(o.level), oct(Buffer.from(o.challenge)), oct([]), software, hardware),
  );
}

const dir = mkdtempSync(join(tmpdir(), 'fbfix-'));
const ossl = (...args: string[]) => execFileSync('openssl', args, { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
const der = (pem: string) => readFileSync(join(dir, pem), 'utf8').replace(/-----[^-]+-----|\s/g, '');

ossl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'root.key');
ossl(
  'req',
  '-x509',
  '-new',
  '-key',
  'root.key',
  '-subj',
  '/CN=Test Attestation Root',
  '-days',
  '3650',
  '-out',
  'root.pem',
  '-addext',
  'basicConstraints=critical,CA:TRUE',
);
ossl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', 'int.key');
ossl('req', '-new', '-key', 'int.key', '-subj', '/CN=Test Attestation Intermediate', '-out', 'int.csr');
writeFileSync(join(dir, 'ca.ext'), 'basicConstraints=critical,CA:TRUE\n');
ossl(
  'x509',
  '-req',
  '-in',
  'int.csr',
  '-CA',
  'root.pem',
  '-CAkey',
  'root.key',
  '-CAcreateserial',
  '-days',
  '3650',
  '-extfile',
  'ca.ext',
  '-out',
  'int.pem',
);

const service = createFeedbackService({
  dir: join(dir, 'data'),
  secret: Buffer.from(SECRET),
  packageName: PKG,
  certDigests: [DIGEST],
  roots: [],
  allowSoftware: false,
  revoked: async () => new Set(),
  now: () => T,
});

function leaf(name: string, o: { level: number; pkg?: string; digest?: string; boot?: number }) {
  const { challenge } = service.issue('register', `fixture-${name}`);
  const kd = keyDescription({
    challenge,
    level: o.level,
    pkg: o.pkg ?? PKG,
    digest: o.digest ?? DIGEST,
    boot: o.boot ?? 0,
  });
  ossl('ecparam', '-name', 'prime256v1', '-genkey', '-noout', '-out', `${name}.key`);
  ossl('pkcs8', '-topk8', '-nocrypt', '-in', `${name}.key`, '-out', `${name}.pk8`);
  ossl('req', '-new', '-key', `${name}.key`, '-subj', '/CN=Android Keystore Key', '-out', `${name}.csr`);
  writeFileSync(join(dir, `${name}.ext`), `1.3.6.1.4.1.11129.2.1.17=DER:${kd.toString('hex')}\n`);
  ossl(
    'x509',
    '-req',
    '-in',
    `${name}.csr`,
    '-CA',
    'int.pem',
    '-CAkey',
    'int.key',
    '-CAcreateserial',
    '-days',
    '3650',
    '-extfile',
    `${name}.ext`,
    '-out',
    `${name}.pem`,
  );
  return {
    challenge,
    chain: [der(`${name}.pem`), der('int.pem'), der('root.pem')],
    privateKey: readFileSync(join(dir, `${name}.pk8`), 'utf8'),
  };
}

const fixture = {
  note: 'Synthetic chains from scripts/feedback-fixture.ts; not real devices or Google certificates.',
  now: T,
  secret: SECRET,
  packageName: PKG,
  digest: DIGEST,
  root: readFileSync(join(dir, 'root.pem'), 'utf8'),
  tee: leaf('tee', { level: 1 }),
  strongbox: leaf('strongbox', { level: 2 }),
  software: leaf('software', { level: 0 }),
  wrongApp: leaf('wrongapp', { level: 1, pkg: 'com.example.fake' }),
  wrongKey: leaf('wrongkey', { level: 1, digest: OTHER_DIGEST }),
  unlockedBoot: leaf('unlocked', { level: 1, boot: 2 }),
};
writeFileSync(
  join(import.meta.dir, '../src/lib/feedback/fixtures/attestation.json'),
  `${JSON.stringify(fixture, null, 2)}\n`,
);
console.log('wrote fixtures/attestation.json');
