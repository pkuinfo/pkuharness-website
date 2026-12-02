import { z } from 'zod';
import { clientIp, errorResponse, feedback, jsonBody } from '@/lib/feedback';
import { FeedbackError } from '@/lib/feedback/service';

const body = z.object({ purpose: z.enum(['register', 'submit']) }).strict();

/** A single-use challenge for registering a device or sending one feedback (5 minutes). */
export async function POST(req: Request) {
  try {
    const parsed = body.safeParse(await jsonBody(req, 200));
    if (!parsed.success)
      throw new FeedbackError(400, 'invalid-input', 'Expected { "purpose": "register" | "submit" }.');
    return Response.json(feedback().issue(parsed.data.purpose, clientIp(req)), {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (e) {
    return errorResponse(e);
  }
}
