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

  const db = getDb(locals.runtime.env.DB);
  const envMap = locals.runtime.env as unknown as EnvRecord;
  const edition = getSunlarkEdition(locals.runtime.env);
  const entitlements = await getOrgEntitlements(db, locals.organization.id, locals.runtime.env);

  return Response.json({
    ok: true,
    edition,
    entitlements,
    plans: edition === 'cloud' ? SAAS_PLANS : {},
    addons: edition === 'cloud' ? SAAS_ADDONS : {},
    stripeConfigured: edition === 'cloud' ? isStripeConfigured(envMap) : false,
  });
};
