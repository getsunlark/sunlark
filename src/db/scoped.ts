import { and, eq, type SQL } from 'drizzle-orm';
import type { SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { getDb, type AppDb } from './index';

/**
 * Option B: Application-Level Row-Level Security (Scoped DB Guard) for Cloudflare D1.
 *
 * Enforces two invariants at the database boundary:
 * 1. Role x Table Allowlist: Throws ScopedDbForbiddenError (HTTP 403) before any query runs
 *    if a caller's role is not explicitly permitted to read or write a given table.
 * 2. Tenant & Family Row Scoping: Provides mandatory orgScope() and familyScope() predicates
 *    so queries cannot accidentally leak cross-organization or cross-family records.
 */

export type ScopedRole = 'owner' | 'admin' | 'staff' | 'parent' | 'kiosk';
export type TableAction = 'read' | 'write';

export type ManagedTableName =
  | 'organization'
  | 'tenant_settings'
  | 'families'
  | 'family_members'
  | 'children'
  | 'authorized_pickups'
  | 'attendance_agreements'
  | 'attendance_logs'
  | 'child_incident_logs'
  | 'daily_care_logs'
  | 'safety_drills'
  | 'family_messages'
  | 'care_log_reactions'
  | 'employees'
  | 'staff_compliance_logs'
  | 'employee_time_logs'
  | 'kiosk_devices'
  | 'invoices'
  | 'payments'
  | 'school_break_periods'
  | 'ledger_accounts'
  | 'journal_entries'
  | 'journal_lines'
  | 'documents'
  | 'document_audit_logs'
  | 'documents'
  | 'document_audit_logs'
  | 'enrollment_applications'
  | 'enrollment_envelopes'
  | 'enrollment_signatures'
  | 'enrollment_signature_events'
  | 'job_applications'
  | 'subscriptions'
  | 'addon_entitlements'
  | 'usage_ledger'
  | 'stripe_events';

export interface ScopedDbContext {
  organizationId: string;
  role: ScopedRole;
  userId?: string | null;
  familyId?: string | null;
}

export class ScopedDbForbiddenError extends Error {
  readonly status = 403;
  readonly role: ScopedRole;
  readonly table: ManagedTableName;
  readonly action: TableAction;

  constructor(role: ScopedRole, table: ManagedTableName, action: TableAction, reason?: string) {
    super(reason ?? `Forbidden: role "${role}" cannot ${action} table "${table}".`);
    this.name = 'ScopedDbForbiddenError';
    this.role = role;
    this.table = table;
    this.action = action;
  }
}

const TENANT_WRITABLE_TABLES: readonly ManagedTableName[] = [
  'organization',
  'tenant_settings',
  'families',
  'family_members',
  'children',
  'authorized_pickups',
  'attendance_agreements',
  'attendance_logs',
  'child_incident_logs',
  'daily_care_logs',
  'safety_drills',
  'family_messages',
  'care_log_reactions',
  'employees',
  'staff_compliance_logs',
  'employee_time_logs',
  'kiosk_devices',
  'invoices',
  'payments',
  'school_break_periods',
  'ledger_accounts',
  'journal_entries',
  'journal_lines',
  'documents',
  'document_audit_logs',
  'documents',
  'document_audit_logs',
  'enrollment_applications',
  'enrollment_envelopes',
  'enrollment_signatures',
  'enrollment_signature_events',
  'job_applications',
];

// SaaS billing tables: read-only for owner/admin; ZERO user-role writes (server billing & webhooks only).
const SAAS_BILLING_READONLY_TABLES: readonly ManagedTableName[] = [
  'subscriptions',
  'addon_entitlements',
  'usage_ledger',
  'stripe_events',
];

const ROLE_TABLE_POLICY: Record<
  ScopedRole,
  { read: ReadonlySet<ManagedTableName>; write: ReadonlySet<ManagedTableName> }
> = {
  owner: {
    read: new Set([...TENANT_WRITABLE_TABLES, ...SAAS_BILLING_READONLY_TABLES]),
    write: new Set(TENANT_WRITABLE_TABLES),
  },
  admin: {
    read: new Set([...TENANT_WRITABLE_TABLES, ...SAAS_BILLING_READONLY_TABLES]),
    write: new Set(TENANT_WRITABLE_TABLES),
  },
  // Classroom Staff: strictly attendance, live ratios, allergies/pickups, incidents, and daily care logs.
  // ZERO access to billing, invoices, books, payroll, staff HR, hiring, or encrypted document vault.
  staff: {
    read: new Set<ManagedTableName>([
      'organization',
      'tenant_settings',
      'children',
      'authorized_pickups',
      'attendance_logs',
      'child_incident_logs',
      'daily_care_logs',
      'safety_drills',
      'family_messages',
      'care_log_reactions',
      'employee_time_logs',
    ]),
    write: new Set<ManagedTableName>([
      'child_incident_logs',
      'daily_care_logs',
      'safety_drills',
      'family_messages',
    ]),
  },
  // Parents: strictly their own family/children (enforced via familyScope / child ownership).
  // ZERO access to general ledger, staff HR, hiring, or other families.
  parent: {
    read: new Set<ManagedTableName>([
      'organization',
      'tenant_settings',
      'families',
      'family_members',
      'children',
      'authorized_pickups',
      'attendance_agreements',
      'attendance_logs',
      'daily_care_logs',
      'family_messages',
      'care_log_reactions',
      'invoices',
      'payments',
      'documents',
      'enrollment_envelopes',
      'enrollment_signatures',
      'enrollment_signature_events',
    ]),
    write: new Set<ManagedTableName>([
      'families',
      'family_members',
      'authorized_pickups',
      'attendance_logs',
      'family_messages',
      'care_log_reactions',
      'documents',
      'document_audit_logs',
    ]),
  },
  // Front-Desk Kiosk Tablet: strictly check-in/out & PIN lookup.
  // ZERO access to billing, books, documents, HR compliance, or job applications.
  kiosk: {
    read: new Set<ManagedTableName>([
      'organization',
      'tenant_settings',
      'kiosk_devices',
      'families',
      'family_members',
      'children',
      'authorized_pickups',
      'attendance_agreements',
      'attendance_logs',
      'employees',
      'employee_time_logs',
    ]),
    write: new Set<ManagedTableName>([
      'attendance_logs',
      'employee_time_logs',
      'kiosk_devices',
    ]),
  },
};

export function normalizeScopedRole(role: string | null | undefined): ScopedRole {
  if (role === 'owner' || role === 'admin' || role === 'parent' || role === 'kiosk') {
    return role;
  }
  return 'staff';
}

export function canRoleAccessTable(
  role: ScopedRole,
  table: ManagedTableName,
  action: TableAction
): boolean {
  return ROLE_TABLE_POLICY[role][action].has(table);
}

type OrgScopedTable = SQLiteTable & { organizationId: SQLiteColumn };
type FamilyScopedTable = OrgScopedTable & { familyId: SQLiteColumn };

export class ScopedDb {
  readonly db: AppDb;
  readonly ctx: Readonly<ScopedDbContext>;

  constructor(db: AppDb, ctx: ScopedDbContext) {
    if (!ctx.organizationId) {
      throw new ScopedDbForbiddenError(ctx.role, 'organization', 'read', 'Missing organization scope.');
    }
    this.db = db;
    this.ctx = Object.freeze({ ...ctx });
  }

  /**
   * Asserts that the current role is permitted to perform `action` on `table`.
   * Throws ScopedDbForbiddenError (status 403) if denied.
   */
  assertAccess(table: ManagedTableName, action: TableAction): void {
    if (!canRoleAccessTable(this.ctx.role, table, action)) {
      throw new ScopedDbForbiddenError(this.ctx.role, table, action);
    }
  }

  /**
   * Mandatory organization_id filter for any tenant-owned table.
   */
  orgScope<T extends OrgScopedTable>(table: T, ...extra: Array<SQL | undefined>): SQL {
    const base = eq(table.organizationId, this.ctx.organizationId);
    const filtered = extra.filter((c): c is SQL => Boolean(c));
    return filtered.length > 0 ? and(base, ...filtered)! : base;
  }

  /**
   * Mandatory organization_id + family_id filter for parent-scoped queries.
   * For directors, scopes to organization_id (and optional familyId if provided).
   * For parents, REQUIRES ctx.familyId or throws 403.
   */
  familyScope<T extends FamilyScopedTable>(table: T, ...extra: Array<SQL | undefined>): SQL {
    if (this.ctx.role === 'parent') {
      if (!this.ctx.familyId) {
        throw new ScopedDbForbiddenError(
          'parent',
          'families',
          'read',
          'Parent context requires a linked familyId scope.'
        );
      }
      return this.orgScope(table, eq(table.familyId, this.ctx.familyId), ...extra);
    }
    return this.orgScope(table, ...extra);
  }

  /**
   * Role-checked SELECT entry point.
   */
  read(table: ManagedTableName) {
    this.assertAccess(table, 'read');
    return this.db;
  }

  /**
   * Role-checked INSERT / UPDATE / DELETE entry point.
   */
  write(table: ManagedTableName) {
    this.assertAccess(table, 'write');
    return this.db;
  }
}

export function createScopedDb(d1: D1Database, ctx: ScopedDbContext): ScopedDb {
  return new ScopedDb(getDb(d1), ctx);
}
