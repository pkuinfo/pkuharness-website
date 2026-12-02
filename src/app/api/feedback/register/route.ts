import { z } from 'zod';
import { clientIp, errorResponse, feedback, jsonBody } from '@/lib/feedback';
import { FeedbackError } from '@/lib/feedback/service';

const body = z.object({ challenge: z.string().max(200), chain: z.array(z.string().max(8000)).min(2).max(8) }).strict();

/** Register this install's attested keystore key (Android key attestation chain, leaf first, base64 DER). */
export async function POST(req: Request) {
  try {
    const parsed = body.safeParse(await jsonBody(req, 40_000));
    if (!parsed.success) throw new FeedbackError(400, 'invalid-input', 'Expected { challenge, chain }.');
    return Response.json(await feedback().register(parsed.data, clientIp(req)), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (e) {
    return errorResponse(e);
  }
}
