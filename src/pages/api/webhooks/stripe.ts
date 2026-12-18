import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import {
  extractCustomerId,
  extractSubscriptionPeriod,
  resolvePriceId,
  SAAS_ADDONS,
  verifyStripeWebhookSignature,
  type AddonKey,
  type EnvRecord,
  type PlanKey,
  type StripeSubscriptionObject,
  type SubscriptionStatus,
} from '@/lib/stripe';
import { GRACE_PERIOD_DAYS, TRIAL_DAYS } from '@/lib/entitlements';
import { getPostHogServer, logToPostHog } from '@/lib/posthog-server';

const WEBHOOK_ANALYTICS_EVENTS: Record<string, string> = {
  'checkout.session.completed': 'subscription_checkout_completed',
  'invoice.payment_failed': 'subscription_payment_failed',
  'customer.subscription.deleted': 'subscription_canceled',
};

const MS_PER_DAY = 24 * 60 * 60 * 1000;

export interface StripeWebhookEvent {
  id: string;
  type: string;
  created: number;
  data: {
    object: Record<string, unknown>;
  };
}

interface ExistingSubRow {
  organization_id: string;
  plan_key: string;
  status: string;
  stripe_customer_id: string | null;
  stripe_subscription_id: string | null;
  stripe_price_id: string | null;
  trial_started_at: string;
  trial_ends_at: string;
  current_period_start: string | null;
  current_period_end: string | null;
  grace_period_ends_at: string | null;
  cancel_at_period_end: number;
  last_stripe_event_created: number;
}

function normalizeStripeStatus(raw: string | undefined | null): SubscriptionStatus {
  switch (raw) {
    case 'trialing':
      return 'trialing';
    case 'active':
      return 'active';
    case 'past_due':
      return 'past_due';
    case 'canceled':
      return 'canceled';
    case 'unpaid':
      return 'unpaid';
    case 'incomplete':
    case 'incomplete_expired':
    case 'paused':
      return 'incomplete';
    default:
      return 'active';
  }
}

function normalizePlanKey(raw: string | undefined | null): PlanKey {
  if (raw === 'starter_monthly' || raw === 'core_monthly' || raw === 'core_annual') {
    return raw;
  }
  return 'core_monthly';
}

export interface SyncSubscriptionToD1Params {
  organizationId: string;
  subscription: StripeSubscriptionObject;
  eventCreated: number;
  env?: EnvRecord;
  now?: Date;
  refillSmsCredits?: boolean;
  webhookEvent?: { id: string; type: string };
}

/**
 * Builds and executes a single atomic `d1.batch()` updating `subscriptions`,
 * `addon_entitlements`, optional `usage_ledger`, and optional `stripe_events`.
 * Shared between `/api/webhooks/stripe` and `/api/saas/sync-subscription`.
 */
export async function syncSubscriptionAtomically(
  d1: D1Database,
  params: SyncSubscriptionToD1Params
): Promise<{ applied: boolean; ignored?: string }> {
  const { organizationId, subscription: sub, eventCreated, env = {}, refillSmsCredits = false } = params;
  const now = params.now ?? new Date();
  const nowIso = now.toISOString();

  const existing = await d1
    .prepare('SELECT * FROM subscriptions WHERE organization_id = ? LIMIT 1')
    .bind(organizationId)
    .first<ExistingSubRow>();

  // Ordering guard: ignore out-of-order older Stripe events
  if (existing && eventCreated > 0 && eventCreated < existing.last_stripe_event_created) {
    if (params.webhookEvent) {
      await d1
        .prepare(
          `INSERT OR IGNORE INTO stripe_events (event_id, event_type, event_created, organization_id, status, processed_at)
           VALUES (?, ?, ?, ?, 'ignored_stale', ?)`
        )
        .bind(params.webhookEvent.id, params.webhookEvent.type, eventCreated, organizationId, nowIso)
        .run();
    }
    return { applied: false, ignored: 'stale_event' };
  }

  const incomingStatus = normalizeStripeStatus(sub.status);

  // Stale-subscription guard: do not let a deleted old subscription clobber a newer active subscription
  if (
    existing?.stripe_subscription_id &&
    sub.id &&
    existing.stripe_subscription_id !== sub.id &&
    incomingStatus === 'canceled'
  ) {
    if (params.webhookEvent) {
      await d1
        .prepare(
          `INSERT OR IGNORE INTO stripe_events (event_id, event_type, event_created, organization_id, status, processed_at)
           VALUES (?, ?, ?, ?, 'ignored_stale', ?)`
        )
        .bind(params.webhookEvent.id, params.webhookEvent.type, eventCreated, organizationId, nowIso)
        .run();
    }
    return { applied: false, ignored: 'stale_subscription' };
  }

  // Parse plan + add-on items from Stripe subscription line items
  let planKey: PlanKey = normalizePlanKey(sub.metadata?.plan_key ?? existing?.plan_key);
  let planPriceId: string | null = existing?.stripe_price_id ?? null;
  const activeAddons = new Map<AddonKey, { itemId: string; priceId: string; quantity: number }>();

  const items = sub.items?.data ?? [];
  for (const item of items) {
    const priceId = item.price?.id;
    const resolved = resolvePriceId(priceId, env);
    if (!resolved) continue;
    if (resolved.kind === 'plan') {
      planKey = resolved.key;
      planPriceId = priceId ?? null;
    } else if (resolved.kind === 'addon' && priceId) {
      activeAddons.set(resolved.key, {
        itemId: item.id,
        priceId,
        quantity: item.quantity ?? 1,
      });
    }
  }

  const period = extractSubscriptionPeriod(sub);
  const customerId = extractCustomerId(sub.customer) ?? existing?.stripe_customer_id ?? null;
  const trialStartedAt = period.trialStart ?? existing?.trial_started_at ?? nowIso;
  const trialEndsAt =
    period.trialEnd ??
    existing?.trial_ends_at ??
    new Date(now.getTime() + TRIAL_DAYS * MS_PER_DAY).toISOString();

  // Compliance-safe 7-day grace period on past_due; cleared on active; never infinitely extended
  let gracePeriodEndsAt: string | null = existing?.grace_period_ends_at ?? null;
  if (incomingStatus === 'active' || incomingStatus === 'trialing') {
    gracePeriodEndsAt = null;
  } else if (incomingStatus === 'past_due') {
    if (!gracePeriodEndsAt) {
      gracePeriodEndsAt = new Date(now.getTime() + GRACE_PERIOD_DAYS * MS_PER_DAY).toISOString();
    }
  }

  const statements: D1PreparedStatement[] = [];

  if (params.webhookEvent) {
    statements.push(
      d1
        .prepare(
          `INSERT OR IGNORE INTO stripe_events (event_id, event_type, event_created, organization_id, status, processed_at)
           VALUES (?, ?, ?, ?, 'processed', ?)`
        )
        .bind(params.webhookEvent.id, params.webhookEvent.type, eventCreated, organizationId, nowIso)
    );
  }

  statements.push(
    d1
      .prepare(
        `INSERT INTO subscriptions (
          organization_id, plan_key, status, stripe_customer_id, stripe_subscription_id, stripe_price_id,
          trial_started_at, trial_ends_at, current_period_start, current_period_end,
          grace_period_ends_at, cancel_at_period_end, last_stripe_event_created, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(organization_id) DO UPDATE SET
          plan_key = excluded.plan_key,
          status = excluded.status,
          stripe_customer_id = COALESCE(excluded.stripe_customer_id, subscriptions.stripe_customer_id),
          stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, subscriptions.stripe_subscription_id),
          stripe_price_id = COALESCE(excluded.stripe_price_id, subscriptions.stripe_price_id),
          trial_started_at = excluded.trial_started_at,
          trial_ends_at = excluded.trial_ends_at,
          current_period_start = COALESCE(excluded.current_period_start, subscriptions.current_period_start),
          current_period_end = COALESCE(excluded.current_period_end, subscriptions.current_period_end),
          grace_period_ends_at = excluded.grace_period_ends_at,
          cancel_at_period_end = excluded.cancel_at_period_end,
          last_stripe_event_created = excluded.last_stripe_event_created,
          updated_at = excluded.updated_at
        WHERE excluded.last_stripe_event_created >= subscriptions.last_stripe_event_created`
      )
      .bind(
        organizationId,
        planKey,
        incomingStatus,
        customerId,
        sub.id || existing?.stripe_subscription_id || null,
        planPriceId,
        trialStartedAt,
        trialEndsAt,
        period.currentPeriodStart,
        period.currentPeriodEnd,
        gracePeriodEndsAt,
        sub.cancel_at_period_end ? 1 : 0,
        eventCreated,
        existing?.trial_started_at ?? nowIso,
        nowIso
      )
  );

  // Sync add-on entitlements when subscription items are present
  if (items.length > 0) {
    const addonStatus: 'active' | 'past_due' | 'canceled' =
      incomingStatus === 'past_due'
        ? 'past_due'
        : incomingStatus === 'canceled' || incomingStatus === 'unpaid'
          ? 'canceled'
          : 'active';

    const allAddonKeys: AddonKey[] = ['sms', 'vault', 'autopay'];
    for (const addonKey of allAddonKeys) {
      const found = activeAddons.get(addonKey);
      const addonDef = SAAS_ADDONS[addonKey];
      const rowId = `${organizationId}_${addonKey}`;

      if (found) {
        const monthlyAllotment = addonDef.monthlySmsCredits * found.quantity;
        const quotaBytes = addonDef.extraStorageQuotaBytes * found.quantity;

        statements.push(
          d1
            .prepare(
              `INSERT INTO addon_entitlements (
                id, organization_id, addon_key, status, stripe_subscription_item_id, stripe_price_id,
                quantity, credits_remaining, credits_monthly_allotment, quota_bytes, activated_at, updated_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
              ON CONFLICT(organization_id, addon_key) DO UPDATE SET
                status = excluded.status,
                stripe_subscription_item_id = excluded.stripe_subscription_item_id,
                stripe_price_id = excluded.stripe_price_id,
                quantity = excluded.quantity,
                credits_monthly_allotment = excluded.credits_monthly_allotment,
                credits_remaining = CASE
                  WHEN ? = 1 OR addon_entitlements.status != 'active' THEN excluded.credits_monthly_allotment
                  ELSE addon_entitlements.credits_remaining
                END,
                quota_bytes = excluded.quota_bytes,
                activated_at = COALESCE(addon_entitlements.activated_at, excluded.activated_at),
                updated_at = excluded.updated_at`
            )
            .bind(
              rowId,
              organizationId,
              addonKey,
              addonStatus,
              found.itemId,
              found.priceId,
              found.quantity,
              monthlyAllotment,
              monthlyAllotment,
              quotaBytes,
              nowIso,
              nowIso,
              refillSmsCredits ? 1 : 0
            )
        );

        if (addonKey === 'sms' && refillSmsCredits && monthlyAllotment > 0) {
          statements.push(
            d1
              .prepare(
                `INSERT INTO usage_ledger (id, organization_id, metric_key, delta, balance_after, reference_type, reference_id, metadata_json, created_at)
                 VALUES (?, ?, 'sms_credit', ?, ?, 'stripe_refill', ?, ?, ?)`
              )
              .bind(
                crypto.randomUUID(),
                organizationId,
                monthlyAllotment,
                monthlyAllotment,
                params.webhookEvent?.id ?? sub.id,
                JSON.stringify({ subscriptionId: sub.id }),
                nowIso
              )
          );
        }
      } else {
        // Deactivate any add-on removed from the subscription
        statements.push(
          d1
            .prepare(
              `UPDATE addon_entitlements
               SET status = 'inactive', updated_at = ?
               WHERE organization_id = ? AND addon_key = ? AND status != 'inactive'`
            )
            .bind(nowIso, organizationId, addonKey)
        );
      }
    }
  }

  await d1.batch(statements);
  return { applied: true };
}

async function resolveOrganizationIdForEvent(
  d1: D1Database,
  obj: Record<string, unknown>
): Promise<string | null> {
  const metadata = obj.metadata as Record<string, string> | undefined;
  if (metadata?.organization_id) return metadata.organization_id;

  const subDetails = obj.subscription_details as { metadata?: Record<string, string> } | undefined;
  if (subDetails?.metadata?.organization_id) return subDetails.metadata.organization_id;

  if (typeof obj.client_reference_id === 'string' && obj.client_reference_id) {
    return obj.client_reference_id;
  }

  const subId =
    typeof obj.subscription === 'string'
      ? obj.subscription
      : typeof obj.id === 'string' && String(obj.object) === 'subscription'
        ? obj.id
        : null;

  if (subId) {
    const bySub = await d1
      .prepare('SELECT organization_id FROM subscriptions WHERE stripe_subscription_id = ? LIMIT 1')
      .bind(subId)
      .first<{ organization_id: string }>();
    if (bySub?.organization_id) return bySub.organization_id;
  }

  const custId = extractCustomerId(obj.customer as string | { id: string } | null | undefined);
  if (custId) {
    const byCust = await d1
      .prepare('SELECT organization_id FROM subscriptions WHERE stripe_customer_id = ? LIMIT 1')
      .bind(custId)
      .first<{ organization_id: string }>();
    if (byCust?.organization_id) return byCust.organization_id;
  }

  return null;
}

export interface ProcessWebhookResult {
  ok: boolean;
  duplicate?: boolean;
  ignored?: string;
  organizationId?: string | null;
}

/**
 * Processes a verified Stripe webhook event idempotently & atomically in D1.
 */
export async function processStripeWebhookEvent(
  d1: D1Database,
  event: StripeWebhookEvent,
  env: EnvRecord = {},
  now: Date = new Date()
): Promise<ProcessWebhookResult> {
  const nowIso = now.toISOString();

  // 1. Idempotency check on event.id
  const alreadyProcessed = await d1
    .prepare('SELECT event_id FROM stripe_events WHERE event_id = ? LIMIT 1')
    .bind(event.id)
    .first<{ event_id: string }>();

  if (alreadyProcessed) {
    return { ok: true, duplicate: true };
  }

  const obj = event.data?.object ?? {};
  const organizationId = await resolveOrganizationIdForEvent(d1, obj);

  if (!organizationId) {
    await d1
      .prepare(
        `INSERT OR IGNORE INTO stripe_events (event_id, event_type, event_created, organization_id, status, processed_at)
         VALUES (?, ?, ?, NULL, 'processed', ?)`
      )
      .bind(event.id, event.type, event.created, nowIso)
      .run();
    return { ok: true, ignored: 'unmatched_org', organizationId: null };
  }

  // 2. Subscription lifecycle events
  if (
    event.type === 'customer.subscription.created' ||
    event.type === 'customer.subscription.updated' ||
    event.type === 'customer.subscription.deleted'
  ) {
    const sub = obj as unknown as StripeSubscriptionObject;
    const result = await syncSubscriptionAtomically(d1, {
      organizationId,
      subscription: sub,
      eventCreated: event.created,
      env,
      now,
      webhookEvent: { id: event.id, type: event.type },
    });
    return { ok: true, ignored: result.ignored, organizationId };
  }

  // 3. Checkout Session completed (binds stripe_customer_id + stripe_subscription_id immediately)
  if (event.type === 'checkout.session.completed') {
    const existing = await d1
      .prepare('SELECT * FROM subscriptions WHERE organization_id = ? LIMIT 1')
      .bind(organizationId)
      .first<ExistingSubRow>();

    if (existing && event.created < existing.last_stripe_event_created) {
      await d1
        .prepare(
          `INSERT OR IGNORE INTO stripe_events (event_id, event_type, event_created, organization_id, status, processed_at)
           VALUES (?, ?, ?, ?, 'ignored_stale', ?)`
        )
        .bind(event.id, event.type, event.created, organizationId, nowIso)
        .run();
      return { ok: true, ignored: 'stale_event', organizationId };
    }

    const metadata = (obj.metadata as Record<string, string> | undefined) ?? {};
    const planKey = normalizePlanKey(metadata.plan_key ?? existing?.plan_key);
    const customerId = extractCustomerId(obj.customer as string | { id: string } | null | undefined);
    const subscriptionId = typeof obj.subscription === 'string' ? obj.subscription : null;
    const trialEndsAt = existing?.trial_ends_at ?? new Date(now.getTime() + TRIAL_DAYS * MS_PER_DAY).toISOString();

    const stmts: D1PreparedStatement[] = [
      d1
        .prepare(
          `INSERT OR IGNORE INTO stripe_events (event_id, event_type, event_created, organization_id, status, processed_at)
           VALUES (?, ?, ?, ?, 'processed', ?)`
        )
        .bind(event.id, event.type, event.created, organizationId, nowIso),
      d1
        .prepare(
          `INSERT INTO subscriptions (
            organization_id, plan_key, status, stripe_customer_id, stripe_subscription_id,
            trial_started_at, trial_ends_at, cancel_at_period_end, last_stripe_event_created, created_at, updated_at
          ) VALUES (?, ?, 'active', ?, ?, ?, ?, 0, ?, ?, ?)
          ON CONFLICT(organization_id) DO UPDATE SET
            plan_key = excluded.plan_key,
            status = CASE WHEN subscriptions.status IN ('trialing', 'incomplete', 'past_due', 'canceled') THEN 'active' ELSE subscriptions.status END,
            stripe_customer_id = COALESCE(excluded.stripe_customer_id, subscriptions.stripe_customer_id),
            stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, subscriptions.stripe_subscription_id),
            grace_period_ends_at = NULL,
            last_stripe_event_created = excluded.last_stripe_event_created,
            updated_at = excluded.updated_at
          WHERE excluded.last_stripe_event_created >= subscriptions.last_stripe_event_created`
        )
        .bind(
          organizationId,
          planKey,
          customerId,
          subscriptionId,
          existing?.trial_started_at ?? nowIso,
          trialEndsAt,
          event.created,
          existing?.trial_started_at ?? nowIso,
          nowIso
        ),
    ];

    // If checkout was specifically for an add-on, activate it immediately
    const addonKey = metadata.addon_key;
    if (addonKey === 'sms' || addonKey === 'vault' || addonKey === 'autopay') {
      const def = SAAS_ADDONS[addonKey];
      stmts.push(
        d1
          .prepare(
            `INSERT INTO addon_entitlements (
              id, organization_id, addon_key, status, quantity, credits_remaining,
              credits_monthly_allotment, quota_bytes, activated_at, updated_at
            ) VALUES (?, ?, ?, 'active', 1, ?, ?, ?, ?, ?)
            ON CONFLICT(organization_id, addon_key) DO UPDATE SET
              status = 'active',
              credits_remaining = CASE WHEN addon_entitlements.status != 'active' THEN excluded.credits_monthly_allotment ELSE addon_entitlements.credits_remaining END,
              credits_monthly_allotment = excluded.credits_monthly_allotment,
              quota_bytes = excluded.quota_bytes,
              activated_at = COALESCE(addon_entitlements.activated_at, excluded.activated_at),
              updated_at = excluded.updated_at`
          )
          .bind(
            `${organizationId}_${addonKey}`,
            organizationId,
            addonKey,
            def.monthlySmsCredits,
            def.monthlySmsCredits,
            def.extraStorageQuotaBytes,
            nowIso,
            nowIso
          )
      );
    }

    await d1.batch(stmts);
    return { ok: true, organizationId };
  }

  // 4. Invoice payment failed -> transition to past_due + 7-day compliance-safe grace period
  if (event.type === 'invoice.payment_failed') {
    const existing = await d1
      .prepare('SELECT * FROM subscriptions WHERE organization_id = ? LIMIT 1')
      .bind(organizationId)
      .first<ExistingSubRow>();

    if (existing && event.created < existing.last_stripe_event_created) {
      await d1
        .prepare(
          `INSERT OR IGNORE INTO stripe_events (event_id, event_type, event_created, organization_id, status, processed_at)
           VALUES (?, ?, ?, ?, 'ignored_stale', ?)`
        )
        .bind(event.id, event.type, event.created, organizationId, nowIso)
        .run();
      return { ok: true, ignored: 'stale_event', organizationId };
    }

    const graceEndsAt =
      existing?.grace_period_ends_at ??
      new Date(now.getTime() + GRACE_PERIOD_DAYS * MS_PER_DAY).toISOString();

    await d1.batch([
      d1
        .prepare(
          `INSERT OR IGNORE INTO stripe_events (event_id, event_type, event_created, organization_id, status, processed_at)
           VALUES (?, ?, ?, ?, 'processed', ?)`
        )
        .bind(event.id, event.type, event.created, organizationId, nowIso),
      d1
        .prepare(
          `UPDATE subscriptions
           SET status = 'past_due',
               grace_period_ends_at = COALESCE(grace_period_ends_at, ?),
               last_stripe_event_created = ?,
               updated_at = ?
           WHERE organization_id = ?
             AND ? >= last_stripe_event_created`
        )
        .bind(graceEndsAt, event.created, nowIso, organizationId, event.created),
    ]);
    return { ok: true, organizationId };
  }

  // 5. Invoice payment succeeded -> restore active, clear grace period, refill SMS credits if active
  if (event.type === 'invoice.payment_succeeded') {
    const existing = await d1
      .prepare('SELECT * FROM subscriptions WHERE organization_id = ? LIMIT 1')
      .bind(organizationId)
      .first<ExistingSubRow>();

    if (existing && event.created < existing.last_stripe_event_created) {
      await d1
        .prepare(
          `INSERT OR IGNORE INTO stripe_events (event_id, event_type, event_created, organization_id, status, processed_at)
           VALUES (?, ?, ?, ?, 'ignored_stale', ?)`
        )
        .bind(event.id, event.type, event.created, organizationId, nowIso)
        .run();
      return { ok: true, ignored: 'stale_event', organizationId };
    }

    const smsAddon = await d1
      .prepare(
        `SELECT credits_monthly_allotment FROM addon_entitlements
         WHERE organization_id = ? AND addon_key = 'sms' AND status IN ('active', 'past_due') LIMIT 1`
      )
      .bind(organizationId)
      .first<{ credits_monthly_allotment: number }>();

    const stmts: D1PreparedStatement[] = [
      d1
        .prepare(
          `INSERT OR IGNORE INTO stripe_events (event_id, event_type, event_created, organization_id, status, processed_at)
           VALUES (?, ?, ?, ?, 'processed', ?)`
        )
        .bind(event.id, event.type, event.created, organizationId, nowIso),
      d1
        .prepare(
          `UPDATE subscriptions
           SET status = 'active',
               grace_period_ends_at = NULL,
               last_stripe_event_created = ?,
               updated_at = ?
           WHERE organization_id = ?
             AND ? >= last_stripe_event_created`
        )
        .bind(event.created, nowIso, organizationId, event.created),
    ];

    if (smsAddon) {
      const allotment = smsAddon.credits_monthly_allotment || SAAS_ADDONS.sms.monthlySmsCredits;
      stmts.push(
        d1
          .prepare(
            `UPDATE addon_entitlements
             SET status = 'active', credits_remaining = ?, updated_at = ?
             WHERE organization_id = ? AND addon_key = 'sms'`
          )
          .bind(allotment, nowIso, organizationId),
        d1
          .prepare(
            `INSERT INTO usage_ledger (id, organization_id, metric_key, delta, balance_after, reference_type, reference_id, metadata_json, created_at)
             VALUES (?, ?, 'sms_credit', ?, ?, 'stripe_refill', ?, NULL, ?)`
          )
          .bind(crypto.randomUUID(), organizationId, allotment, allotment, event.id, nowIso)
      );
    }

    await d1.batch(stmts);
    return { ok: true, organizationId };
  }

  // Record unhandled event types as processed for idempotency
  await d1
    .prepare(
      `INSERT OR IGNORE INTO stripe_events (event_id, event_type, event_created, organization_id, status, processed_at)
       VALUES (?, ?, ?, ?, 'processed', ?)`
    )
    .bind(event.id, event.type, event.created, organizationId, nowIso)
    .run();

  return { ok: true, ignored: 'unhandled_type', organizationId };
}

export const POST: APIRoute = async ({ request, locals }) => {
  const signatureHeader = request.headers.get('stripe-signature');
  if (!signatureHeader) {
    return Response.json(
      { error: 'Missing Stripe-Signature header.', reason: 'missing_header' },
      { status: 400 }
    );
  }

  const envMap = getWorkerEnv(locals) as unknown as EnvRecord;
  const webhookSecret = envMap.STRIPE_WEBHOOK_SECRET;

  if (!webhookSecret) {
    return Response.json(
      { error: 'Stripe webhook secret is not configured.' },
      { status: 503 }
    );
  }

  const rawBody = await request.text();

  const verified = await verifyStripeWebhookSignature({
    rawBody,
    signatureHeader,
    webhookSecret,
  });

  if (!verified.valid) {
    return Response.json(
      { error: 'Invalid Stripe webhook signature.', reason: verified.reason },
      { status: 400 }
    );
  }

  let event: StripeWebhookEvent;
  try {
    event = JSON.parse(rawBody) as StripeWebhookEvent;
    if (!event?.id || !event?.type || typeof event.created !== 'number') {
      return Response.json({ error: 'Malformed Stripe event payload.' }, { status: 400 });
    }
  } catch {
    return Response.json({ error: 'Invalid JSON payload.' }, { status: 400 });
  }

  try {
    const result = await processStripeWebhookEvent(getWorkerEnv(locals).DB, event, envMap);

    // Stripe-originated, no signed-in user: personless event keyed to the organization.
    const analyticsEvent = WEBHOOK_ANALYTICS_EVENTS[event.type];
    if (analyticsEvent && result.ok && !result.duplicate && !result.ignored && result.organizationId) {
      const posthog = getPostHogServer(locals);
      if (posthog) {
        const metadata = (event.data?.object?.metadata as Record<string, string> | undefined) ?? {};
        posthog.capture({
          distinctId: result.organizationId,
          event: analyticsEvent,
          properties: {
            $process_person_profile: false,
            stripe_event_type: event.type,
            plan_key: metadata.plan_key ?? null,
            addon_key: metadata.addon_key ?? null,
          },
          groups: { organization: result.organizationId },
        });
        logToPostHog(
          posthog,
          event.type === 'invoice.payment_failed' ? 'warn' : 'info',
          'Stripe webhook processed',
          { stripe_event_type: event.type, organization_id: result.organizationId }
        );
        await posthog.flush().catch(() => {});
      }
    }

    return Response.json(result, { status: 200 });
  } catch (err) {
    console.error('[Stripe Webhook] processing failed:', err);
    return Response.json({ error: 'Webhook processing failed.' }, { status: 500 });
  }
};
