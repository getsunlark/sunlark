import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { tuitionPayLinks } from '@/db/pay-links-schema';
import { families, invoices, tenantSettings } from '@/db/schema';
import { getWorkerEnv } from '@/lib/cf-env';
import {
  IntegrationDecryptError,
  MissingEncryptionKeyError,
  resolveTenantTuitionCheckoutConfig,
} from '@/lib/integrations';
import { StripeApiError } from '@/lib/stripe';
import { computeApplicationFeeCents } from '@/lib/stripe-connect';
import {
  createTuitionCheckoutSession,
  isValidPayToken,
  resolveCanonicalOrigin,
} from '@/lib/tuition-pay';

export const POST: APIRoute = async ({ params, locals, url }) => {
  const token = params.token;
  if (!isValidPayToken(token)) {
    return Response.json({ error: 'Invoice link not found.' }, { status: 404 });
  }

  try {
    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const [link] = await db
      .select()
      .from(tuitionPayLinks)
      .where(eq(tuitionPayLinks.token, token))
      .limit(1);

    if (!link) {
      return Response.json({ error: 'Invoice link not found.' }, { status: 404 });
    }

    const [inv] = await db
      .select()
      .from(invoices)
      .where(and(eq(invoices.id, link.invoiceId), eq(invoices.organizationId, link.organizationId)))
      .limit(1);

    if (!inv || inv.status === 'draft') {
      return Response.json({ error: 'Invoice link not found.' }, { status: 404 });
    }

    if (inv.status !== 'open' && inv.status !== 'partial') {
      return Response.json(
        { error: `This invoice is ${inv.status} and is no longer payable online.` },
        { status: 400 }
      );
    }

    const remainingCents = inv.totalCents - inv.paidCents;
    if (remainingCents <= 0) {
      return Response.json({ error: 'This invoice is already paid in full.' }, { status: 400 });
    }

    let stripeConfig;
    try {
      stripeConfig = await resolveTenantTuitionCheckoutConfig(env, db, link.organizationId);
    } catch (err) {
      if (err instanceof IntegrationDecryptError || err instanceof MissingEncryptionKeyError) {
        return Response.json(
          { error: 'Online payments are temporarily unavailable. Please contact the center.' },
          { status: 503 }
        );
      }
      throw err;
    }

    if (stripeConfig.mode === 'none') {
      return Response.json(
        {
          error:
            'Online card and ACH payments are not configured for this center yet. Please contact the center directly to pay.',
        },
        { status: 400 }
      );
    }

    const [[fam], [settings]] = await Promise.all([
      db
        .select({ primaryEmail: families.primaryEmail })
        .from(families)
        .where(and(eq(families.id, inv.familyId), eq(families.organizationId, link.organizationId)))
        .limit(1),
      db
        .select({ legalName: tenantSettings.legalName })
        .from(tenantSettings)
        .where(eq(tenantSettings.organizationId, link.organizationId))
        .limit(1),
    ]);

    const canonicalOrigin = resolveCanonicalOrigin(env, url.origin);
    const successUrl = `${canonicalOrigin}/pay/${link.token}?paid=1`;
    const cancelUrl = `${canonicalOrigin}/pay/${link.token}?canceled=1`;

    const applicationFeeCents =
      stripeConfig.mode === 'connect'
        ? computeApplicationFeeCents(remainingCents, stripeConfig.feeConfig)
        : 0;

    const session = await createTuitionCheckoutSession(stripeConfig.secretKey, {
      organizationId: link.organizationId,
      invoiceId: inv.id,
      invoiceNumber: inv.invoiceNumber,
      familyId: inv.familyId,
      payToken: link.token,
      amountCents: remainingCents,
      successUrl,
      cancelUrl,
      centerName: settings?.legalName || undefined,
      customerEmail: fam?.primaryEmail ?? null,
      ...(stripeConfig.mode === 'connect'
        ? {
            stripeAccountId: stripeConfig.stripeAccountId,
            ...(applicationFeeCents > 0 ? { applicationFeeCents } : {}),
          }
        : {}),
    });

    const now = new Date().toISOString();
    await db
      .update(tuitionPayLinks)
      .set({
        stripeCheckoutSessionId: session.id,
        stripeCheckoutUrl: session.url,
        updatedAt: now,
      })
      .where(and(eq(tuitionPayLinks.id, link.id), eq(tuitionPayLinks.organizationId, link.organizationId)));

    return Response.json({ url: session.url });
  } catch (err) {
    if (err instanceof StripeApiError) {
      console.error('[Tuition Checkout] Stripe API error:', err.status, err.code, err.message);
      return Response.json(
        { error: 'Unable to start online checkout right now. Please try again or contact the center.' },
        { status: 502 }
      );
    }
    console.error('[Tuition Checkout] Error:', err);
    return Response.json({ error: 'Unable to start checkout session.' }, { status: 500 });
  }
};
