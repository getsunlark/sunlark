import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, asc, eq, gte, lte } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import {
  attendanceLogs,
  children,
  families,
  invoiceItems,
  invoices,
  schoolBreakPeriods,
} from '@/db/schema';
import { postJournalEntry, receivableAccountForBillingType, revenueAccountForBillingType } from '@/lib/accounting';
import {
  computeChildPeriodCharges,
  hasPfccCopayBilledForFamily,
  hasWeeklyRunInvoiceForFamily,
  hasWeeklyTuitionBilledForChild,
  resolveChildBillingPlan,
  type ChildBillingPlan,
} from '@/lib/billing-calc';
import {
  buildBillingRateConfig,
  isValidIsoDate,
  resolveSchoolAgeBillingRate,
} from '@/lib/billing-rates';
import {
  createEmptyStripeSyncSummary,
  recordStripeSyncResult,
  syncAndSendTuitionInvoiceViaStripe,
} from '@/lib/stripe-connect-invoicing';
import { todayIsoDate, type AgeGroup } from '@/lib/rules';

const RunWeeklySchema = z
  .object({
    periodStart: z.string().refine(isValidIsoDate, 'Invalid period start date.'),
    periodEnd: z.string().refine(isValidIsoDate, 'Invalid period end date.'),
    dueDate: z.string().refine(isValidIsoDate, 'Invalid due date.'),
    schoolAgeRateMode: z.enum(['auto', 'break', 'regular']).optional().default('auto'),
    releaseImmediately: z.boolean().optional().default(true),
  })
  .refine((d) => d.periodEnd >= d.periodStart, {
    message: 'Week end date must be on or after week start date.',
    path: ['periodEnd'],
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
  const rateConfig = buildBillingRateConfig(settings);
  const lateFeeCents = settings?.latePickupFeeCents ?? 5000;

  try {
    const parsed = RunWeeklySchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json(
        { error: parsed.error.issues[0]?.message ?? 'Invalid billing dates.' },
        { status: 400 }
      );
    }

    const { periodStart, periodEnd, dueDate, schoolAgeRateMode, releaseImmediately } = parsed.data;
    const env = getWorkerEnv(locals);
    const db = getDb(env.DB);
    const [activeFamilies, existingInvoices, existingItems, breakPeriods] = await Promise.all([
      db
        .select()
        .from(families)
        .where(and(eq(families.organizationId, orgId), eq(families.status, 'active'))),
      db.select().from(invoices).where(eq(invoices.organizationId, orgId)),
      db.select().from(invoiceItems).where(eq(invoiceItems.organizationId, orgId)),
      db
        .select()
        .from(schoolBreakPeriods)
        .where(eq(schoolBreakPeriods.organizationId, orgId))
        .orderBy(asc(schoolBreakPeriods.startDate), asc(schoolBreakPeriods.name)),
    ]);

    const schoolAgeResolution = resolveSchoolAgeBillingRate({
      periodStart,
      periodEnd,
      config: rateConfig,
      breakPeriods,
      override: schoolAgeRateMode,
    });
    const schoolAgeBreak =
      schoolAgeResolution.appliedMode === 'break'
        ? { rateCents: schoolAgeResolution.rateCents, labelSuffix: schoolAgeResolution.labelSuffix }
        : null;

    const prefix = locals.organization.slug.slice(0, 4).toUpperCase().replace(/[^A-Z0-9]/g, 'X');
    const year = new Date().getFullYear();
    let seq = existingInvoices.length + 1;
    let created = 0;
    let draftsCreated = 0;
    let waivedPfcc = 0;
    let skipped = 0;
    let schoolAgeChildrenBilled = 0;
    const stripeSync = createEmptyStripeSyncSummary();

    for (const fam of activeFamilies) {
      if (fam.paymentSource === 'pfcc') {
        if (
          hasPfccCopayBilledForFamily({
            familyId: fam.id,
            periodStart,
            periodEnd,
            existingInvoices,
          })
        ) {
          skipped++;
          continue;
        }
      }

      const famChildren = await db
        .select()
        .from(children)
        .where(and(eq(children.organizationId, orgId), eq(children.familyId, fam.id), eq(children.status, 'active')));

      if (famChildren.length === 0) continue;

      if (
        fam.paymentSource === 'private_pay' &&
        hasWeeklyRunInvoiceForFamily({ familyId: fam.id, periodStart, existingInvoices })
      ) {
        const hasUnbilledWeeklyChild = famChildren.some(
          (child) =>
            resolveChildBillingPlan(child.billingPlan, fam.billingFrequency) === 'weekly' &&
            !hasWeeklyTuitionBilledForChild({
              childId: child.id,
              familyId: fam.id,
              periodStart,
              periodEnd,
              existingInvoices,
              existingItems,
            })
        );
        if (!hasUnbilledWeeklyChild) {
          skipped++;
          continue;
        }
      }

      const itemsToCreate: Array<{
        childId: string | null;
        description: string;
        quantity: number;
        unitPriceCents: number;
        amountCents: number;
        accountCode: string;
      }> = [];

      let totalAttendedLogs = 0;
      let lateFeeOccurrences = 0;
      let invoiceHasBreakSchoolAge = false;
      let skippedAlreadyBilledChild = false;
      const privatePlanKinds = new Set<ChildBillingPlan>();

      for (const child of famChildren) {
        if (
          fam.paymentSource === 'private_pay' &&
          resolveChildBillingPlan(child.billingPlan, fam.billingFrequency) === 'weekly' &&
          hasWeeklyTuitionBilledForChild({
            childId: child.id,
            familyId: fam.id,
            periodStart,
            periodEnd,
            existingInvoices,
            existingItems,
          })
        ) {
          skippedAlreadyBilledChild = true;
          continue;
        }

        const logs = await db
          .select()
          .from(attendanceLogs)
          .where(
            and(
              eq(attendanceLogs.organizationId, orgId),
              eq(attendanceLogs.childId, child.id),
              gte(attendanceLogs.serviceDate, periodStart),
              lte(attendanceLogs.serviceDate, periodEnd)
            )
          );

        const attended = logs.filter((l) => l.checkInAt && !l.absentType);
        totalAttendedLogs += attended.length;
        const childLateCount = logs.filter((l) => l.lateFeeApplied).length;
        lateFeeOccurrences += childLateCount;

        if (fam.paymentSource === 'private_pay') {
          const computed = computeChildPeriodCharges({
            child: {
              id: child.id,
              fullLegalName: child.fullLegalName,
              ageGroup: child.ageGroup as AgeGroup,
              billingPlan: child.billingPlan,
              customWeeklyCents: child.customWeeklyCents,
              customHourlyCents: child.customHourlyCents,
              weeklyIncludedHours: child.weeklyIncludedHours,
            },
            familyBillingFrequency: fam.billingFrequency,
            schoolAgeBreak,
            logs,
            settings,
            periodStart,
            periodEnd,
          });
          if (computed.lines.length > 0) {
            privatePlanKinds.add(computed.plan);
            for (const line of computed.lines) {
              itemsToCreate.push({
                childId: line.childId,
                description: line.description,
                quantity: line.quantity,
                unitPriceCents: line.unitPriceCents,
                amountCents: line.amountCents,
                accountCode: line.accountCode,
              });
            }
            if (child.ageGroup === 'school_age' && computed.plan === 'weekly') {
              schoolAgeChildrenBilled += 1;
              if (computed.schoolAgeBreakApplied) {
                invoiceHasBreakSchoolAge = true;
              }
            }
          }
        }

        if (childLateCount > 0) {
          itemsToCreate.push({
            childId: child.id,
            description: `Late Pickup Fee ($${(lateFeeCents / 100).toFixed(0)} × ${childLateCount}) — ${child.fullLegalName}`,
            quantity: childLateCount,
            unitPriceCents: lateFeeCents,
            amountCents: childLateCount * lateFeeCents,
            accountCode: '4030',
          });
        }
      }

      const invoiceId = crypto.randomUUID();
      const invoiceNumber = `${prefix}-${year}-${String(seq++).padStart(4, '0')}`;
      const now = new Date().toISOString();

      // Ohio PFCC OAC 5180:6-1-09: Waive weekly copayment if 0 attendance hours in period
      if (fam.paymentSource === 'pfcc') {
        if (totalAttendedLogs === 0 && lateFeeOccurrences === 0) {
          await db.insert(invoices).values({
            id: invoiceId,
            organizationId: orgId,
            invoiceNumber,
            familyId: fam.id,
            periodStart,
            periodEnd,
            dueDate,
            billingType: 'pfcc_copay',
            subtotalCents: 0,
            feesCents: 0,
            creditsCents: fam.pfccWeeklyCopayCents,
            totalCents: 0,
            paidCents: 0,
            status: 'waived',
            notes: 'Ohio OAC 5180:6-1-09: Weekly PFCC copayment waived (0 attendance hours in period).',
            createdAt: now,
          });
          waivedPfcc++;
          continue;
        }

        if (fam.pfccWeeklyCopayCents > 0) {
          itemsToCreate.unshift({
            childId: famChildren[0].id,
            description: `Ohio PFCC Weekly Copayment — Case ${fam.pfccCaseNumber ?? 'Active'} (${periodStart} to ${periodEnd})`,
            quantity: 1,
            unitPriceCents: fam.pfccWeeklyCopayCents,
            amountCents: fam.pfccWeeklyCopayCents,
            accountCode: '4020',
          });
        }
      }

      const subtotalCents = itemsToCreate
        .filter((i) => i.accountCode !== '4030')
        .reduce((s, i) => s + i.amountCents, 0);
      const feesCents = itemsToCreate
        .filter((i) => i.accountCode === '4030')
        .reduce((s, i) => s + i.amountCents, 0);
      const totalCents = subtotalCents + feesCents;

      if (totalCents <= 0) {
        if (skippedAlreadyBilledChild) skipped++;
        continue;
      }

      const billingType =
        fam.paymentSource === 'pfcc'
          ? 'pfcc_copay'
          : privatePlanKinds.size > 0 && !privatePlanKinds.has('weekly')
            ? 'private_hourly'
            : 'private_weekly';

      const baseNote =
        fam.paymentSource === 'pfcc'
          ? 'Ohio PFCC Copay weekly billing run'
          : billingType === 'private_hourly'
            ? 'Private Pay drop-in hourly billing run'
            : 'Private Pay weekly billing run';
      const notes =
        fam.paymentSource === 'private_pay' && invoiceHasBreakSchoolAge
          ? `${baseNote} · School-Age Break Rate (${schoolAgeResolution.labelSuffix})`
          : baseNote;

      const targetStatus = releaseImmediately ? 'open' : 'draft';

      await db.insert(invoices).values({
        id: invoiceId,
        organizationId: orgId,
        invoiceNumber,
        familyId: fam.id,
        periodStart,
        periodEnd,
        dueDate,
        billingType,
        subtotalCents,
        feesCents,
        creditsCents: 0,
        totalCents,
        paidCents: 0,
        status: targetStatus,
        notes,
        createdAt: now,
      });

      await db.insert(invoiceItems).values(
        itemsToCreate.map((item) => ({
          id: crypto.randomUUID(),
          organizationId: orgId,
          invoiceId,
          ...item,
        }))
      );

      if (releaseImmediately) {
        const arAccount = receivableAccountForBillingType(billingType);
        await postJournalEntry(db, {
          organizationId: orgId,
          entryDate: todayIsoDate(),
          memo: `Invoice ${invoiceNumber} — ${fam.primaryGuardianName}`,
          sourceType: 'invoice',
          sourceId: invoiceId,
          lines: [
            {
              accountCode: arAccount,
              debitCents: totalCents,
              description: `AR ${invoiceNumber} — ${fam.primaryGuardianName}`,
            },
            ...itemsToCreate.map((item) => ({
              accountCode: item.accountCode || revenueAccountForBillingType(billingType),
              creditCents: item.amountCents,
              description: item.description,
            })),
          ],
        });

        const syncRes = await syncAndSendTuitionInvoiceViaStripe(env, db, orgId, invoiceId);
        recordStripeSyncResult(stripeSync, invoiceId, syncRes, invoiceNumber);
      } else {
        draftsCreated++;
      }

      created++;
    }

    return Response.json({
      ok: true,
      created,
      draftsCreated,
      releaseImmediately,
      waivedPfcc,
      skipped,
      stripeSync,
      schoolAgeRate: {
        appliedMode: schoolAgeResolution.appliedMode,
        rateCents: schoolAgeResolution.rateCents,
        rateSource: schoolAgeResolution.rateSource,
        breakName: schoolAgeResolution.matchedBreak?.period.name ?? null,
        overlappingWeekdays: schoolAgeResolution.totalBreakWeekdaysInPeriod,
        totalWeekdays: schoolAgeResolution.totalWeekdaysInPeriod,
        schoolAgeChildrenBilled,
      },
    });
  } catch (err) {
    console.error('Weekly billing error:', err);
    return Response.json({ error: 'Failed to run weekly billing.' }, { status: 500 });
  }
};
