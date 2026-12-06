import { and, eq } from 'drizzle-orm';
import type { AppDb } from '@/db';
import { families, familyMembers } from '@/db/schema';

export type FamilyAccessLevel = 'primary_parent' | 'co_parent' | 'family_viewer';

export interface ResolvedFamilyAccess {
  family: typeof families.$inferSelect;
  accessLevel: FamilyAccessLevel;
  canManageFamily: boolean;
  memberRecord: typeof familyMembers.$inferSelect | null;
}

/**
 * Resolves a signed-in user's access to a Family inside an organization.
 * Supports:
 * - primary_parent: linked directly via families.linkedUserId (full family access)
 * - co_parent: invited co-parent/guardian via family_members (full family access)
 * - family_viewer: invited grandparent/aunt/uncle/caregiver (Daily Care & Photos ONLY)
 */
export async function resolveParentFamilyAccess(
  db: AppDb,
  organizationId: string,
  userId: string
): Promise<ResolvedFamilyAccess | null> {
  const [primaryFamily] = await db
    .select()
    .from(families)
    .where(and(eq(families.organizationId, organizationId), eq(families.linkedUserId, userId)))
    .limit(1);

  if (primaryFamily) {
    return {
      family: primaryFamily,
      accessLevel: 'primary_parent',
      canManageFamily: true,
      memberRecord: null,
    };
  }

  const [fm] = await db
    .select()
    .from(familyMembers)
    .where(
      and(
        eq(familyMembers.organizationId, organizationId),
        eq(familyMembers.userId, userId),
        eq(familyMembers.status, 'active')
      )
    )
    .limit(1);

  if (!fm) return null;

  const [linkedFamily] = await db
    .select()
    .from(families)
    .where(and(eq(families.organizationId, organizationId), eq(families.id, fm.familyId)))
    .limit(1);

  if (!linkedFamily) return null;

  return {
    family: linkedFamily,
    accessLevel: fm.accessLevel,
    canManageFamily: fm.accessLevel === 'co_parent',
    memberRecord: fm,
  };
}
