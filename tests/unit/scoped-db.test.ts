import { describe, expect, it } from 'bun:test';
import {
  canRoleAccessTable,
  normalizeScopedRole,
  ScopedDb,
  ScopedDbForbiddenError,
  type ManagedTableName,
} from '@/db/scoped';
import type { AppDb } from '@/db';

const FAKE_DB = {} as unknown as AppDb;

describe('ScopedDb — Application-Level RLS Policy Matrix', () => {
  it('normalizes unknown member roles safely to least-privilege staff', () => {
    expect(normalizeScopedRole('owner')).toBe('owner');
    expect(normalizeScopedRole('admin')).toBe('admin');
    expect(normalizeScopedRole('parent')).toBe('parent');
    expect(normalizeScopedRole('kiosk')).toBe('kiosk');
    expect(normalizeScopedRole('lead_teacher')).toBe('staff');
    expect(normalizeScopedRole(null)).toBe('staff');
    expect(normalizeScopedRole(undefined)).toBe('staff');
  });

  it('rejects missing organizationId immediately', () => {
    expect(
      () => new ScopedDb(FAKE_DB, { organizationId: '', role: 'owner' })
    ).toThrow(ScopedDbForbiddenError);
  });

  it('blocks staff from reading or writing all financial, HR, hiring, and vault tables', () => {
    const staffScoped = new ScopedDb(FAKE_DB, { organizationId: 'org-1', role: 'staff', userId: 'u-staff' });

    const forbiddenForStaff: ManagedTableName[] = [
      'families',
      'invoices',
      'payments',
      'school_break_periods',
      'ledger_accounts',
      'journal_entries',
      'journal_lines',
      'employees',
      'staff_compliance_logs',
      'job_applications',
      'documents',
      'document_audit_logs',
      'kiosk_devices',
      'attendance_agreements',
      'enrollment_envelopes',
      'enrollment_signatures',
      'enrollment_signature_events',
    ];

    for (const table of forbiddenForStaff) {
      expect(canRoleAccessTable('staff', table, 'read')).toBe(false);
      expect(canRoleAccessTable('staff', table, 'write')).toBe(false);
      expect(() => staffScoped.read(table)).toThrow(ScopedDbForbiddenError);
      expect(() => staffScoped.write(table)).toThrow(ScopedDbForbiddenError);
    }
  });

  it('allows staff to read classroom operations and write incident + daily care logs only', () => {
    const staffScoped = new ScopedDb(FAKE_DB, { organizationId: 'org-1', role: 'staff', userId: 'u-staff' });

    expect(() => staffScoped.read('children')).not.toThrow();
    expect(() => staffScoped.read('authorized_pickups')).not.toThrow();
    expect(() => staffScoped.read('attendance_logs')).not.toThrow();
    expect(() => staffScoped.read('child_incident_logs')).not.toThrow();
    expect(() => staffScoped.read('daily_care_logs')).not.toThrow();
    expect(() => staffScoped.read('employee_time_logs')).not.toThrow();

    // Staff CAN write incidents and daily care logs
    expect(() => staffScoped.write('child_incident_logs')).not.toThrow();
    expect(() => staffScoped.write('daily_care_logs')).not.toThrow();

    // Staff CANNOT mutate children, pickups, or attendance logs directly
    expect(() => staffScoped.write('children')).toThrow(ScopedDbForbiddenError);
    expect(() => staffScoped.write('authorized_pickups')).toThrow(ScopedDbForbiddenError);
    expect(() => staffScoped.write('attendance_logs')).toThrow(ScopedDbForbiddenError);
  });

  it('blocks parents from general ledger, staff HR, hiring, and kiosk device tables', () => {
    const parentScoped = new ScopedDb(FAKE_DB, {
      organizationId: 'org-1',
      role: 'parent',
      userId: 'u-parent',
      familyId: 'fam-1',
    });

    const forbiddenForParent: ManagedTableName[] = [
      'ledger_accounts',
      'journal_entries',
      'journal_lines',
      'employees',
      'staff_compliance_logs',
      'employee_time_logs',
      'job_applications',
      'kiosk_devices',
    ];

    for (const table of forbiddenForParent) {
      expect(() => parentScoped.read(table)).toThrow(ScopedDbForbiddenError);
      expect(() => parentScoped.write(table)).toThrow(ScopedDbForbiddenError);
    }

    // Parent CAN read daily care logs, invoices, receipts, documents
    expect(() => parentScoped.read('daily_care_logs')).not.toThrow();
    expect(() => parentScoped.read('invoices')).not.toThrow();
    expect(() => parentScoped.write('invoices')).toThrow(ScopedDbForbiddenError);
    expect(() => parentScoped.read('school_break_periods')).toThrow(ScopedDbForbiddenError);
    expect(() => parentScoped.write('school_break_periods')).toThrow(ScopedDbForbiddenError);
  });

  it('blocks kiosk tablets from billing, books, documents, compliance, and hiring tables', () => {
    const kioskScoped = new ScopedDb(FAKE_DB, { organizationId: 'org-1', role: 'kiosk' });

    const forbiddenForKiosk: ManagedTableName[] = [
      'invoices',
      'payments',
      'school_break_periods',
      'ledger_accounts',
      'journal_entries',
      'journal_lines',
      'documents',
      'document_audit_logs',
      'enrollment_envelopes',
      'enrollment_signatures',
      'enrollment_signature_events',
      'job_applications',
      'staff_compliance_logs',
    ];

    for (const table of forbiddenForKiosk) {
      expect(() => kioskScoped.read(table)).toThrow(ScopedDbForbiddenError);
      expect(() => kioskScoped.write(table)).toThrow(ScopedDbForbiddenError);
    }

    const ownerScoped = new ScopedDb(FAKE_DB, { organizationId: 'org-1', role: 'owner', userId: 'u-owner' });
    const adminScoped = new ScopedDb(FAKE_DB, { organizationId: 'org-1', role: 'admin', userId: 'u-admin' });
    expect(() => ownerScoped.read('school_break_periods')).not.toThrow();
    expect(() => ownerScoped.write('school_break_periods')).not.toThrow();
    expect(() => adminScoped.read('school_break_periods')).not.toThrow();
    expect(() => adminScoped.write('school_break_periods')).not.toThrow();

    expect(() => kioskScoped.write('attendance_logs')).not.toThrow();
    expect(() => kioskScoped.write('employee_time_logs')).not.toThrow();
  });
});
