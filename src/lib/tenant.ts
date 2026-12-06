import { eq } from 'drizzle-orm';
import type { AppDb } from '@/db';
import { ledgerAccounts, member, organization, tenantSettings } from '@/db/schema';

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
  }
) {
  const now = new Date().toISOString();

  await db
    .insert(tenantSettings)
    .values({
      organizationId,
      legalName: info.legalName,
      licenseNumber: info.licenseNumber ?? '',
      licensedCapacity: info.licensedCapacity ?? 49,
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
