import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq, gte, lte } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { attendanceLogs, children, families, invoiceItems, invoices } from '@/db/schema';
import { postJournalEntry, receivableAccountForBillingType, revenueAccountForBillingType } from '@/lib/accounting';
import { TUITION_RATES_CENTS, todayIsoDate, type AgeGroup } from '@/lib/rules';

const RunWeeklySchema = z.object({
  periodStart: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  periodEnd: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  dueDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const orgId = locals.organization.id;
  const settings = locals.tenantSettings;

  const rateForAge = (ageGroup: AgeGroup): number => {
    if (!settings) return TUITION_RATES_CENTS[ageGroup].weekly;
    switch (ageGroup) {
      case 'infant':
        return settings.infantWeeklyCents;
      case 'toddler':
        return settings.toddlerWeeklyCents;
      case 'preschool':
        return settings.preschoolWeeklyCents;
      case 'school_age':
        return settings.schoolAgeWeeklyCents;
    }
  };
  const lateFeeCents = settings?.latePickupFeeCents ?? 5000;

  try {
    const parsed = RunWeeklySchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json({ error: 'Invalid billing dates.' }, { status: 400 });
    }

    const { periodStart, periodEnd, dueDate } = parsed.data;
    const db = getDb(getWorkerEnv(locals).DB);
    const activeFamilies = await db
      .select()
      .from(families)
      .where(and(eq(families.organizationId, orgId), eq(families.status, 'active')));
    const existingInvoices = await db.select().from(invoices).where(eq(invoices.organizationId, orgId));

    const prefix = locals.organization.slug.slice(0, 4).toUpperCase().replace(/[^A-Z0-9]/g, 'X');
    const year = new Date().getFullYear();
    let seq = existingInvoices.length + 1;
    let created = 0;
    let waivedPfcc = 0;
    let skipped = 0;

    for (const fam of activeFamilies) {
      const dup = existingInvoices.find((i) => i.familyId === fam.id && i.periodStart === periodStart);
      if (dup) {
        skipped++;
        continue;
      }

      const famChildren = await db
        .select()
        .from(children)
        .where(and(eq(children.organizationId, orgId), eq(children.familyId, fam.id), eq(children.status, 'active')));

      if (famChildren.length === 0) continue;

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

      for (const child of famChildren) {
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
          const ag = child.ageGroup as AgeGroup;
          const weeklyCents = rateForAge(ag);
          itemsToCreate.push({
            childId: child.id,
            description: `Weekly ${TUITION_RATES_CENTS[ag].label} Tuition — ${child.fullLegalName} (${periodStart} to ${periodEnd})`,
            quantity: 1,
            unitPriceCents: weeklyCents,
            amountCents: weeklyCents,
            accountCode: '4000',
          });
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

      if (totalCents <= 0) continue;

      const billingType = fam.paymentSource === 'pfcc' ? 'pfcc_copay' : 'private_weekly';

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
        status: 'open',
        notes: `${fam.paymentSource === 'pfcc' ? 'Ohio PFCC Copay' : 'Private Pay'} weekly billing run`,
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

      created++;
    }

    return Response.json({ ok: true, created, waivedPfcc, skipped });
  } catch (err) {
    console.error('Weekly billing error:', err);
    return Response.json({ error: 'Failed to run weekly billing.' }, { status: 500 });
  }
};
