/**
 * Ohio DCY (OAC Chapter 5180:2-12) & Step Up To Quality (SUTQ) Inspection Readiness Evaluator.
 * Pure, deterministic function — takes center local `todayIso` (YYYY-MM-DD) so it never
 * depends on Cloudflare Worker UTC wall-clock time.
 */

export type ReadinessStatus = 'ok' | 'due_soon' | 'action_needed';

export interface OhioReadinessItem {
  key: string;
  label: string;
  status: ReadinessStatus;
  detail: string;
  href: string;
}

export interface OhioReadinessInput {
  todayIso: string; // YYYY-MM-DD in center local timezone
  activeChildren: Array<{
    id: string;
    fullLegalName?: string;
    ageGroup?: string;
    immunizationStatus: string;
    allergies?: string | null;
    chronicConditions?: string | null;
    hasHealthCarePlan01236?: boolean | null;
    medicalStatementExpiresAt?: string | null;
    sutqScreeningDueAt?: string | null;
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

export interface OhioReadinessResult {
  score: number;
  items: OhioReadinessItem[];
  fireDoneThisMonth: boolean;
  tornadoDoneThisMonth: boolean;
  tornadoRequiredNow: boolean;
  lockdownDoneThisQuarter: boolean;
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
  return normalized.length > 0 && normalized !== 'none' && normalized !== 'n/a' && normalized !== 'na' && normalized !== 'no';
}

function getQuarter(month1To12: number): number {
  return Math.floor((month1To12 - 1) / 3) + 1;
}

export function computeOhioReadiness(input: OhioReadinessInput): OhioReadinessResult {
  const todayPrefixMonth = input.todayIso.slice(0, 7); // YYYY-MM
  const todayYear = Number(input.todayIso.slice(0, 4));
  const todayMonth = Number(input.todayIso.slice(5, 7));
  const todayQuarter = getQuarter(todayMonth);

  // 1. Live Classroom Ratios (OAC 5180:2-12-18)
  const ratiosItem: OhioReadinessItem = input.classroomRatiosInCompliance
    ? {
        key: 'ratios',
        label: 'Live Classroom Ratios (OAC 5180:2-12-18)',
        status: 'ok',
        detail: 'All active classrooms are within Ohio DCY staff-to-child ratios.',
        href: '/dashboard#ratios',
      }
    : {
        key: 'ratios',
        label: 'Live Classroom Ratios (OAC 5180:2-12-18)',
        status: 'action_needed',
        detail:
          input.outOfRatioClassrooms && input.outOfRatioClassrooms.length > 0
            ? `Ratio alert in: ${input.outOfRatioClassrooms.join(', ')}. Transfer float staff immediately.`
            : 'One or more classrooms exceed Ohio DCY staff-to-child ratio limits.',
        href: '/dashboard#ratios',
      };

  // 2. On-Site CPR / First Aid Coverage (OAC 5180:2-12-10)
  const empMap = new Map(input.allEmployees.map((e) => [e.id, e]));
  const isCprCurrent = (cprExpiresAt: string | null | undefined): boolean => {
    const days = diffDays(input.todayIso, cprExpiresAt);
    return days !== null && days >= 0;
  };
  const isCprExpiringSoon = (cprExpiresAt: string | null | undefined): boolean => {
    const days = diffDays(input.todayIso, cprExpiresAt);
    return days !== null && days >= 0 && days <= 30;
  };

  let onSiteCprCovered = false;
  let cprItem: OhioReadinessItem;

  if (input.activeShifts.length > 0) {
    const clockedInWithCurrentCpr = input.activeShifts
      .map((s) => empMap.get(s.employeeId))
      .filter((e): e is NonNullable<typeof e> => e !== undefined && isCprCurrent(e.cprExpiresAt));

    onSiteCprCovered = clockedInWithCurrentCpr.length > 0;
    if (!onSiteCprCovered) {
      cprItem = {
        key: 'on_site_cpr',
        label: 'On-Site CPR & First Aid Coverage (OAC 5180:2-12-10)',
        status: 'action_needed',
        detail: 'No clocked-in staff member currently holds an unexpired CPR/First Aid certification.',
        href: '/staff',
      };
    } else {
      const allExpiringSoon = clockedInWithCurrentCpr.every((e) => isCprExpiringSoon(e.cprExpiresAt));
      cprItem = allExpiringSoon
        ? {
            key: 'on_site_cpr',
            label: 'On-Site CPR & First Aid Coverage (OAC 5180:2-12-10)',
            status: 'due_soon',
            detail: `${clockedInWithCurrentCpr.length} on-site staff covered, but CPR certification expires within 30 days.`,
            href: '/staff',
          }
        : {
            key: 'on_site_cpr',
            label: 'On-Site CPR & First Aid Coverage (OAC 5180:2-12-10)',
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
        label: 'On-Site CPR & First Aid Coverage (OAC 5180:2-12-10)',
        status: 'action_needed',
        detail: 'No active staff on roster have a current CPR/First Aid expiration date on file.',
        href: '/staff',
      };
    } else {
      cprItem = {
        key: 'on_site_cpr',
        label: 'On-Site CPR & First Aid Coverage (OAC 5180:2-12-10)',
        status: 'ok',
        detail: `${rosterWithCurrentCpr.length} active staff member(s) have current CPR/First Aid (no shifts clocked in yet).`,
        href: '/staff',
      };
    }
  }

  // 3. Safety Drills (OAC 5180:2-12-16)
  // Fire: monthly; Tornado/Weather: monthly March–September; Lockdown: once per calendar quarter
  const fireDoneThisMonth = input.safetyDrills.some(
    (d) => d.drillType === 'fire' && d.drillDate.slice(0, 7) === todayPrefixMonth
  );
  const tornadoRequiredNow = todayMonth >= 3 && todayMonth <= 9;
  const tornadoDoneThisMonth = input.safetyDrills.some(
    (d) => d.drillType === 'tornado' && d.drillDate.slice(0, 7) === todayPrefixMonth
  );
  const lockdownDoneThisQuarter = input.safetyDrills.some((d) => {
    if (d.drillType !== 'lockdown' || !/^\d{4}-\d{2}-\d{2}/.test(d.drillDate)) return false;
    const dy = Number(d.drillDate.slice(0, 4));
    const dm = Number(d.drillDate.slice(5, 7));
    return dy === todayYear && getQuarter(dm) === todayQuarter;
  });

  const missingDrills: string[] = [];
  if (!fireDoneThisMonth) missingDrills.push('Monthly Fire');
  if (tornadoRequiredNow && !tornadoDoneThisMonth) missingDrills.push('Monthly Tornado (Mar–Sep)');
  if (!lockdownDoneThisQuarter) missingDrills.push(`Q${todayQuarter} Lockdown`);

  const drillsItem: OhioReadinessItem =
    missingDrills.length === 0
      ? {
          key: 'safety_drills',
          label: 'Safety Drills Log (OAC 5180:2-12-16)',
          status: 'ok',
          detail: tornadoRequiredNow
            ? `Fire, Tornado, and Q${todayQuarter} Lockdown drills are logged.`
            : `Monthly Fire and Q${todayQuarter} Lockdown drills are logged (Tornado resumes in March).`,
          href: '/attendance#drills',
        }
      : {
          key: 'safety_drills',
          label: 'Safety Drills Log (OAC 5180:2-12-16)',
          status: 'action_needed',
          detail: `Due now: ${missingDrills.join(', ')}.`,
          href: '/attendance#drills',
        };

  // 4. 30-Day Immunizations (OAC 5180:2-12-15)
  const pendingImm = input.activeChildren.filter((c) => c.immunizationStatus === 'pending_30d');
  const immunizationsItem: OhioReadinessItem =
    pendingImm.length === 0
      ? {
          key: 'immunizations',
          label: 'Child Immunizations (OAC 5180:2-12-15)',
          status: 'ok',
          detail: 'All active scholars have complete or exempt immunization records.',
          href: '/enrollment',
        }
      : {
          key: 'immunizations',
          label: 'Child Immunizations (OAC 5180:2-12-15)',
          status: 'due_soon',
          detail: `${pendingImm.length} scholar(s) still within 30-day pending immunization window.`,
          href: '/enrollment',
        };

  // 5. DCY 01305 Physician Medical Statements (13-Month Renewal; School-Age exempt)
  const medEligible = input.activeChildren.filter((c) => c.ageGroup !== 'school_age');
  let medExpired = 0;
  let medDueSoon = 0;
  for (const child of medEligible) {
    const days = diffDays(input.todayIso, child.medicalStatementExpiresAt);
    if (days === null) continue;
    if (days < 0) medExpired++;
    else if (days <= 30) medDueSoon++;
  }

  const medicalItem: OhioReadinessItem =
    medExpired > 0
      ? {
          key: 'medical_statements',
          label: 'DCY 01305 Medical Statements (13-Mo Renewal)',
          status: 'action_needed',
          detail: `${medExpired} expired medical statement(s)${medDueSoon > 0 ? ` and ${medDueSoon} due within 30 days` : ''}.`,
          href: '/enrollment',
        }
      : medDueSoon > 0
        ? {
            key: 'medical_statements',
            label: 'DCY 01305 Medical Statements (13-Mo Renewal)',
            status: 'due_soon',
            detail: `${medDueSoon} scholar medical statement(s) expiring within 30 days.`,
            href: '/enrollment',
          }
        : {
            key: 'medical_statements',
            label: 'DCY 01305 Medical Statements (13-Mo Renewal)',
            status: 'ok',
            detail: 'All tracked DCY 01305 physician medical statements are current.',
            href: '/enrollment',
          };

  // 6. DCY 01236 Written Health Care Plans for Allergies / Chronic Conditions (OAC 5180:2-12-25)
  const missingHealthPlan = input.activeChildren.filter(
    (c) => (hasMeaningfulCondition(c.allergies) || hasMeaningfulCondition(c.chronicConditions)) && !c.hasHealthCarePlan01236
  );

  const healthPlanItem: OhioReadinessItem =
    missingHealthPlan.length === 0
      ? {
          key: 'health_care_plans',
          label: 'DCY 01236 Allergy & Chronic Care Plans',
          status: 'ok',
          detail: 'All scholars with allergies or chronic conditions have a signed DCY 01236 plan on file.',
          href: '/emergency-binder',
        }
      : {
          key: 'health_care_plans',
          label: 'DCY 01236 Allergy & Chronic Care Plans',
          status: 'action_needed',
          detail: `${missingHealthPlan.length} scholar(s) with allergies/chronic conditions missing a signed DCY 01236 plan.`,
          href: '/emergency-binder',
        };

  // 7. SUTQ Developmental Screenings (60-Day / Annual)
  let sutqOverdue = 0;
  let sutqDueSoon = 0;
  for (const child of input.activeChildren) {
    const days = diffDays(input.todayIso, child.sutqScreeningDueAt);
    if (days === null) continue;
    if (days < 0) sutqOverdue++;
    else if (days <= 30) sutqDueSoon++;
  }

  const sutqItem: OhioReadinessItem =
    sutqOverdue > 0
      ? {
          key: 'sutq_screenings',
          label: 'SUTQ Developmental Screenings (60-Day / Annual)',
          status: 'action_needed',
          detail: `${sutqOverdue} overdue SUTQ screening(s)${sutqDueSoon > 0 ? ` and ${sutqDueSoon} due within 30 days` : ''}.`,
          href: '/enrollment',
        }
      : sutqDueSoon > 0
        ? {
            key: 'sutq_screenings',
            label: 'SUTQ Developmental Screenings (60-Day / Annual)',
            status: 'due_soon',
            detail: `${sutqDueSoon} scholar SUTQ screening(s) due within 30 days.`,
            href: '/enrollment',
          }
        : {
            key: 'sutq_screenings',
            label: 'SUTQ Developmental Screenings (60-Day / Annual)',
            status: 'ok',
            detail: 'All tracked SUTQ developmental screenings are up to date.',
            href: '/enrollment',
          };

  const items: OhioReadinessItem[] = [
    ratiosItem,
    cprItem,
    drillsItem,
    immunizationsItem,
    medicalItem,
    healthPlanItem,
    sutqItem,
  ];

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
    onSiteCprCovered,
  };
}
