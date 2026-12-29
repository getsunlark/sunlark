import { FEES_CENTS, TUITION_RATES_CENTS, formatMoney, type AgeGroup } from '@/lib/rules';

export type ChildBillingPlan = 'weekly' | 'hourly';

export const DEFAULT_WEEKLY_INCLUDED_HOURS = 45;

export interface RateSettingsLike {
  infantWeeklyCents: number;
  toddlerWeeklyCents: number;
  preschoolWeeklyCents: number;
  schoolAgeWeeklyCents: number;
  schoolAgeBreakWeeklyCents?: number | null;
  infantHourlyCents: number;
  toddlerHourlyCents: number;
  preschoolHourlyCents: number;
  schoolAgeHourlyCents: number;
  weeklyIncludedHours?: number | null;
  latePickupFeeCents?: number | null;
}

export interface ChildRateConfigLike {
  ageGroup: AgeGroup;
  billingPlan?: string | null;
  customWeeklyCents?: number | null;
  customHourlyCents?: number | null;
  weeklyIncludedHours?: number | null;
}

export interface ResolvedChildRates {
  plan: ChildBillingPlan;
  centerWeeklyCents: number;
  centerHourlyCents: number;
  centerWeeklyIncludedHours: number;
  weeklyCents: number;
  hourlyCents: number;
  weeklyIncludedHours: number;
  hasCustomWeekly: boolean;
  hasCustomHourly: boolean;
  hasCustomIncludedHours: boolean;
  hasCustomRates: boolean;
}

export interface AttendanceDurationLog {
  checkInAt: string | null;
  checkOutAt: string | null;
  absentType: string | null;
}

export interface ComputedInvoiceLine {
  childId: string;
  description: string;
  quantity: number;
  unitPriceCents: number;
  amountCents: number;
  accountCode: string;
  kind: 'weekly_tuition' | 'extra_hours' | 'drop_in_hourly';
}

export interface ComputeChildPeriodChargesInput {
  child: {
    id: string;
    fullLegalName: string;
    ageGroup: AgeGroup;
    billingPlan?: string | null;
    customWeeklyCents?: number | null;
    customHourlyCents?: number | null;
    weeklyIncludedHours?: number | null;
  };
  familyBillingFrequency?: string | null;
  weeklyScheduledHours?: number | null;
  schoolAgeBreak?: { rateCents: number; labelSuffix: string } | null;
  logs: AttendanceDurationLog[];
  settings?: RateSettingsLike | null;
  periodStart: string;
  periodEnd: string;
}

export interface SimulatedChildInput {
  name: string;
  ageGroup: AgeGroup;
  billingPlan: ChildBillingPlan;
  attendedHours: number;
  weeklyIncludedHours?: number | null;
  customWeeklyCents?: number | null;
  customHourlyCents?: number | null;
  latePickupCount?: number;
}

export interface SimulateInvoiceInput {
  paymentSource: 'private_pay' | 'pfcc';
  pfccWeeklyCopayCents?: number;
  children: SimulatedChildInput[];
  settings?: RateSettingsLike | null;
  periodLabel?: string;
}

export interface SimulatedInvoiceLine {
  childName: string;
  kind: 'weekly_tuition' | 'extra_hours' | 'drop_in_hourly' | 'pfcc_copay' | 'late_pickup';
  description: string;
  amountCents: number;
  accountCode: string;
}

export interface SimulatedChildBreakdown {
  name: string;
  ageGroup: AgeGroup;
  ageLabel: string;
  plan: ChildBillingPlan;
  attendedHours: number;
  weeklyIncludedHours: number;
  extraHours: number;
  weeklyCents: number;
  hourlyCents: number;
  hasCustomRates: boolean;
  latePickupCount: number;
  lateFeeTotalCents: number;
  tuitionSubtotalCents: number;
  totalCents: number;
  alternatePlan: ChildBillingPlan;
  alternatePlanTotalCents: number;
  savingsWithAlternateCents: number;
}

export interface SimulatedInvoiceResult {
  paymentSource: 'private_pay' | 'pfcc';
  billingType: 'private_weekly' | 'private_hourly' | 'pfcc_copay';
  pfccWaived: boolean;
  pfccWaiverReason: string | null;
  children: SimulatedChildBreakdown[];
  lines: SimulatedInvoiceLine[];
  subtotalCents: number;
  feesCents: number;
  creditsCents: number;
  totalCents: number;
  fourWeekEstimateCents: number;
  monthlyEstimateCents: number;
}

export function resolveChildBillingPlan(
  childBillingPlan?: string | null,
  familyBillingFrequency?: string | null
): ChildBillingPlan {
  if (childBillingPlan === 'hourly') return 'hourly';
  if (childBillingPlan === 'weekly') return 'weekly';
  return familyBillingFrequency === 'hourly' ? 'hourly' : 'weekly';
}

export function weeklyRateForAge(ageGroup: AgeGroup, settings?: RateSettingsLike | null): number {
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
}

export function hourlyRateForAge(ageGroup: AgeGroup, settings?: RateSettingsLike | null): number {
  if (!settings) return TUITION_RATES_CENTS[ageGroup].hourly;
  switch (ageGroup) {
    case 'infant':
      return settings.infantHourlyCents;
    case 'toddler':
      return settings.toddlerHourlyCents;
    case 'preschool':
      return settings.preschoolHourlyCents;
    case 'school_age':
      return settings.schoolAgeHourlyCents;
  }
}

export function resolveChildEffectiveRates(
  child: ChildRateConfigLike,
  familyBillingFrequency?: string | null,
  settings?: RateSettingsLike | null
): ResolvedChildRates {
  const plan = resolveChildBillingPlan(child.billingPlan, familyBillingFrequency);
  const centerWeeklyCents = weeklyRateForAge(child.ageGroup, settings);
  const centerHourlyCents = hourlyRateForAge(child.ageGroup, settings);
  const centerWeeklyIncludedHours =
    settings?.weeklyIncludedHours && settings.weeklyIncludedHours > 0
      ? Math.round(settings.weeklyIncludedHours)
      : DEFAULT_WEEKLY_INCLUDED_HOURS;

  const hasCustomWeekly =
    typeof child.customWeeklyCents === 'number' &&
    Number.isFinite(child.customWeeklyCents) &&
    child.customWeeklyCents >= 0;
  const hasCustomHourly =
    typeof child.customHourlyCents === 'number' &&
    Number.isFinite(child.customHourlyCents) &&
    child.customHourlyCents >= 0;
  const hasCustomIncludedHours =
    typeof child.weeklyIncludedHours === 'number' &&
    Number.isFinite(child.weeklyIncludedHours) &&
    child.weeklyIncludedHours > 0;

  const weeklyCents = hasCustomWeekly ? Math.round(child.customWeeklyCents!) : centerWeeklyCents;
  const hourlyCents = hasCustomHourly ? Math.round(child.customHourlyCents!) : centerHourlyCents;
  const weeklyIncludedHours = hasCustomIncludedHours
    ? Math.round(child.weeklyIncludedHours!)
    : centerWeeklyIncludedHours;

  return {
    plan,
    centerWeeklyCents,
    centerHourlyCents,
    centerWeeklyIncludedHours,
    weeklyCents,
    hourlyCents,
    weeklyIncludedHours,
    hasCustomWeekly,
    hasCustomHourly,
    hasCustomIncludedHours,
    hasCustomRates: hasCustomWeekly || hasCustomHourly || hasCustomIncludedHours,
  };
}

/** Round raw minutes to nearest 15-minute (0.25 hr) increment. */
export function roundMinutesToQuarterHours(minutes: number): number {
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  return Math.round(minutes / 15) / 4;
}

/** Round raw hours to nearest 0.25 hr (15-minute) increment. */
export function roundQuarterHours(hours: number): number {
  if (!Number.isFinite(hours) || hours <= 0) return 0;
  return Math.round(hours * 4) / 4;
}

/** Clean quarter-hour formatter (e.g. 2 -> "2", 1.5 -> "1.5", 1.25 -> "1.25"). */
export function formatHours(hours: number): string {
  if (!Number.isFinite(hours) || hours <= 0) return '0';
  return Number(hours.toFixed(2)).toString();
}

export function computeAttendedMinutes(logs: AttendanceDurationLog[]): number {
  let totalMinutes = 0;
  for (const log of logs) {
    if (!log.checkInAt || !log.checkOutAt || log.absentType) continue;
    const inMs = Date.parse(log.checkInAt);
    const outMs = Date.parse(log.checkOutAt);
    if (!Number.isFinite(inMs) || !Number.isFinite(outMs) || outMs <= inMs) continue;
    totalMinutes += (outMs - inMs) / 60_000;
  }
  return totalMinutes;
}

/**
 * Compute private-pay invoice lines for a single child in a billing period:
 * - Drop-In (`hourly`): bills rounded attended hours * effective hourly rate only (0 if no attended hours).
 * - Weekly (`weekly`): bills effective weekly rate + effective hourly charges for attended hours beyond included weekly hours.
 */
export function computeChildPeriodCharges(input: ComputeChildPeriodChargesInput): {
  plan: ChildBillingPlan;
  attendedHours: number;
  includedHours: number;
  scheduledHours: number;
  extraHours: number;
  schoolAgeBreakApplied: boolean;
  lines: ComputedInvoiceLine[];
} {
  const { child, familyBillingFrequency, weeklyScheduledHours, schoolAgeBreak, logs, settings, periodStart, periodEnd } = input;
  const effective = resolveChildEffectiveRates(child, familyBillingFrequency, settings);
  const { plan, weeklyCents, hourlyCents } = effective;
  const attendedHours = roundMinutesToQuarterHours(computeAttendedMinutes(logs));

  let includedHours: number;
  if (effective.hasCustomIncludedHours) {
    includedHours = effective.weeklyIncludedHours;
  } else if (settings?.weeklyIncludedHours && settings.weeklyIncludedHours > 0) {
    includedHours = Math.round(settings.weeklyIncludedHours);
  } else if (weeklyScheduledHours && weeklyScheduledHours > 0) {
    includedHours = Math.round(weeklyScheduledHours);
  } else {
    includedHours = DEFAULT_WEEKLY_INCLUDED_HOURS;
  }

  const ageLabel = TUITION_RATES_CENTS[child.ageGroup].label;

  if (plan === 'hourly') {
    if (attendedHours <= 0) {
      return { plan, attendedHours: 0, includedHours: 0, scheduledHours: 0, extraHours: 0, schoolAgeBreakApplied: false, lines: [] };
    }
    const amountCents = Math.round(attendedHours * hourlyCents);
    return {
      plan,
      attendedHours,
      includedHours: 0,
      scheduledHours: 0,
      extraHours: 0,
      schoolAgeBreakApplied: false,
      lines: [
        {
          childId: child.id,
          kind: 'drop_in_hourly',
          description: `Drop-In Hourly Care (${ageLabel} · ${formatHours(attendedHours)} hrs @ ${formatMoney(hourlyCents)}/hr) — ${child.fullLegalName} (${periodStart} to ${periodEnd})`,
          quantity: 1,
          unitPriceCents: amountCents,
          amountCents,
          accountCode: '4000',
        },
      ],
    };
  }

  const schoolAgeBreakApplied =
    child.ageGroup === 'school_age' && Boolean(schoolAgeBreak) && !effective.hasCustomWeekly;
  const effectiveWeeklyCents = schoolAgeBreakApplied ? schoolAgeBreak!.rateCents : weeklyCents;
  const weeklyDescription = schoolAgeBreakApplied
    ? `Weekly School-Age Break Tuition (${schoolAgeBreak!.labelSuffix}) — ${child.fullLegalName} (${periodStart} to ${periodEnd})`
    : `Weekly ${ageLabel} Tuition — ${child.fullLegalName} (${periodStart} to ${periodEnd})`;

  const lines: ComputedInvoiceLine[] = [
    {
      childId: child.id,
      kind: 'weekly_tuition',
      description: weeklyDescription,
      quantity: 1,
      unitPriceCents: effectiveWeeklyCents,
      amountCents: effectiveWeeklyCents,
      accountCode: '4000',
    },
  ];

  const extraHours = Math.max(0, roundQuarterHours(attendedHours - includedHours));
  if (extraHours > 0) {
    const extraCents = Math.round(extraHours * hourlyCents);
    lines.push({
      childId: child.id,
      kind: 'extra_hours',
      description: `Extra Care Hours over ${formatHours(includedHours)}h Week (${ageLabel} · ${formatHours(extraHours)} hrs @ ${formatMoney(hourlyCents)}/hr) — ${child.fullLegalName} (${periodStart} to ${periodEnd})`,
      quantity: 1,
      unitPriceCents: extraCents,
      amountCents: extraCents,
      accountCode: '4000',
    });
  }

  return {
    plan,
    attendedHours,
    includedHours,
    scheduledHours: includedHours,
    extraHours,
    schoolAgeBreakApplied,
    lines,
  };
}

/**
 * Pure, browser-safe invoice estimator shared across public `/estimate/[slug]`,
 * Parent Portal `/portal`, and Director Billing `/billing`.
 */
export function simulateFamilyInvoice(input: SimulateInvoiceInput): SimulatedInvoiceResult {
  const { paymentSource, settings, periodLabel } = input;
  const pfccWeeklyCopayCents = Math.max(0, Math.round(input.pfccWeeklyCopayCents ?? 0));
  const lateFeeCents =
    typeof settings?.latePickupFeeCents === 'number' &&
    Number.isFinite(settings.latePickupFeeCents) &&
    settings.latePickupFeeCents >= 0
      ? Math.round(settings.latePickupFeeCents)
      : FEES_CENTS.latePickupPerOccurrence;
  const periodSuffix = periodLabel ? ` (${periodLabel})` : '';

  const lines: SimulatedInvoiceLine[] = [];
  const childBreakdowns: SimulatedChildBreakdown[] = [];
  const privatePlanKinds = new Set<ChildBillingPlan>();
  let totalAttendedHours = 0;
  let totalLatePickups = 0;

  for (let i = 0; i < input.children.length; i++) {
    const raw = input.children[i];
    const name = raw.name.trim() || `Child ${i + 1}`;
    const effective = resolveChildEffectiveRates(raw, null, settings);
    const { plan, weeklyCents, hourlyCents, weeklyIncludedHours, hasCustomRates } = effective;
    const ageLabel = TUITION_RATES_CENTS[raw.ageGroup].label;
    const attendedHours = roundQuarterHours(Math.max(0, raw.attendedHours));
    const latePickupCount = Math.max(0, Math.floor(raw.latePickupCount ?? 0));
    const lateFeeTotalCents = latePickupCount * lateFeeCents;
    const extraHours = plan === 'weekly' ? Math.max(0, roundQuarterHours(attendedHours - weeklyIncludedHours)) : 0;

    totalAttendedHours += attendedHours;
    totalLatePickups += latePickupCount;

    let tuitionSubtotalCents = 0;
    const altExtraHours = Math.max(0, roundQuarterHours(attendedHours - weeklyIncludedHours));
    const weeklyScenarioCents = weeklyCents + Math.round(altExtraHours * hourlyCents);
    const hourlyScenarioCents = Math.round(attendedHours * hourlyCents);
    const alternatePlan: ChildBillingPlan = plan === 'weekly' ? 'hourly' : 'weekly';
    const alternatePlanTotalCents = plan === 'weekly' ? hourlyScenarioCents : weeklyScenarioCents;

    if (paymentSource === 'private_pay') {
      privatePlanKinds.add(plan);
      if (plan === 'hourly') {
        if (attendedHours > 0) {
          tuitionSubtotalCents = hourlyScenarioCents;
          lines.push({
            childName: name,
            kind: 'drop_in_hourly',
            description: `Drop-In Hourly Care (${ageLabel} · ${formatHours(attendedHours)} hrs @ ${formatMoney(hourlyCents)}/hr) — ${name}${periodSuffix}`,
            amountCents: tuitionSubtotalCents,
            accountCode: '4000',
          });
        }
      } else {
        tuitionSubtotalCents += weeklyCents;
        lines.push({
          childName: name,
          kind: 'weekly_tuition',
          description: `Weekly ${ageLabel} Tuition (${formatHours(weeklyIncludedHours)}h incl.) — ${name}${periodSuffix}`,
          amountCents: weeklyCents,
          accountCode: '4000',
        });

        if (extraHours > 0) {
          const extraCents = Math.round(extraHours * hourlyCents);
          tuitionSubtotalCents += extraCents;
          lines.push({
            childName: name,
            kind: 'extra_hours',
            description: `Extra Care Hours over ${formatHours(weeklyIncludedHours)}h Week (${ageLabel} · ${formatHours(extraHours)} hrs @ ${formatMoney(hourlyCents)}/hr) — ${name}${periodSuffix}`,
            amountCents: extraCents,
            accountCode: '4000',
          });
        }
      }
    }

    if (latePickupCount > 0 && lateFeeTotalCents > 0) {
      lines.push({
        childName: name,
        kind: 'late_pickup',
        description: `Late Pickup Fee (${formatMoney(lateFeeCents)} × ${latePickupCount}) — ${name}`,
        amountCents: lateFeeTotalCents,
        accountCode: '4030',
      });
    }

    const savingsWithAlternateCents =
      paymentSource === 'private_pay' ? Math.max(0, tuitionSubtotalCents - alternatePlanTotalCents) : 0;

    childBreakdowns.push({
      name,
      ageGroup: raw.ageGroup,
      ageLabel,
      plan,
      attendedHours,
      weeklyIncludedHours,
      extraHours,
      weeklyCents,
      hourlyCents,
      hasCustomRates,
      latePickupCount,
      lateFeeTotalCents,
      tuitionSubtotalCents,
      totalCents: tuitionSubtotalCents + lateFeeTotalCents,
      alternatePlan,
      alternatePlanTotalCents,
      savingsWithAlternateCents,
    });
  }

  let pfccWaived = false;
  let pfccWaiverReason: string | null = null;
  let creditsCents = 0;

  if (paymentSource === 'pfcc') {
    if (totalAttendedHours === 0 && totalLatePickups === 0) {
      pfccWaived = true;
      creditsCents = pfccWeeklyCopayCents;
      pfccWaiverReason =
        '0 attendance hours in week — weekly copayment waived (OAC 5180:6-1-09)';
    } else if (pfccWeeklyCopayCents > 0) {
      lines.unshift({
        childName: 'Household',
        kind: 'pfcc_copay',
        description: `Weekly Subsidy Copayment${periodSuffix}`,
        amountCents: pfccWeeklyCopayCents,
        accountCode: '4020',
      });
    }
  }

  const subtotalCents = lines
    .filter((l) => l.accountCode !== '4030')
    .reduce((sum, l) => sum + l.amountCents, 0);
  const feesCents = lines
    .filter((l) => l.accountCode === '4030')
    .reduce((sum, l) => sum + l.amountCents, 0);
  const totalCents = subtotalCents + feesCents;

  const billingType: SimulatedInvoiceResult['billingType'] =
    paymentSource === 'pfcc'
      ? 'pfcc_copay'
      : privatePlanKinds.size > 0 && !privatePlanKinds.has('weekly')
        ? 'private_hourly'
        : 'private_weekly';

  return {
    paymentSource,
    billingType,
    pfccWaived,
    pfccWaiverReason,
    children: childBreakdowns,
    lines,
    subtotalCents,
    feesCents,
    creditsCents,
    totalCents,
    fourWeekEstimateCents: totalCents * 4,
    monthlyEstimateCents: Math.round(totalCents * 4.33),
  };
}

export interface ExistingInvoiceLike {
  id: string;
  familyId: string;
  periodStart: string;
  periodEnd: string;
  billingType: string;
  status: string;
  notes?: string | null;
}

export interface ExistingInvoiceItemLike {
  invoiceId: string;
  childId: string | null;
  description: string;
  accountCode: string;
}

export function isWeeklyTuitionItem(
  item: Pick<ExistingInvoiceItemLike, 'accountCode' | 'description'>
): boolean {
  return item.accountCode === '4000' && item.description.startsWith('Weekly ');
}

export function isDropInHourlyItem(
  item: Pick<ExistingInvoiceItemLike, 'accountCode' | 'description'>
): boolean {
  return item.accountCode === '4000' && item.description.startsWith('Drop-In Hourly Care');
}

export function isInvoiceVisibleToParent(status: string): boolean {
  return status !== 'draft' && status !== 'void';
}

export function hasWeeklyTuitionBilledForChild(input: {
  childId: string;
  familyId: string;
  periodStart: string;
  periodEnd: string;
  existingInvoices: readonly ExistingInvoiceLike[];
  existingItems: readonly ExistingInvoiceItemLike[];
}): boolean {
  const overlappingIds = new Set(
    input.existingInvoices
      .filter(
        (inv) =>
          inv.familyId === input.familyId &&
          inv.status !== 'void' &&
          inv.periodStart <= input.periodEnd &&
          inv.periodEnd >= input.periodStart
      )
      .map((inv) => inv.id)
  );
  if (overlappingIds.size === 0) return false;
  return input.existingItems.some(
    (item) =>
      overlappingIds.has(item.invoiceId) &&
      item.childId === input.childId &&
      isWeeklyTuitionItem(item)
  );
}

export function hasPfccCopayBilledForFamily(input: {
  familyId: string;
  periodStart: string;
  periodEnd: string;
  existingInvoices: readonly ExistingInvoiceLike[];
}): boolean {
  return input.existingInvoices.some(
    (inv) =>
      inv.familyId === input.familyId &&
      inv.status !== 'void' &&
      inv.billingType === 'pfcc_copay' &&
      inv.periodStart <= input.periodEnd &&
      inv.periodEnd >= input.periodStart
  );
}

export function hasWeeklyRunInvoiceForFamily(input: {
  familyId: string;
  periodStart: string;
  existingInvoices: readonly ExistingInvoiceLike[];
}): boolean {
  return input.existingInvoices.some(
    (inv) =>
      inv.familyId === input.familyId &&
      inv.status !== 'void' &&
      inv.periodStart === input.periodStart &&
      (Boolean(inv.notes?.includes('weekly billing run')) ||
        Boolean(inv.notes?.includes('drop-in hourly billing run')) ||
        inv.status === 'waived')
  );
}
