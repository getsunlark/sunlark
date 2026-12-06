import type { CompliancePack, DrillFrequency } from './schema';

export type ReadinessStatus = 'ok' | 'due_soon' | 'action_needed';

export interface ComplianceReadinessItem {
  key: string;
  label: string;
  status: ReadinessStatus;
  detail: string;
  href: string;
}

export interface ComplianceReadinessInput {
  todayIso: string; // YYYY-MM-DD in center local timezone
  activeChildren: Array<{
    id: string;
    fullLegalName?: string;
    ageGroup?: string;
    immunizationStatus: string;
    allergies?: string | null;
    chronicConditions?: string | null;
    hasHealthCarePlan01236?: boolean | null;
    hasHealthCarePlan?: boolean | null;
    medicalStatementExpiresAt?: string | null;
    sutqScreeningDueAt?: string | null;
    qualityScreeningDueAt?: string | null;
  }>;
  allEmployees: Array<{
    id: string;
    status?: string;
    cprExpiresAt?: string | null;
    bciFbiStatus?: string;
  }>;
  activeShifts: Array<{
    employeeId: string;
    classroom: string;
  }>;
  classroomRatiosInCompliance: boolean;
  outOfRatioClassrooms?: string[];
  safetyDrills: Array<{
    drillType: 'fire' | 'tornado' | 'lockdown' | string;
    drillDate: string; // YYYY-MM-DD
  }>;
}

export interface ComplianceReadinessResult {
  score: number;
  items: ComplianceReadinessItem[];
  fireDoneThisMonth: boolean;
  tornadoDoneThisMonth: boolean;
  tornadoRequiredNow: boolean;
  lockdownDoneThisQuarter: boolean;
  fireDoneThisPeriod: boolean;
  tornadoDoneThisPeriod: boolean;
  lockdownDoneThisPeriod: boolean;
  onSiteCprCovered: boolean;
}

function parseIsoDateUtcMs(isoDate: string | null | undefined): number | null {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}/.test(isoDate)) return null;
  const [y, m, d] = isoDate.slice(0, 10).split('-').map(Number);
  if (!y || !m || !d) return null;
  return Date.UTC(y, m - 1, d);
}

function diffDays(fromIso: string, toIso: string | null | undefined): number | null {
  const fromMs = parseIsoDateUtcMs(fromIso);
  const toMs = parseIsoDateUtcMs(toIso);
  if (fromMs === null || toMs === null) return null;
  return Math.round((toMs - fromMs) / 86_400_000);
}

function hasMeaningfulCondition(val: string | null | undefined): boolean {
  if (!val) return false;
  const normalized = val.trim().toLowerCase();
  return (
    normalized.length > 0 &&
    normalized !== 'none' &&
    normalized !== 'n/a' &&
    normalized !== 'na' &&
    normalized !== 'no'
  );
}

function getQuarter(month1To12: number): number {
  return Math.floor((month1To12 - 1) / 3) + 1;
}

function getHalfYear(month1To12: number): number {
  return month1To12 <= 6 ? 1 : 2;
}

function isDrillDoneForFrequency(
  drills: ComplianceReadinessInput['safetyDrills'],
  drillType: string,
  frequency: DrillFrequency,
  todayIso: string
): boolean {
  if (frequency === 'none') return true;

  const todayPrefixMonth = todayIso.slice(0, 7);
  const todayYear = Number(todayIso.slice(0, 4));
  const todayMonth = Number(todayIso.slice(5, 7));
  const todayQuarter = getQuarter(todayMonth);
  const todayHalf = getHalfYear(todayMonth);

  return drills.some((d) => {
    if (d.drillType !== drillType || !/^\d{4}-\d{2}-\d{2}/.test(d.drillDate)) {
      return false;
    }
    const dy = Number(d.drillDate.slice(0, 4));
    const dm = Number(d.drillDate.slice(5, 7));

    switch (frequency) {
      case 'monthly':
        return d.drillDate.slice(0, 7) === todayPrefixMonth;
      case 'quarterly':
        return dy === todayYear && getQuarter(dm) === todayQuarter;
      case 'semi_annual':
        return dy === todayYear && getHalfYear(dm) === todayHalf;
      case 'annual':
        return dy === todayYear;
    }
  });
}

/**
 * Pure, deterministic multistate inspection readiness evaluator.
 * Takes center-local `todayIso` (YYYY-MM-DD) and a validated `CompliancePack`.
 */
export function computeComplianceReadiness(
  input: ComplianceReadinessInput,
  pack: CompliancePack
): ComplianceReadinessResult {
  const todayMonth = Number(input.todayIso.slice(5, 7));
  const todayQuarter = getQuarter(todayMonth);

  // 1. Live Classroom Ratios
  const ratiosItem: ComplianceReadinessItem = input.classroomRatiosInCompliance
    ? {
        key: 'ratios',
        label: `Live Classroom Ratios (${pack.citations.ratios})`,
        status: 'ok',
        detail: `All active classrooms are within ${pack.agencyShortName} staff-to-child ratios.`,
        href: '/dashboard#ratios',
      }
    : {
        key: 'ratios',
        label: `Live Classroom Ratios (${pack.citations.ratios})`,
        status: 'action_needed',
        detail:
          input.outOfRatioClassrooms && input.outOfRatioClassrooms.length > 0
            ? `Ratio alert in: ${input.outOfRatioClassrooms.join(', ')}. Transfer float staff immediately.`
            : `One or more classrooms exceed ${pack.agencyShortName} staff-to-child ratio limits.`,
        href: '/dashboard#ratios',
      };

  // 2. On-Site CPR / First Aid Coverage
  const cprWarningDays = pack.staff.cprWarningDays;
  const empMap = new Map(input.allEmployees.map((e) => [e.id, e]));
  const isCprCurrent = (cprExpiresAt: string | null | undefined): boolean => {
    const days = diffDays(input.todayIso, cprExpiresAt);
    return days !== null && days >= 0;
  };
  const isCprExpiringSoon = (cprExpiresAt: string | null | undefined): boolean => {
    const days = diffDays(input.todayIso, cprExpiresAt);
    return days !== null && days >= 0 && days <= cprWarningDays;
  };

  let onSiteCprCovered = false;
  let cprItem: ComplianceReadinessItem;

  if (input.activeShifts.length > 0) {
    const clockedInWithCurrentCpr = input.activeShifts
      .map((s) => empMap.get(s.employeeId))
      .filter((e): e is NonNullable<typeof e> => e !== undefined && isCprCurrent(e.cprExpiresAt));

    onSiteCprCovered = clockedInWithCurrentCpr.length > 0;
    if (!onSiteCprCovered) {
      cprItem = {
        key: 'on_site_cpr',
        label: `On-Site CPR & First Aid Coverage (${pack.citations.cpr})`,
        status: 'action_needed',
        detail: 'No clocked-in staff member currently holds an unexpired CPR/First Aid certification.',
        href: '/staff',
      };
    } else {
      const allExpiringSoon = clockedInWithCurrentCpr.every((e) => isCprExpiringSoon(e.cprExpiresAt));
      cprItem = allExpiringSoon
        ? {
            key: 'on_site_cpr',
            label: `On-Site CPR & First Aid Coverage (${pack.citations.cpr})`,
            status: 'due_soon',
            detail: `${clockedInWithCurrentCpr.length} on-site staff covered, but CPR certification expires within ${cprWarningDays} days.`,
            href: '/staff',
          }
        : {
            key: 'on_site_cpr',
            label: `On-Site CPR & First Aid Coverage (${pack.citations.cpr})`,
            status: 'ok',
            detail: `${clockedInWithCurrentCpr.length} clocked-in staff member(s) with current CPR/First Aid on site.`,
            href: '/staff',
          };
    }
  } else {
    const activeRoster = input.allEmployees.filter((e) => !e.status || e.status === 'active');
    const rosterWithCurrentCpr = activeRoster.filter((e) => isCprCurrent(e.cprExpiresAt));
    onSiteCprCovered = rosterWithCurrentCpr.length > 0;
    if (!onSiteCprCovered) {
      cprItem = {
        key: 'on_site_cpr',
        label: `On-Site CPR & First Aid Coverage (${pack.citations.cpr})`,
        status: 'action_needed',
        detail: 'No active staff on roster have a current CPR/First Aid expiration date on file.',
        href: '/staff',
      };
    } else {
      cprItem = {
        key: 'on_site_cpr',
        label: `On-Site CPR & First Aid Coverage (${pack.citations.cpr})`,
        status: 'ok',
        detail: `${rosterWithCurrentCpr.length} active staff member(s) have current CPR/First Aid (no shifts clocked in yet).`,
        href: '/staff',
      };
    }
  }

  // 3. Safety Drills
  const fireDoneThisMonth = isDrillDoneForFrequency(
    input.safetyDrills,
    'fire',
    'monthly',
    input.todayIso
  );
  const tornadoDoneThisMonth = isDrillDoneForFrequency(
    input.safetyDrills,
    'tornado',
    'monthly',
    input.todayIso
  );
  const lockdownDoneThisQuarter = isDrillDoneForFrequency(
    input.safetyDrills,
    'lockdown',
    'quarterly',
    input.todayIso
  );

  const fireDoneThisPeriod = isDrillDoneForFrequency(
    input.safetyDrills,
    'fire',
    pack.drills.fire.frequency,
    input.todayIso
  );
  const tornadoRequiredNow =
    pack.drills.tornado.frequency !== 'none' &&
    (!pack.drills.tornado.activeMonths || pack.drills.tornado.activeMonths.includes(todayMonth));
  const tornadoDoneThisPeriod = tornadoRequiredNow
    ? isDrillDoneForFrequency(
        input.safetyDrills,
        'tornado',
        pack.drills.tornado.frequency,
        input.todayIso
      )
    : false;
  const lockdownDoneThisPeriod = isDrillDoneForFrequency(
    input.safetyDrills,
    'lockdown',
    pack.drills.lockdown.frequency,
    input.todayIso
  );

  const missingDrills: string[] = [];
  if (pack.drills.fire.frequency !== 'none' && !fireDoneThisPeriod) {
    missingDrills.push(pack.drills.fire.label);
  }
  if (tornadoRequiredNow && !tornadoDoneThisPeriod) {
    missingDrills.push(pack.drills.tornado.label);
  }
  if (pack.drills.lockdown.frequency !== 'none' && !lockdownDoneThisPeriod) {
    missingDrills.push(
      pack.drills.lockdown.frequency === 'quarterly'
        ? `Q${todayQuarter} Lockdown`
        : pack.drills.lockdown.label
    );
  }

  const lockdownCompletedSummary =
    pack.drills.lockdown.frequency === 'quarterly'
      ? `Q${todayQuarter} Lockdown`
      : pack.drills.lockdown.label;

  const drillsItem: ComplianceReadinessItem =
    missingDrills.length === 0
      ? {
          key: 'safety_drills',
          label: `Safety Drills Log (${pack.citations.drills})`,
          status: 'ok',
          detail: tornadoRequiredNow
            ? `${pack.drills.fire.label}, ${pack.drills.tornado.label}, and ${lockdownCompletedSummary} drills are logged.`
            : `${pack.drills.fire.label} and ${lockdownCompletedSummary} drills are logged (seasonal weather drills not required this month).`,
          href: '/attendance#drills',
        }
      : {
          key: 'safety_drills',
          label: `Safety Drills Log (${pack.citations.drills})`,
          status: 'action_needed',
          detail: `Due now: ${missingDrills.join(', ')}.`,
          href: '/attendance#drills',
        };

  // 4. Child Immunizations
  const graceDays = pack.childHealth.immunizationGraceDays;
  const pendingImm = input.activeChildren.filter((c) => c.immunizationStatus === 'pending_30d');
  const immunizationsItem: ComplianceReadinessItem =
    pendingImm.length === 0
      ? {
          key: 'immunizations',
          label: `Child Immunizations (${pack.citations.immunizations})`,
          status: 'ok',
          detail: 'All active scholars have complete or exempt immunization records.',
          href: '/enrollment',
        }
      : {
          key: 'immunizations',
          label: `Child Immunizations (${pack.citations.immunizations})`,
          status: 'due_soon',
          detail: `${pendingImm.length} scholar(s) still within ${graceDays}-day pending immunization window.`,
          href: '/enrollment',
        };

  // 5. Physician Medical Statements
  const medEligible = pack.childHealth.medicalSchoolAgeExempt
    ? input.activeChildren.filter((c) => c.ageGroup !== 'school_age')
    : input.activeChildren;

  let medExpired = 0;
  let medDueSoon = 0;
  for (const child of medEligible) {
    const days = diffDays(input.todayIso, child.medicalStatementExpiresAt);
    if (days === null) continue;
    if (days < 0) medExpired++;
    else if (days <= 30) medDueSoon++;
  }

  const medLabel = `${pack.forms.medicalStatement} Medical Statements (${pack.childHealth.medicalRenewalMonths}-Mo Renewal)`;
  const medicalItem: ComplianceReadinessItem =
    medExpired > 0
      ? {
          key: 'medical_statements',
          label: medLabel,
          status: 'action_needed',
          detail: `${medExpired} expired medical statement(s)${medDueSoon > 0 ? ` and ${medDueSoon} due within 30 days` : ''}.`,
          href: '/enrollment',
        }
      : medDueSoon > 0
        ? {
            key: 'medical_statements',
            label: medLabel,
            status: 'due_soon',
            detail: `${medDueSoon} scholar medical statement(s) expiring within 30 days.`,
            href: '/enrollment',
          }
        : {
            key: 'medical_statements',
            label: medLabel,
            status: 'ok',
            detail: `All tracked ${pack.forms.medicalStatement} physician medical statements are current.`,
            href: '/enrollment',
          };

  // 6. Written Health Care Plans for Allergies / Chronic Conditions
  const missingHealthPlan = input.activeChildren.filter(
    (c) =>
      (hasMeaningfulCondition(c.allergies) || hasMeaningfulCondition(c.chronicConditions)) &&
      !(c.hasHealthCarePlan ?? c.hasHealthCarePlan01236)
  );

  const healthPlanLabel = `${pack.forms.healthCarePlan} Allergy & Chronic Care Plans`;
  const healthPlanItem: ComplianceReadinessItem =
    missingHealthPlan.length === 0
      ? {
          key: 'health_care_plans',
          label: healthPlanLabel,
          status: 'ok',
          detail: `All scholars with allergies or chronic conditions have a signed ${pack.forms.healthCarePlan} plan on file.`,
          href: '/emergency-binder',
        }
      : {
          key: 'health_care_plans',
          label: healthPlanLabel,
          status: 'action_needed',
          detail: `${missingHealthPlan.length} scholar(s) with allergies/chronic conditions missing a signed ${pack.forms.healthCarePlan} plan.`,
          href: '/emergency-binder',
        };

  const items: ComplianceReadinessItem[] = [
    ratiosItem,
    cprItem,
    drillsItem,
    immunizationsItem,
    medicalItem,
    healthPlanItem,
  ];

  // 7. Optional Quality Program Developmental Screenings (omitted when qualityProgram.enabled === false)
  if (pack.qualityProgram.enabled) {
    let qualityOverdue = 0;
    let qualityDueSoon = 0;
    for (const child of input.activeChildren) {
      const dueAt = child.qualityScreeningDueAt ?? child.sutqScreeningDueAt;
      const days = diffDays(input.todayIso, dueAt);
      if (days === null) continue;
      if (days < 0) qualityOverdue++;
      else if (days <= 30) qualityDueSoon++;
    }

    const qShort = pack.qualityProgram.shortName || pack.qualityProgram.name;
    const qualityItem: ComplianceReadinessItem =
      qualityOverdue > 0
        ? {
            key: 'quality_screenings',
            label: pack.qualityProgram.screeningLabel,
            status: 'action_needed',
            detail: `${qualityOverdue} overdue ${qShort} screening(s)${qualityDueSoon > 0 ? ` and ${qualityDueSoon} due within 30 days` : ''}.`,
            href: '/enrollment',
          }
        : qualityDueSoon > 0
          ? {
              key: 'quality_screenings',
              label: pack.qualityProgram.screeningLabel,
              status: 'due_soon',
              detail: `${qualityDueSoon} scholar ${qShort} screening(s) due within 30 days.`,
              href: '/enrollment',
            }
          : {
              key: 'quality_screenings',
              label: pack.qualityProgram.screeningLabel,
              status: 'ok',
              detail: `All tracked ${qShort} developmental screenings are up to date.`,
              href: '/enrollment',
            };

    items.push(qualityItem);
  }

  const earned = items.reduce((sum, item) => {
    if (item.status === 'ok') return sum + 1;
    if (item.status === 'due_soon') return sum + 0.5;
    return sum;
  }, 0);

  const score = Math.round((earned / items.length) * 100);

  return {
    score,
    items,
    fireDoneThisMonth,
    tornadoDoneThisMonth,
    tornadoRequiredNow,
    lockdownDoneThisQuarter,
    fireDoneThisPeriod,
    tornadoDoneThisPeriod,
    lockdownDoneThisPeriod,
    onSiteCprCovered,
  };
}
