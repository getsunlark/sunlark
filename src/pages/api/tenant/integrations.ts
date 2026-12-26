import type { APIRoute } from 'astro';
import { z } from 'zod';
import { getDb } from '@/db';
import { getWorkerEnv } from '@/lib/cf-env';
import {
  getTenantIntegrationStatus,
  MissingEncryptionKeyError,
  saveTenantIntegrations,
} from '@/lib/integrations';

const ALLOWED_ROLES = new Set(['owner', 'admin', 'director']);

const SecretFieldSchema = z.string().max(512).nullable().optional();

const IntegrationsPatchSchema = z.object({
  stripeSecretKey: SecretFieldSchema,
  stripeWebhookSecret: SecretFieldSchema,
  resendApiKey: SecretFieldSchema,
  twilioAccountSid: SecretFieldSchema,
  twilioAuthToken: SecretFieldSchema,
  twilioFromNumber: z.string().max(32).nullable().optional(),
});

function requireDirector(locals: App.Locals): Response | null {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!ALLOWED_ROLES.has(locals.memberRole ?? '')) {
    return Response.json(
      { error: 'Forbidden: Director / Administrator access required.' },
      { status: 403 }
    );
  }
  return null;
}

export const GET: APIRoute = async ({ locals }) => {
  const denied = requireDirector(locals);
  if (denied) return denied;

  try {
    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const status = await getTenantIntegrationStatus(
      env,
      db,
      locals.organization!.id
    );
    return Response.json(status);
  } catch (err) {
    console.error('[Integrations GET] Error:', err);
    return Response.json({ error: 'Failed to load integration status.' }, { status: 500 });
  }
};

export const POST: APIRoute = async ({ request, locals }) => {
  const denied = requireDirector(locals);
  if (denied) return denied;

  try {
    const body = await request.json().catch(() => null);
    const parsed = IntegrationsPatchSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json(
        { error: 'Invalid integration settings payload.', details: parsed.error.flatten() },
        { status: 400 }
      );
    }

    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const updated = await saveTenantIntegrations(
      env,
      db,
      locals.organization!.id,
      parsed.data
    );
    return Response.json(updated);
  } catch (err) {
    if (err instanceof MissingEncryptionKeyError) {
      return Response.json({ error: err.message }, { status: 503 });
    }
    console.error('[Integrations POST] Error:', err);
    return Response.json({ error: 'Failed to save integration settings.' }, { status: 500 });
  }
};
