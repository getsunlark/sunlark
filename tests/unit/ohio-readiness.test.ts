import { describe, expect, it } from 'bun:test';
import type { AppDb } from '@/db';
import {
  canRoleAccessTable,
  ScopedDb,
  ScopedDbForbiddenError,
  type ManagedTableName,
} from '@/db/scoped';
import { computeOhioReadiness, type OhioReadinessInput } from '@/lib/ohio-readiness';

const FAKE_DB = {} as unknown as AppDb;

function makeCompliantSummerInput(): OhioReadinessInput {
  return {
    todayIso: '2026-07-15',
    activeChildren: [
      {
        id: 'child-1',
        fullLegalName: 'Noah Carter',
        ageGroup: 'infant',
        immunizationStatus: 'complete',
        allergies: 'Peanuts',
        chronicConditions: null,
        hasHealthCarePlan01236: true,
        medicalStatementExpiresAt: '2027-02-01',
        sutqScreeningDueAt: '2026-10-01',
      },
      {
        id: 'child-2',
        fullLegalName: 'Ava Brooks',
        ageGroup: 'school_age',
        immunizationStatus: 'complete',
        allergies: 'None',
        chronicConditions: null,
        hasHealthCarePlan01236: false,
        medicalStatementExpiresAt: '2025-01-01', // School-Age is exempt from DCY 01305
        sutqScreeningDueAt: null,
      },
    ],
    allEmployees: [
      { id: 'emp-1', status: 'active', cprExpiresAt: '2027-06-01', bciFbiStatus: 'cleared' },
    ],
    activeShifts: [{ employeeId: 'emp-1', classroom: 'Infants' }],
    classroomRatiosInCompliance: true,
    safetyDrills: [
      { drillType: 'fire', drillDate: '2026-07-05' },
      { drillType: 'tornado', drillDate: '2026-07-08' },
      { drillType: 'lockdown', drillDate: '2026-07-10' },
    ],
  };
}

describe('computeOhioReadiness — Ohio DCY & SUTQ Readiness Score', () => {
  it('returns 100% score when all Ohio DCY & SUTQ requirements are met in tornado season', () => {
    const result = computeOhioReadiness(makeCompliantSummerInput());

    expect(result.score).toBe(100);
    expect(result.fireDoneThisMonth).toBe(true);
    expect(result.tornadoRequiredNow).toBe(true);
    expect(result.tornadoDoneThisMonth).toBe(true);
    expect(result.lockdownDoneThisQuarter).toBe(true);
    expect(result.onSiteCprCovered).toBe(true);
    expect(result.items.every((item) => item.status === 'ok')).toBe(true);
  });

  it('does not require tornado drills outside March–September (e.g. December)', () => {
    const input = makeCompliantSummerInput();
    input.todayIso = '2026-12-05';
    input.activeChildren[0].sutqScreeningDueAt = '2027-03-01';
    input.safetyDrills = [
      { drillType: 'fire', drillDate: '2026-12-01' },
      { drillType: 'lockdown', drillDate: '2026-10-15' }, // Same Q4
    ];

    const result = computeOhioReadiness(input);

    expect(result.tornadoRequiredNow).toBe(false);
    expect(result.tornadoDoneThisMonth).toBe(false);
    expect(result.fireDoneThisMonth).toBe(true);
    expect(result.lockdownDoneThisQuarter).toBe(true);
    expect(result.score).toBe(100);
  });

  it('flags missing safety drills, out-of-ratio rooms, and missing on-site CPR coverage', () => {
    const input = makeCompliantSummerInput();
    input.classroomRatiosInCompliance = false;
    input.outOfRatioClassrooms = ['Infants'];
    input.allEmployees = [{ id: 'emp-1', status: 'active', cprExpiresAt: '2026-01-01' }];
    input.safetyDrills = [];

    const result = computeOhioReadiness(input);

    expect(result.onSiteCprCovered).toBe(false);
    expect(result.fireDoneThisMonth).toBe(false);
    expect(result.tornadoDoneThisMonth).toBe(false);
    expect(result.lockdownDoneThisQuarter).toBe(false);
    expect(result.score).toBeLessThan(65);

    const byKey = new Map(result.items.map((i) => [i.key, i]));
    expect(byKey.get('ratios')?.status).toBe('action_needed');
    expect(byKey.get('ratios')?.detail).toContain('Infants');
    expect(byKey.get('on_site_cpr')?.status).toBe('action_needed');
    expect(byKey.get('safety_drills')?.status).toBe('action_needed');
  });

  it('detects missing DCY 01236 allergy plans, expired DCY 01305 medical statements, and overdue SUTQ screenings', () => {
    const input = makeCompliantSummerInput();
    input.activeChildren = [
      {
        id: 'child-1',
        fullLegalName: 'Noah Carter',
        ageGroup: 'toddler',
        immunizationStatus: 'pending_30d',
        allergies: 'Tree nuts',
        chronicConditions: null,
        hasHealthCarePlan01236: false,
        medicalStatementExpiresAt: '2026-07-01', // expired before 2026-07-15
        sutqScreeningDueAt: '2026-07-10', // overdue
      },
    ];

    const result = computeOhioReadiness(input);
    const byKey = new Map(result.items.map((i) => [i.key, i]));

    expect(byKey.get('immunizations')?.status).toBe('due_soon');
    expect(byKey.get('medical_statements')?.status).toBe('action_needed');
    expect(byKey.get('health_care_plans')?.status).toBe('action_needed');
    expect(byKey.get('sutq_screenings')?.status).toBe('action_needed');
    expect(result.score).toBeLessThan(60);
  });

  it('marks upcoming 30-day medical statements, SUTQ screenings, and expiring CPR as due_soon', () => {
    const input = makeCompliantSummerInput();
    input.allEmployees = [{ id: 'emp-1', status: 'active', cprExpiresAt: '2026-08-01' }]; // 17 days away
    input.activeChildren[0].medicalStatementExpiresAt = '2026-08-10'; // 26 days away
    input.activeChildren[0].sutqScreeningDueAt = '2026-08-05'; // 21 days away

    const result = computeOhioReadiness(input);
    const byKey = new Map(result.items.map((i) => [i.key, i]));

    expect(result.onSiteCprCovered).toBe(true);
    expect(byKey.get('on_site_cpr')?.status).toBe('due_soon');
    expect(byKey.get('medical_statements')?.status).toBe('due_soon');
    expect(byKey.get('sutq_screenings')?.status).toBe('due_soon');
    expect(result.score).toBeGreaterThan(70);
    expect(result.score).toBeLessThan(100);
  });
});

describe('ScopedDb — New Ohio Compliance & Messaging Tables Policy Matrix', () => {
  const newTables: ManagedTableName[] = ['safety_drills', 'family_messages', 'care_log_reactions'];

  it('grants owner and admin full R/W access to all 3 new tables', () => {
    for (const role of ['owner', 'admin'] as const) {
      const scoped = new ScopedDb(FAKE_DB, { organizationId: 'org-1', role, userId: 'u-1' });
      for (const table of newTables) {
        expect(canRoleAccessTable(role, table, 'read')).toBe(true);
        expect(canRoleAccessTable(role, table, 'write')).toBe(true);
        expect(() => scoped.read(table)).not.toThrow();
        expect(() => scoped.write(table)).not.toThrow();
      }
    }
  });

  it('grants staff R/W on safety_drills & family_messages and read-only on care_log_reactions', () => {
    const staffScoped = new ScopedDb(FAKE_DB, { organizationId: 'org-1', role: 'staff', userId: 'u-staff' });

    expect(() => staffScoped.read('safety_drills')).not.toThrow();
    expect(() => staffScoped.write('safety_drills')).not.toThrow();
    expect(() => staffScoped.read('family_messages')).not.toThrow();
    expect(() => staffScoped.write('family_messages')).not.toThrow();
    expect(() => staffScoped.read('care_log_reactions')).not.toThrow();
    expect(() => staffScoped.write('care_log_reactions')).toThrow(ScopedDbForbiddenError);
  });

  it('grants parent R/W on family_messages & care_log_reactions and blocks safety_drills', () => {
    const parentScoped = new ScopedDb(FAKE_DB, {
      organizationId: 'org-1',
      role: 'parent',
      userId: 'u-parent',
      familyId: 'fam-1',
    });

    expect(() => parentScoped.read('family_messages')).not.toThrow();
    expect(() => parentScoped.write('family_messages')).not.toThrow();
    expect(() => parentScoped.read('care_log_reactions')).not.toThrow();
    expect(() => parentScoped.write('care_log_reactions')).not.toThrow();
    expect(() => parentScoped.read('safety_drills')).toThrow(ScopedDbForbiddenError);
    expect(() => parentScoped.write('safety_drills')).toThrow(ScopedDbForbiddenError);
  });

  it('blocks kiosk from all 3 new tables', () => {
    const kioskScoped = new ScopedDb(FAKE_DB, { organizationId: 'org-1', role: 'kiosk' });

    for (const table of newTables) {
      expect(canRoleAccessTable('kiosk', table, 'read')).toBe(false);
      expect(canRoleAccessTable('kiosk', table, 'write')).toBe(false);
      expect(() => kioskScoped.read(table)).toThrow(ScopedDbForbiddenError);
      expect(() => kioskScoped.write(table)).toThrow(ScopedDbForbiddenError);
    }
  });
});
