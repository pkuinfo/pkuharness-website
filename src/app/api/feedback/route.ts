import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { clientIp, errorResponse, feedback, jsonBody } from '@/lib/feedback';
import { FeedbackError, MAX_BODY } from '@/lib/feedback/service';

const body = z
  .object({
    deviceId: z.string().length(43),
    challenge: z.string().max(200),
    payload: z.string().max(MAX_BODY),
    sig: z.string().max(200),
  })
  .strict();

/** Send one feedback, signed by a registered device. */
export async function POST(req: Request) {
  try {
    const parsed = body.safeParse(await jsonBody(req, MAX_BODY + 1000));
    if (!parsed.success)
      throw new FeedbackError(400, 'invalid-input', 'Expected { deviceId, challenge, payload, sig }.');
    return Response.json(feedback().submit(parsed.data, clientIp(req)), { status: 201 });
  } catch (e) {
    return errorResponse(e);
  }
}

/** Read received feedback: maintainers only (Authorization: Bearer FEEDBACK_ADMIN_TOKEN). */
export async function GET(req: Request) {
  const token = process.env.FEEDBACK_ADMIN_TOKEN;
  const given = Buffer.from(req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ?? '');
  if (!token || given.length !== Buffer.byteLength(token) || !timingSafeEqual(given, Buffer.from(token)))
    return Response.json({ error: { code: 'unauthorized', message: 'Maintainers only.' } }, { status: 401 });
  const url = new URL(req.url);
  const since = Number(url.searchParams.get('since') ?? 0) || 0;
  const limit = Math.min(500, Number(url.searchParams.get('limit') ?? 200) || 200);
  return Response.json({ feedback: feedback().list(since, limit) }, { headers: { 'Cache-Control': 'no-store' } });
}
