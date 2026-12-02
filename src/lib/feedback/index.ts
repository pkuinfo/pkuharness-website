import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { GOOGLE_ATTESTATION_ROOTS } from './google-roots';
import { createFeedbackService, FeedbackError, type FeedbackService } from './service';

/** The release key that signs every PKU harness APK (apksigner --print-certs). Public. */
export const RELEASE_CERT_SHA256 = '185c94c814cfd5705cb962e7227f860838d7ddd8ab7ac5c283ce8532681f5cd9';
const STATUS_URL = 'https://android.googleapis.com/attestation/status';

let revokedCache: { at: number; serials: Set<string> } | null = null;
/** Google's revocation list for attestation certificates; refreshed twice a day, stale copy on failure. */
async function revoked(): Promise<Set<string>> {
  if (revokedCache && Date.now() - revokedCache.at < 12 * 3_600_000) return revokedCache.serials;
  try {
    const res = await fetch(STATUS_URL, { signal: AbortSignal.timeout(8000), cache: 'no-store' });
    const json = (await res.json()) as { entries?: Record<string, { status?: string }> };
    const serials = new Set(
      Object.entries(json.entries ?? {})
        .filter(([, v]) => v.status === 'REVOKED')
        .map(([k]) => k.toLowerCase().replace(/^0+(?=.)/, '')),
    );
    revokedCache = { at: Date.now(), serials };
  } catch {
    revokedCache = { at: Date.now() - 11 * 3_600_000, serials: revokedCache?.serials ?? new Set() };
  }
  return revokedCache.serials;
}

let service: FeedbackService | null = null;
export function feedback(): FeedbackService {
  service ??= createFeedbackService({
    dir: process.env.FEEDBACK_DIR || join(process.cwd(), '.data', 'feedback'),
    // Without a configured secret, challenges simply stop working across restarts.
    secret: process.env.FEEDBACK_SECRET ? Buffer.from(process.env.FEEDBACK_SECRET, 'utf8') : randomBytes(32),
    packageName: 'org.pkuinfo.harness',
    certDigests: [RELEASE_CERT_SHA256, ...(process.env.FEEDBACK_EXTRA_CERTS?.split(',') ?? [])].filter(Boolean),
    roots: GOOGLE_ATTESTATION_ROOTS,
    allowSoftware: process.env.FEEDBACK_ALLOW_SOFTWARE === '1',
    revoked,
  });
  return service;
}

export function clientIp(req: Request) {
  const fwd = req.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  return req.headers.get('cf-connecting-ip') || fwd || req.headers.get('x-real-ip') || 'unknown';
}

export const errorResponse = (e: unknown) => {
  if (e instanceof FeedbackError)
    return Response.json(
      { error: { code: e.code, message: e.message } },
      { status: e.status, headers: e.retryAfter ? { 'Retry-After': String(e.retryAfter) } : undefined },
    );
  console.error('feedback', e);
  return Response.json({ error: { code: 'internal', message: 'Something went wrong.' } }, { status: 500 });
};

/** Parse a small JSON body; refuses non-JSON and anything over the size limit. */
export async function jsonBody(req: Request, max: number): Promise<unknown> {
  if (!req.headers.get('content-type')?.includes('application/json'))
    throw new FeedbackError(415, 'unsupported', 'Send JSON.');
  const raw = await req.text();
  if (raw.length > max) throw new FeedbackError(413, 'too-large', 'Request too large.');
  try {
    return JSON.parse(raw);
  } catch {
    throw new FeedbackError(400, 'invalid-input', 'Invalid JSON.');
  }
}
