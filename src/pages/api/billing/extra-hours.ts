import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, asc, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { children, families, invoiceItems, invoices, schoolBreakPeriods } from '@/db/schema';
import { postJournalEntry, receivableAccountForBillingType } from '@/lib/accounting';
import {
  formatHours,
  hasWeeklyTuitionBilledForChild,
  resolveChildEffectiveRates,
  roundQuarterHours,
} from '@/lib/billing-calc';
import {
  buildBillingRateConfig,
  getCurrentBillingWeek,
  resolveSchoolAgeBillingRate,
} from '@/lib/billing-rates';
import { syncAndSendTuitionInvoiceViaStripe } from '@/lib/stripe-connect-invoicing';
import { TUITION_RATES_CENTS, formatMoney, todayIsoDate, type AgeGroup } from '@/lib/rules';

const ExtraHoursSchema = z.object({
  childId: z.string().min(1),
  chargeType: z.enum(['extra_hours', 'drop_in']),
  hours: z.coerce.number().min(0.25).max(168),
  serviceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  invoiceId: z.string().optional().or(z.literal('')),
  hourlyRateDollars: z.union([z.coerce.number().positive().max(500), z.literal(''), z.undefined()]).optional(),
  asDraft: z.boolean().optional().default(false),
  notes: z.string().max(240).optional(),
});

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.organization || !locals.user) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  if (!['owner', 'admin'].includes(locals.memberRole ?? '')) {
    return Response.json({ error: 'Forbidden: Director / Administrator access required.' }, { status: 403 });
  }

  const orgId = locals.organization.id;
  const settings = locals.tenantSettings;

  try {
    const parsed = ExtraHoursSchema.safeParse(await request.json());
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      return Response.json({ error: firstIssue?.message || 'Invalid extra hours charge payload.' }, { status: 400 });
    }

    const d = parsed.data;
    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);

    const [child] = await db
      .select()
      .from(children)
      .where(and(eq(children.id, d.childId), eq(children.organizationId, orgId)))
      .limit(1);
    if (!child) {
      return Response.json({ error: 'Scholar not found.' }, { status: 404 });
    }

    const [family] = await db
      .select()
      .from(families)
      .where(and(eq(families.id, child.familyId), eq(families.organizationId, orgId)))
      .limit(1);
    if (!family) {
      return Response.json({ error: 'Family account not found.' }, { status: 404 });
    }

    const roundedHours = roundQuarterHours(d.hours);
    if (roundedHours < 0.25) {
      return Response.json({ error: 'Hours must round to at least 0.25 hrs (15 minutes).' }, { status: 400 });
    }

    const ag = child.ageGroup as AgeGroup;
    const effective = resolveChildEffectiveRates(
      {
        ageGroup: ag,
        billingPlan: child.billingPlan,
        customWeeklyCents: child.customWeeklyCents,
        customHourlyCents: child.customHourlyCents,
        weeklyIncludedHours: child.weeklyIncludedHours,
      },
      family.billingFrequency,
      settings
    );
    const hourlyRateCents =
      typeof d.hourlyRateDollars === 'number' && d.hourlyRateDollars > 0
        ? Math.round(d.hourlyRateDollars * 100)
        : effective.hourlyCents;

    const amountCents = Math.round(roundedHours * hourlyRateCents);
    if (amountCents <= 0) {
      return Response.json({ error: 'Computed hourly charge must be greater than $0.00.' }, { status: 400 });
    }

    const ageLabel = TUITION_RATES_CENTS[ag].label;
    const cleanNotes = d.notes?.trim() || '';
    const noteSuffix = cleanNotes ? ` · ${cleanNotes}` : '';
    const description =
      d.chargeType === 'drop_in'
        ? `Drop-In Hourly Care (${ageLabel} · ${formatHours(roundedHours)} hrs @ ${formatMoney(hourlyRateCents)}/hr) — ${child.fullLegalName} (${d.serviceDate})${noteSuffix}`
        : `Extra Care Hours (${ageLabel} · ${formatHours(roundedHours)} hrs @ ${formatMoney(hourlyRateCents)}/hr) — ${child.fullLegalName} (${d.serviceDate})${noteSuffix}`;

    const requestedInvoiceId = d.invoiceId?.trim() || '';

    if (requestedInvoiceId) {
      const [existingInv] = await db
        .select()
        .from(invoices)
        .where(
          and(
            eq(invoices.id, requestedInvoiceId),
            eq(invoices.organizationId, orgId),
            eq(invoices.familyId, family.id)
          )
        )
        .limit(1);

      if (!existingInv) {
        return Response.json({ error: 'Target invoice not found for this scholar’s family.' }, { status: 404 });
      }
      if (existingInv.status !== 'draft' && existingInv.status !== 'open' && existingInv.status !== 'partial') {
        return Response.json({ error: 'Can only add hourly charges to draft, open, or partially paid invoices.' }, { status: 400 });
      }

      await db.insert(invoiceItems).values({
        id: crypto.randomUUID(),
        organizationId: orgId,
        invoiceId: existingInv.id,
        childId: child.id,
        description,
        quantity: 1,
        unitPriceCents: amountCents,
        amountCents,
        accountCode: '4000',
      });

      await db
        .update(invoices)
        .set({
          subtotalCents: existingInv.subtotalCents + amountCents,
          totalCents: existingInv.totalCents + amountCents,
        })
        .where(and(eq(invoices.id, existingInv.id), eq(invoices.organizationId, orgId)));

      let stripeSync = null;
      let stripeSyncWarning: string | undefined;

      if (existingInv.status !== 'draft') {
        const arAccount = receivableAccountForBillingType(existingInv.billingType);
        await postJournalEntry(db, {
          organizationId: orgId,
          entryDate: todayIsoDate(),
          memo: `${existingInv.invoiceNumber} ${d.chargeType === 'drop_in' ? 'Drop-In Hours' : 'Extra Hours'} — ${child.fullLegalName}`,
          sourceType: 'invoice',
          sourceId: existingInv.id,
          lines: [
            {
              accountCode: arAccount,
              debitCents: amountCents,
              description: `AR ${existingInv.invoiceNumber} — ${family.primaryGuardianName}`,
            },
            {
              accountCode: '4000',
              creditCents: amountCents,
              description,
            },
          ],
        });

        if (existingInv.status === 'open' && existingInv.paidCents === 0) {
          stripeSync = await syncAndSendTuitionInvoiceViaStripe(env, db, orgId, existingInv.id, {
            replaceExisting: Boolean(existingInv.stripeInvoiceId),
          });
        } else if (existingInv.status === 'partial' && existingInv.stripeInvoiceId) {
          stripeSyncWarning =
            'This invoice is partially paid in Stripe and was not voided. Send a separate invoice for the added hours or collect the remaining balance directly.';
        }
      }

      return Response.json({
        ok: true,
        invoiceId: existingInv.id,
        invoiceNumber: existingInv.invoiceNumber,
        status: existingInv.status,
        amountCents,
        includedBaseWeeklyCents: 0,
        totalAddedCents: amountCents,
        roundedHours,
        hourlyRateCents,
        ...(stripeSync ? { stripeSync } : {}),
        ...(stripeSyncWarning ? { stripeSyncWarning } : {}),
      });
    }

    const existingInvoices = await db.select({ id: invoices.id }).from(invoices).where(eq(invoices.organizationId, orgId));
    const prefix = locals.organization.slug.slice(0, 4).toUpperCase().replace(/[^A-Z0-9]/g, 'X');
    const year = new Date().getFullYear();
    const invoiceNumber = `${prefix}-${year}-${String(existingInvoices.length + 1).padStart(4, '0')}`;
    const invoiceId = crypto.randomUUID();
    const now = new Date().toISOString();
    const billingType = d.chargeType === 'drop_in' ? 'private_hourly' : 'private_weekly';

    let periodStart = d.serviceDate;
    let periodEnd = d.serviceDate;
    let dueDate = d.serviceDate;
    let includedBaseWeeklyCents = 0;
    let notes = d.chargeType === 'drop_in' ? 'Drop-in hourly charge' : 'Manual extra care hours charge';
    const itemsToInsert: Array<{
      id: string;
      organizationId: string;
      invoiceId: string;
      childId: string;
      description: string;
      quantity: number;
      unitPriceCents: number;
      amountCents: number;
      accountCode: string;
    }> = [];

    if (
      d.chargeType === 'extra_hours' &&
      family.paymentSource === 'private_pay' &&
      effective.plan === 'weekly'
    ) {
      const week = getCurrentBillingWeek(d.serviceDate);
      const weekStart = d.serviceDate < week.periodStart ? d.serviceDate : week.periodStart;
      const weekEnd = d.serviceDate > week.periodEnd ? d.serviceDate : week.periodEnd;

      const [existingFamilyInvoices, existingFamilyItems, breakPeriods] = await Promise.all([
        db
          .select()
          .from(invoices)
          .where(and(eq(invoices.organizationId, orgId), eq(invoices.familyId, family.id))),
        db.select().from(invoiceItems).where(eq(invoiceItems.organizationId, orgId)),
        db
          .select()
          .from(schoolBreakPeriods)
          .where(eq(schoolBreakPeriods.organizationId, orgId))
          .orderBy(asc(schoolBreakPeriods.startDate), asc(schoolBreakPeriods.name)),
      ]);

      const alreadyHasBaseWeekly = hasWeeklyTuitionBilledForChild({
        childId: child.id,
        familyId: family.id,
        periodStart: weekStart,
        periodEnd: weekEnd,
        existingInvoices: existingFamilyInvoices,
        existingItems: existingFamilyItems,
      });

      if (!alreadyHasBaseWeekly) {
        const schoolAgeResolution = resolveSchoolAgeBillingRate({
          periodStart: weekStart,
          periodEnd: weekEnd,
          config: buildBillingRateConfig(settings),
          breakPeriods,
          override: 'auto',
        });
        const useBreakRate =
          ag === 'school_age' &&
          !effective.hasCustomWeekly &&
          schoolAgeResolution.appliedMode === 'break';
        const baseWeeklyCents = useBreakRate ? schoolAgeResolution.rateCents : effective.weeklyCents;
        const baseWeeklyDescription = useBreakRate
          ? `Weekly School-Age Break Tuition (${schoolAgeResolution.labelSuffix}) — ${child.fullLegalName} (${weekStart} to ${weekEnd})`
          : `Weekly ${ageLabel} Tuition — ${child.fullLegalName} (${weekStart} to ${weekEnd})`;

        periodStart = weekStart;
        periodEnd = weekEnd;
        dueDate = week.dueDate;
        includedBaseWeeklyCents = baseWeeklyCents;
        notes = useBreakRate
          ? `Weekly tuition + manual extra care hours · School-Age Break Rate (${schoolAgeResolution.labelSuffix})`
          : 'Weekly tuition + manual extra care hours';

        itemsToInsert.push({
          id: crypto.randomUUID(),
          organizationId: orgId,
          invoiceId,
          childId: child.id,
          description: baseWeeklyDescription,
          quantity: 1,
          unitPriceCents: baseWeeklyCents,
          amountCents: baseWeeklyCents,
          accountCode: '4000',
        });
      }
    }

    itemsToInsert.push({
      id: crypto.randomUUID(),
      organizationId: orgId,
      invoiceId,
      childId: child.id,
      description,
      quantity: 1,
      unitPriceCents: amountCents,
      amountCents,
      accountCode: '4000',
    });

    const totalAddedCents = includedBaseWeeklyCents + amountCents;

    const targetStatus = d.asDraft ? 'draft' : 'open';

    await db.insert(invoices).values({
      id: invoiceId,
      organizationId: orgId,
      invoiceNumber,
      familyId: family.id,
      periodStart,
      periodEnd,
      dueDate,
      billingType,
      subtotalCents: totalAddedCents,
      feesCents: 0,
      creditsCents: 0,
      totalCents: totalAddedCents,
      paidCents: 0,
      status: targetStatus,
      notes,
      createdAt: now,
    });

    await db.insert(invoiceItems).values(itemsToInsert);

    let stripeSync = null;
    if (!d.asDraft) {
      await postJournalEntry(db, {
        organizationId: orgId,
        entryDate: todayIsoDate(),
        memo: `Invoice ${invoiceNumber} — ${family.primaryGuardianName}`,
        sourceType: 'invoice',
        sourceId: invoiceId,
        lines: [
          {
            accountCode: '1100',
            debitCents: totalAddedCents,
            description: `AR ${invoiceNumber} — ${family.primaryGuardianName}`,
          },
          ...itemsToInsert.map((item) => ({
            accountCode: '4000',
            creditCents: item.amountCents,
            description: item.description,
          })),
        ],
      });

      stripeSync = await syncAndSendTuitionInvoiceViaStripe(env, db, orgId, invoiceId);
    }

    return Response.json({
      ok: true,
      invoiceId,
      invoiceNumber,
      status: targetStatus,
      amountCents,
      includedBaseWeeklyCents,
      totalAddedCents,
      roundedHours,
      hourlyRateCents,
      ...(stripeSync ? { stripeSync } : {}),
    });
  } catch (err) {
    console.error('Extra hours billing error:', err);
    return Response.json({ error: 'Failed to add hourly charge.' }, { status: 500 });
  }
};
