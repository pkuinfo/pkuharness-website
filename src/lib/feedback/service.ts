import { createHash, createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { createRateLimiter } from '@/lib/marketplace/rate-limit';
import { AttestationError, deviceIdOf, type SecurityLevel, verifyAttestation } from './attestation';

/**
 * Feedback from the PKU harness app (protocol: content/docs/feedback, docs/FEEDBACK.md in the app).
 *
 * 1. POST /api/feedback/challenge { purpose } → a single-use challenge (HMAC-signed, 5 minutes).
 * 2. Once per install, POST /api/feedback/register { challenge, chain }: an Android key attestation
 *    chain for a keystore key generated with that challenge. It must lead to Google's root, name our
 *    package and our release signing certificate, and be hardware-backed. The key becomes the device.
 * 3. POST /api/feedback { deviceId, challenge, payload, sig }: payload is the feedback JSON as a
 *    string, sig = ECDSA-SHA256 by the device key over "pkuharness-feedback-v1\n<challenge>\n<payload>".
 * Limits per device, per IP and in total; duplicates and banned devices are refused. Data is
 * append-only JSONL in FEEDBACK_DIR.
 */

export const SIGN_PREFIX = 'pkuharness-feedback-v1';
const CHALLENGE_TTL_MS = 5 * 60_000;
const DAY = 24 * 60 * 60_000;
export const MAX_BODY = 16_000;

export const payloadSchema = z
  .object({
    category: z.enum(['bug', 'idea', 'question', 'other']),
    message: z.string().trim().min(2).max(4000),
    contact: z.string().trim().max(200).optional(),
    app: z
      .object({
        version: z.string().max(40),
        runtime: z.string().max(80).optional(),
        update: z.string().max(80).optional(),
      })
      .strict(),
    device: z
      .object({ model: z.string().max(80).optional(), os: z.string().max(40).optional() })
      .strict()
      .optional(),
    locale: z.string().max(20).optional(),
  })
  .strict();
export type FeedbackPayload = z.infer<typeof payloadSchema>;

export type FeedbackConfig = {
  dir: string;
  secret: Buffer;
  packageName: string;
  certDigests: string[];
  roots: string[];
  allowSoftware: boolean;
  revoked: () => Promise<Set<string>>;
  now?: () => number;
};

type Device = { id: string; key: string; level: SecurityLevel; at: number; ip: string };
type Stored = {
  id: string;
  at: number;
  device: string;
  ip: string;
  level: SecurityLevel;
  hash: string;
  payload: FeedbackPayload;
};

export class FeedbackError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

const b64u = (b: Buffer) => b.toString('base64url');

export function createFeedbackService(cfg: FeedbackConfig) {
  const now = cfg.now ?? Date.now;
  mkdirSync(cfg.dir, { recursive: true });
  const devicesFile = join(cfg.dir, 'devices.jsonl');
  const feedbackFile = join(cfg.dir, 'feedback.jsonl');
  const bannedFile = join(cfg.dir, 'banned.txt');

  const devices = new Map<string, Device>();
  const sentByDevice = new Map<string, { at: number; hash: string }[]>();
  const readJsonl = <T>(file: string): T[] =>
    existsSync(file)
      ? readFileSync(file, 'utf8')
          .split('\n')
          .flatMap((l) => {
            try {
              return l ? [JSON.parse(l) as T] : [];
            } catch {
              return [];
            }
          })
      : [];
  for (const d of readJsonl<Device>(devicesFile)) devices.set(d.id, d);
  for (const f of readJsonl<Stored>(feedbackFile)) {
    if (now() - f.at < DAY)
      sentByDevice.set(f.device, [...(sentByDevice.get(f.device) ?? []), { at: f.at, hash: f.hash }]);
  }
  const banned = () =>
    new Set(existsSync(bannedFile) ? readFileSync(bannedFile, 'utf8').split(/\s+/).filter(Boolean) : []);

  const limits = {
    challenge: createRateLimiter({ limit: 30, windowMs: 10 * 60_000 }),
    registerIp: createRateLimiter({ limit: 5, windowMs: DAY }),
    registerAll: createRateLimiter({ limit: 300, windowMs: DAY }),
    deviceBurst: createRateLimiter({ limit: 3, windowMs: 10 * 60_000 }),
    deviceDay: createRateLimiter({ limit: 10, windowMs: DAY }),
    ipDay: createRateLimiter({ limit: 30, windowMs: DAY }),
    all: createRateLimiter({ limit: 2000, windowMs: DAY }),
  };
  const limit = (l: ReturnType<typeof createRateLimiter>, key: string, what: string) => {
    const r = l(key, now());
    if (!r.ok)
      throw new FeedbackError(429, 'rate-limited', `Too many ${what}. Try again in ${r.retryAfter}s.`, r.retryAfter);
  };

  // ── challenges: stateless HMAC, single use ──
  const used = new Map<string, number>();
  const mac = (purpose: string, body: string) =>
    b64u(createHmac('sha256', cfg.secret).update(`${purpose}.${body}`).digest());
  function issue(purpose: 'register' | 'submit', ip: string) {
    limit(limits.challenge, ip, 'requests');
    const body = `${now().toString(36)}.${b64u(randomBytes(16))}`;
    return { challenge: `${body}.${mac(purpose, body)}`, expiresAt: now() + CHALLENGE_TTL_MS };
  }
  function redeem(purpose: 'register' | 'submit', challenge: string) {
    const parts = challenge.split('.');
    if (parts.length !== 3) throw new FeedbackError(400, 'bad-challenge', 'Malformed challenge.');
    const body = `${parts[0]}.${parts[1]}`;
    const want = Buffer.from(mac(purpose, body));
    const got = Buffer.from(parts[2]);
    if (want.length !== got.length || !timingSafeEqual(want, got))
      throw new FeedbackError(400, 'bad-challenge', 'Unknown challenge.');
    const at = Number.parseInt(parts[0], 36);
    if (!(now() - at < CHALLENGE_TTL_MS && at <= now() + 5_000))
      throw new FeedbackError(400, 'bad-challenge', 'Challenge expired.');
    for (const [c, exp] of used) if (exp < now()) used.delete(c);
    if (used.has(challenge)) throw new FeedbackError(400, 'bad-challenge', 'Challenge already used.');
    used.set(challenge, at + CHALLENGE_TTL_MS);
  }
  // A salted hash, so the files never hold raw IP addresses.
  const ipTag = (ip: string) => createHmac('sha256', cfg.secret).update(`ip.${ip}`).digest('base64url').slice(0, 16);

  async function register(input: { challenge: string; chain: string[] }, ip: string) {
    limit(limits.registerIp, ip, 'registrations from this network');
    limit(limits.registerAll, 'all', 'registrations');
    redeem('register', input.challenge);
    let attested: ReturnType<typeof verifyAttestation>;
    try {
      attested = verifyAttestation(input.chain, {
        challenge: Buffer.from(input.challenge, 'utf8'),
        packageName: cfg.packageName,
        certDigests: cfg.certDigests,
        roots: cfg.roots,
        revoked: await cfg.revoked(),
        allowSoftware: cfg.allowSoftware,
      });
    } catch (e) {
      if (e instanceof AttestationError) throw new FeedbackError(403, 'not-attested', e.message);
      throw e;
    }
    const id = deviceIdOf(attested.publicKey);
    if (banned().has(id)) throw new FeedbackError(403, 'banned', 'This device may not send feedback.');
    if (!devices.has(id)) {
      const d: Device = {
        id,
        key: b64u(Buffer.from(attested.publicKey)),
        level: attested.securityLevel,
        at: now(),
        ip: ipTag(ip),
      };
      devices.set(id, d);
      appendFileSync(devicesFile, `${JSON.stringify(d)}\n`);
    }
    return { deviceId: id };
  }

  function submit(input: { deviceId: string; challenge: string; payload: string; sig: string }, ip: string) {
    const device = devices.get(input.deviceId);
    if (!device) throw new FeedbackError(401, 'unknown-device', 'Register this device first.');
    if (banned().has(device.id)) throw new FeedbackError(403, 'banned', 'This device may not send feedback.');
    redeem('submit', input.challenge);
    const key = createPublicKey({ key: Buffer.from(device.key, 'base64url'), format: 'der', type: 'spki' });
    const signed = Buffer.from(`${SIGN_PREFIX}\n${input.challenge}\n${input.payload}`, 'utf8');
    let ok = false;
    try {
      ok = verify('sha256', signed, key, Buffer.from(input.sig, 'base64'));
    } catch {
      ok = false;
    }
    if (!ok) throw new FeedbackError(401, 'bad-signature', 'Signature does not match this device.');
    let payload: FeedbackPayload;
    try {
      payload = payloadSchema.parse(JSON.parse(input.payload));
    } catch {
      throw new FeedbackError(400, 'invalid-input', 'Feedback does not match the expected fields.');
    }
    const hash = createHash('sha256').update(payload.message.replace(/\s+/g, ' ').toLowerCase()).digest('base64url');
    const recent = (sentByDevice.get(device.id) ?? []).filter((s) => now() - s.at < DAY);
    if (recent.some((s) => s.hash === hash))
      throw new FeedbackError(409, 'duplicate', 'This feedback was already received.');
    // Counted from the stored history too, so a restart doesn't reset a device's daily allowance.
    if (recent.length >= 10)
      throw new FeedbackError(429, 'rate-limited', 'Daily feedback limit reached for this device.', 3600);
    limit(limits.deviceBurst, device.id, 'messages from this device');
    limit(limits.deviceDay, device.id, 'messages from this device today');
    limit(limits.ipDay, ip, 'messages from this network today');
    limit(limits.all, 'all', 'messages today');
    const stored: Stored = {
      id: b64u(randomBytes(9)),
      at: now(),
      device: device.id,
      ip: ipTag(ip),
      level: device.level,
      hash,
      payload,
    };
    appendFileSync(feedbackFile, `${JSON.stringify(stored)}\n`);
    sentByDevice.set(device.id, [...recent, { at: stored.at, hash }]);
    return { id: stored.id, receivedAt: stored.at };
  }

  function list(since = 0, max = 200) {
    return readJsonl<Stored>(feedbackFile)
      .filter((f) => f.at > since)
      .slice(-max)
      .reverse()
      .map(({ hash: _hash, ...f }) => f);
  }

  return { issue, register, submit, list };
}

export type FeedbackService = ReturnType<typeof createFeedbackService>;
