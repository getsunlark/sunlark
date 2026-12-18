import { TUITION_RATES_CENTS, formatMoney, type AgeGroup } from '@/lib/rules';

export type ChildBillingPlan = 'weekly' | 'hourly';

export interface RateSettingsLike {
  infantWeeklyCents: number;
  toddlerWeeklyCents: number;
  preschoolWeeklyCents: number;
  schoolAgeWeeklyCents: number;
  infantHourlyCents: number;
  toddlerHourlyCents: number;
  preschoolHourlyCents: number;
  schoolAgeHourlyCents: number;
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
  };
  familyBillingFrequency?: string | null;
  weeklyScheduledHours?: number | null;
  logs: AttendanceDurationLog[];
  settings?: RateSettingsLike | null;
  periodStart: string;
  periodEnd: string;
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
 * - Drop-In (`hourly`): bills rounded attended hours * hourly rate only (0 if no attended hours).
 * - Weekly (`weekly`): bills flat weekly rate + hourly charges for attended hours beyond signed schedule.
 */
export function computeChildPeriodCharges(input: ComputeChildPeriodChargesInput): {
  plan: ChildBillingPlan;
  attendedHours: number;
  scheduledHours: number;
  extraHours: number;
  lines: ComputedInvoiceLine[];
} {
  const { child, familyBillingFrequency, weeklyScheduledHours, logs, settings, periodStart, periodEnd } = input;
  const plan = resolveChildBillingPlan(child.billingPlan, familyBillingFrequency);
  const attendedHours = roundMinutesToQuarterHours(computeAttendedMinutes(logs));
  const scheduledHours = weeklyScheduledHours && weeklyScheduledHours > 0 ? weeklyScheduledHours : 40;
  const hourlyCents = hourlyRateForAge(child.ageGroup, settings);
  const weeklyCents = weeklyRateForAge(child.ageGroup, settings);
  const ageLabel = TUITION_RATES_CENTS[child.ageGroup].label;

  if (plan === 'hourly') {
    if (attendedHours <= 0) {
      return { plan, attendedHours: 0, scheduledHours: 0, extraHours: 0, lines: [] };
    }
    const amountCents = Math.round(attendedHours * hourlyCents);
    return {
      plan,
      attendedHours,
      scheduledHours: 0,
      extraHours: 0,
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

  const lines: ComputedInvoiceLine[] = [
    {
      childId: child.id,
      kind: 'weekly_tuition',
      description: `Weekly ${ageLabel} Tuition — ${child.fullLegalName} (${periodStart} to ${periodEnd})`,
      quantity: 1,
      unitPriceCents: weeklyCents,
      amountCents: weeklyCents,
      accountCode: '4000',
    },
  ];

  const extraHours = Math.max(0, roundQuarterHours(attendedHours - scheduledHours));
  if (extraHours > 0) {
    const extraCents = Math.round(extraHours * hourlyCents);
    lines.push({
      childId: child.id,
      kind: 'extra_hours',
      description: `Extra Care Hours over ${formatHours(scheduledHours)}h Schedule (${ageLabel} · ${formatHours(extraHours)} hrs @ ${formatMoney(hourlyCents)}/hr) — ${child.fullLegalName} (${periodStart} to ${periodEnd})`,
      quantity: 1,
      unitPriceCents: extraCents,
      amountCents: extraCents,
      accountCode: '4000',
    });
  }

  return {
    plan,
    attendedHours,
    scheduledHours,
    extraHours,
    lines,
  };
}
