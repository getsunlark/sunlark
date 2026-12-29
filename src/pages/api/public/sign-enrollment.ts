import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { getWorkerEnv } from '@/lib/cf-env';
import { enrollmentEnvelopes } from '@/db/schema';
import { ParentSignatureInputSchema, sha256Hex } from '@/lib/enrollment-esign';
import { completeParentEnrollmentSignature } from '@/lib/enrollment-workflow';

const RemoteSignSchema = z
  .object({
    token: z.string().min(16).max(256),
    emergencyTransportAuthorized: z.boolean(),
    emergencyTransportDeclinedAction: z.string().max(1000).optional(),
    parentSignature: ParentSignatureInputSchema,
  })
  .superRefine((val, ctx) => {
    if (
      val.emergencyTransportAuthorized === false &&
      (!val.emergencyTransportDeclinedAction || val.emergencyTransportDeclinedAction.trim().length < 3)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['emergencyTransportDeclinedAction'],
        message: 'Please provide alternative emergency action instructions when declining emergency transportation.',
      });
    }
  });

export const POST: APIRoute = async ({ request, locals }) => {
  try {
    const parsed = RemoteSignSchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json(
        { error: parsed.error.issues[0]?.message || 'Please complete all required signature fields.' },
        { status: 400 }
      );
    }

    const d = parsed.data;
    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const tokenHash = await sha256Hex(d.token);
    const now = new Date().toISOString();

    const [envelope] = await db
      .select()
      .from(enrollmentEnvelopes)
      .where(eq(enrollmentEnvelopes.parentSignTokenHash, tokenHash))
      .limit(1);

    if (!envelope || envelope.status !== 'awaiting_parent') {
      return Response.json(
        { error: 'This e-signature link is invalid or has already been signed.' },
        { status: 400 }
      );
    }

    if (envelope.parentSignTokenExpiresAt && envelope.parentSignTokenExpiresAt < now) {
      return Response.json(
        { error: 'This e-signature link has expired. Please ask the center administrator to send a fresh link.' },
        { status: 400 }
      );
    }

    const result = await completeParentEnrollmentSignature({
      db,
      env,
      request,
      envelope,
      emergencyTransportAuthorized: d.emergencyTransportAuthorized,
      emergencyTransportDeclinedAction: d.emergencyTransportDeclinedAction,
      parentSignature: d.parentSignature,
    });

    if (!result.ok) {
      return Response.json({ error: result.error }, { status: result.status });
    }

    return Response.json({
      ok: true,
      childId: result.childId,
      envelopeId: result.envelopeId,
      documentHashSha256: result.documentHashSha256,
    });
  } catch (err) {
    console.error('Remote enrollment sign error:', err);
    return Response.json({ error: 'Unable to record e-signature.' }, { status: 500 });
  }
};
