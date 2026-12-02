import { createHash, X509Certificate } from 'node:crypto';
import { children, explicit, int, octets, readAll, readOne } from './der';

/**
 * Android key attestation (https://source.android.com/docs/security/features/keystore/attestation):
 * the app generates a key in the phone's keystore with our challenge, and the keystore issues a
 * certificate chain up to Google's attestation root that names the app (package + signing
 * certificate digest). A chain that verifies proves the key lives on a real device and belongs to
 * an install of our release-signed app; an open-source rebuild or a script cannot produce one.
 */

const KEY_DESCRIPTION_OID = '1.3.6.1.4.1.11129.2.1.17';
const TAG_ROOT_OF_TRUST = 704;
const TAG_APPLICATION_ID = 709;

export type SecurityLevel = 'software' | 'tee' | 'strongbox';
const LEVELS: SecurityLevel[] = ['software', 'tee', 'strongbox'];

export type Attested = {
  /** SPKI DER of the attested key: the device's feedback key. */
  publicKey: Uint8Array;
  securityLevel: SecurityLevel;
  packages: string[];
  /** SHA-256 digests (hex) of the app's signing certificates. */
  signatureDigests: string[];
  /** verifiedBootState: 0 verified, 1 self-signed, 2 unverified, 3 failed; null if absent. */
  bootState: number | null;
};

export type VerifyOptions = {
  challenge: Uint8Array;
  packageName: string;
  /** Accepted signing-certificate SHA-256 digests (hex, any case, colons allowed). */
  certDigests: string[];
  /** Trusted roots (PEM). Matched by public key, so a re-issued root with the same key counts. */
  roots: string[];
  /** Serial numbers (lowercase hex) Google revoked. */
  revoked?: Set<string>;
  /** Accept software-backed keys (emulators). Testing only. */
  allowSoftware?: boolean;
  now?: Date;
};

export class AttestationError extends Error {}

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const normDigest = (d: string) => d.replace(/[^0-9a-f]/gi, '').toLowerCase();
const spki = (c: X509Certificate) => c.publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
const serial = (c: X509Certificate) => c.serialNumber.toLowerCase().replace(/^0+(?=.)/, '');

/** Find the KeyDescription extension's OCTET STRING contents in a DER certificate. */
export function keyDescriptionOf(certDer: Uint8Array): Uint8Array | null {
  const oid = encodeOid(KEY_DESCRIPTION_OID);
  const [cert] = readOne(certDer);
  const tbs = children(cert)[0];
  const parts = children(tbs);
  const extsWrapper = parts.find((n) => n.cls === 2 && n.tag === 3);
  if (!extsWrapper) return null;
  for (const ext of children(readOne(extsWrapper.value)[0])) {
    const fields = children(ext);
    if (fields[0]?.tag === 6 && Buffer.from(fields[0].value).equals(oid)) return octets(fields[fields.length - 1]);
  }
  return null;
}

function encodeOid(oid: string): Buffer {
  const [a, b, ...rest] = oid.split('.').map(Number);
  const out = [a * 40 + b];
  for (const n of rest) {
    const bytes = [n & 0x7f];
    for (let v = n >> 7; v > 0; v >>= 7) bytes.unshift((v & 0x7f) | 0x80);
    out.push(...bytes);
  }
  return Buffer.from(out);
}

export type KeyDescription = {
  attestationSecurityLevel: SecurityLevel;
  keyMintSecurityLevel: SecurityLevel;
  challenge: Uint8Array;
  packages: string[];
  signatureDigests: string[];
  bootState: number | null;
};

export function parseKeyDescription(der: Uint8Array): KeyDescription {
  const seq = children(readOne(der)[0]);
  if (seq.length < 8) throw new AttestationError('attestation: short KeyDescription');
  const level = (n: number) => {
    const l = LEVELS[n];
    if (!l) throw new AttestationError(`attestation: unknown security level ${n}`);
    return l;
  };
  const softwareEnforced = children(seq[6]);
  const hardwareEnforced = children(seq[7]);
  let packages: string[] = [];
  let signatureDigests: string[] = [];
  const appId = explicit(softwareEnforced, TAG_APPLICATION_ID) ?? explicit(hardwareEnforced, TAG_APPLICATION_ID);
  if (appId) {
    const [infos, digests] = children(readOne(octets(appId))[0]);
    packages = children(infos).map((p) => Buffer.from(octets(children(p)[0])).toString('utf8'));
    signatureDigests = children(digests).map((d) => hex(octets(d)));
  }
  const rot = explicit(hardwareEnforced, TAG_ROOT_OF_TRUST);
  const bootState = rot ? int(children(rot)[2]) : null;
  return {
    attestationSecurityLevel: level(int(seq[1])),
    keyMintSecurityLevel: level(int(seq[3])),
    challenge: octets(seq[4]),
    packages,
    signatureDigests,
    bootState,
  };
}

/** Verify a chain (leaf first, base64 DER) and return what it attests. Throws AttestationError. */
export function verifyAttestation(chainB64: string[], o: VerifyOptions): Attested {
  if (chainB64.length < 2 || chainB64.length > 8) throw new AttestationError('attestation: bad chain length');
  let certs: X509Certificate[];
  let ders: Buffer[];
  try {
    ders = chainB64.map((c) => Buffer.from(c, 'base64'));
    certs = ders.map((d) => new X509Certificate(d));
  } catch {
    throw new AttestationError('attestation: unreadable certificate');
  }
  const now = o.now ?? new Date();
  for (let i = 0; i < certs.length - 1; i++) {
    if (!certs[i].verify(certs[i + 1].publicKey))
      throw new AttestationError(`attestation: certificate ${i} not signed by ${i + 1}`);
  }
  // The leaf's validity is often a placeholder (1970–2048); check the issuing certificates only.
  for (const c of certs.slice(1)) {
    if (now < new Date(c.validFrom) || now > new Date(c.validTo))
      throw new AttestationError('attestation: expired certificate in chain');
  }
  const top = certs[certs.length - 1];
  if (!top.verify(top.publicKey)) throw new AttestationError('attestation: root not self-signed');
  const trusted = o.roots.map((pem) => spki(new X509Certificate(pem)));
  const isTrusted = trusted.some((k) => k.equals(spki(top)));
  if (o.revoked)
    for (const c of certs) if (o.revoked.has(serial(c))) throw new AttestationError('attestation: revoked certificate');

  const ext = keyDescriptionOf(ders[0]);
  if (!ext) throw new AttestationError('attestation: no key description');
  const kd = parseKeyDescription(ext);
  if (!Buffer.from(kd.challenge).equals(Buffer.from(o.challenge)))
    throw new AttestationError('attestation: challenge mismatch');
  const hardware = kd.attestationSecurityLevel !== 'software' && kd.keyMintSecurityLevel !== 'software';
  if (!(isTrusted && hardware) && !o.allowSoftware)
    throw new AttestationError(isTrusted ? 'attestation: not hardware-backed' : 'attestation: untrusted root');
  if (!kd.packages.includes(o.packageName)) throw new AttestationError('attestation: wrong app');
  const accepted = new Set(o.certDigests.map(normDigest));
  if (!kd.signatureDigests.some((d) => accepted.has(d)))
    throw new AttestationError('attestation: not signed with the release key');
  if (hardware && kd.bootState !== null && kd.bootState !== 0)
    throw new AttestationError('attestation: unverified boot');
  return {
    publicKey: new Uint8Array(spki(certs[0])),
    securityLevel: kd.keyMintSecurityLevel,
    packages: kd.packages,
    signatureDigests: kd.signatureDigests,
    bootState: kd.bootState,
  };
}

/** Stable id of a device key: base64url(sha256(SPKI)), 43 characters. */
export const deviceIdOf = (publicKey: Uint8Array) => createHash('sha256').update(publicKey).digest('base64url');

export const _internal = { readAll, encodeOid };
