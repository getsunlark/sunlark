import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { getDb } from '@/db';
import { getOrgEntitlements, getSunlarkEdition, SAAS_ADDONS, SAAS_PLANS } from '@/lib/entitlements';
import { isStripeConfigured, type EnvRecord } from '@/lib/stripe';

export const GET: APIRoute = async ({ locals }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (locals.memberRole !== 'owner' && locals.memberRole !== 'admin') {
    return Response.json({ error: 'Forbidden: Director / Administrator access required.' }, { status: 403 });
  }

  const db = getDb(getWorkerEnv(locals).DB);
  const envMap = getWorkerEnv(locals) as unknown as EnvRecord;
  const edition = getSunlarkEdition(getWorkerEnv(locals));
  const entitlements = await getOrgEntitlements(db, locals.organization.id, getWorkerEnv(locals));

  return Response.json({
    ok: true,
    edition,
    entitlements,
    plans: edition === 'cloud' ? SAAS_PLANS : {},
    addons: edition === 'cloud' ? SAAS_ADDONS : {},
    stripeConfigured: edition === 'cloud' ? isStripeConfigured(envMap) : false,
  });
};
