import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { AppDb } from '@/db';
import { ledgerAccounts, member, organization, tenantSettings } from '@/db/schema';
import {
  CompliancePresetIdSchema,
  getCompliancePack,
  type CompliancePack,
  type CompliancePresetId,
} from '@/lib/compliance';

export const StateCodeSchema = z.preprocess(
  (val) => (typeof val === 'string' ? val.trim().toUpperCase() : val),
  z
    .string()
    .regex(/^[A-Z]{2}$/, 'State code must be a 2-letter uppercase US state code (e.g., OH, PA, TX, CO)')
);

export const OptionalStateCodeSchema = z.preprocess(
  (val) => {
    if (val === null || val === undefined) return undefined;
    if (typeof val === 'string') {
      const trimmed = val.trim().toUpperCase();
      return trimmed === '' ? undefined : trimmed;
    }
    return val;
  },
  StateCodeSchema.optional()
);

export function isValidIanaTimezone(tz: string): boolean {
  const trimmed = tz.trim();
  if (!trimmed) return false;
  try {
    Intl.DateTimeFormat(undefined, { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export const OptionalIanaTimezoneSchema = z.preprocess(
  (val) => {
    if (val === null || val === undefined) return undefined;
    if (typeof val === 'string') {
      const trimmed = val.trim();
      return trimmed === '' ? undefined : trimmed;
    }
    return val;
  },
  z
    .string()
    .refine(isValidIanaTimezone, 'Timezone must be a valid IANA timezone (e.g., America/New_York)')
    .optional()
);

export const OptionalCompliancePresetSchema = z.preprocess(
  (val) => {
    if (val === null || val === undefined) return undefined;
    if (typeof val === 'string') {
      const trimmed = val.trim().toLowerCase();
      return trimmed === '' ? undefined : trimmed;
    }
    return val;
  },
  CompliancePresetIdSchema.optional()
);

export interface ResolvedTenantComplianceDefaults {
  pack: CompliancePack;
  compliancePreset: CompliancePresetId;
  stateCode: string;
  timezone: string;
}

export function resolveTenantComplianceDefaults(info: {
  stateCode?: string;
  timezone?: string;
  compliancePreset?: string;
}): ResolvedTenantComplianceDefaults {
  const pack = getCompliancePack(info.compliancePreset, info.stateCode);
  const normalizedState = info.stateCode?.trim().toUpperCase();
  const stateCode =
    pack.stateCode === 'US' ? normalizedState || pack.stateCode : pack.stateCode;
  const timezone = info.timezone?.trim() || pack.defaultTimezone;

  return {
    pack,
    compliancePreset: pack.id,
    stateCode,
    timezone,
  };
}

export const STANDARD_CHART_OF_ACCOUNTS = [
  { code: '1000', name: 'Cash & Business Checking', type: 'asset', normalBalance: 'debit' },
  { code: '1100', name: 'Accounts Receivable — Private Pay', type: 'asset', normalBalance: 'debit' },
  { code: '1110', name: 'Accounts Receivable — State Subsidy (PFCC)', type: 'asset', normalBalance: 'debit' },
  { code: '1120', name: 'Accounts Receivable — Subsidy Copayments', type: 'asset', normalBalance: 'debit' },
  { code: '2000', name: 'Family Credits / Unearned Tuition', type: 'liability', normalBalance: 'credit' },
  { code: '3000', name: 'Owner Equity', type: 'equity', normalBalance: 'credit' },
  { code: '4000', name: 'Private-Pay Tuition Revenue', type: 'revenue', normalBalance: 'credit' },
  { code: '4010', name: 'State Subsidy (PFCC) Reimbursement Revenue', type: 'revenue', normalBalance: 'credit' },
  { code: '4020', name: 'Subsidy Family Copayment Revenue', type: 'revenue', normalBalance: 'credit' },
  { code: '4030', name: 'Late Pickup & Overtime Fee Revenue', type: 'revenue', normalBalance: 'credit' },
  { code: '4040', name: 'Late Payment & Returned Payment Fees', type: 'revenue', normalBalance: 'credit' },
  { code: '5000', name: 'Staff Payroll & Wages', type: 'expense', normalBalance: 'debit' },
  { code: '5100', name: 'Meals, Snacks & Nutrition', type: 'expense', normalBalance: 'debit' },
  { code: '5200', name: 'Classroom Supplies & Learning Materials', type: 'expense', normalBalance: 'debit' },
  { code: '5300', name: 'Facility, Rent & Utilities', type: 'expense', normalBalance: 'debit' },
  { code: '5400', name: 'Licensing, Insurance & Background Checks', type: 'expense', normalBalance: 'debit' },
] as const;

export async function seedTenantDefaults(
  db: AppDb,
  organizationId: string,
  info: {
    legalName: string;
    licenseNumber?: string;
    licensedCapacity?: number;
    address?: string;
    phone?: string;
    email?: string;
    administratorName?: string;
    ownerName?: string;
    operatingHours?: string;
    stateCode?: string;
    timezone?: string;
    compliancePreset?: string;
  }
) {
  const now = new Date().toISOString();
  const resolved = resolveTenantComplianceDefaults(info);

  await db
    .insert(tenantSettings)
    .values({
      organizationId,
      legalName: info.legalName,
      licenseNumber: info.licenseNumber ?? '',
      licensedCapacity: info.licensedCapacity ?? 49,
      stateCode: resolved.stateCode,
      timezone: resolved.timezone,
      compliancePreset: resolved.compliancePreset,
      address: info.address ?? '',
      phone: info.phone ?? '',
      email: info.email ?? '',
      administratorName: info.administratorName ?? '',
      ownerName: info.ownerName ?? '',
      operatingHours: info.operatingHours ?? 'Monday–Saturday, 6:00 a.m.–12:00 midnight',
      updatedAt: now,
    })
    .onConflictDoNothing();

  for (const acc of STANDARD_CHART_OF_ACCOUNTS) {
    await db
      .insert(ledgerAccounts)
      .values({
        id: `${organizationId}_${acc.code}`,
        organizationId,
        code: acc.code,
        name: acc.name,
        type: acc.type,
        normalBalance: acc.normalBalance,
      })
      .onConflictDoNothing();
  }
}

export async function resolveUserOrganization(db: AppDb, userId: string, activeOrganizationId?: string | null) {
  const memberships = await db
    .select({
      memberId: member.id,
      role: member.role,
      org: organization,
    })
    .from(member)
    .innerJoin(organization, eq(member.organizationId, organization.id))
    .where(eq(member.userId, userId));

  if (memberships.length === 0) {
    return { memberships: [], activeOrg: null, memberRole: null, settings: null };
  }

  const chosen =
    (activeOrganizationId ? memberships.find((m) => m.org.id === activeOrganizationId) : null) ?? memberships[0];

  const [settings] = await db
    .select()
    .from(tenantSettings)
    .where(eq(tenantSettings.organizationId, chosen.org.id))
    .limit(1);

  return {
    memberships,
    activeOrg: chosen.org,
    memberRole: chosen.role,
    settings: settings ?? null,
  };
}
