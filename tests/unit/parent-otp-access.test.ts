import { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import type { AppDb } from '@/db';
import * as schema from '@/db/schema';
import { families, familyMembers, member, organization, user } from '@/db/schema';
import { resolveParentFamilyAccess } from '@/lib/family-access';
import { linkVerifiedPhoneParent } from '@/pages/api/auth/parent-otp';

const MIGRATIONS_DIR = join(import.meta.dir, '../../migrations');

const ORG_1 = 'org-sunlark-1';
const ORG_2 = 'org-other-2';
const FAM_1 = 'fam-brooks-1';
const FAM_2 = 'fam-other-2';
const USER_A = 'user-maya-email';
const USER_B = 'user-phone-otp';
const PHONE_1 = '+16145550199';

function createMigratedDb() {
  const sqlite = new Database(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');

  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    const rawSql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    sqlite.exec(rawSql.replaceAll('--> statement-breakpoint', ''));
  }

  const db = drizzle(sqlite, { schema }) as unknown as AppDb;
  return { sqlite, db };
}

describe('linkVerifiedPhoneParent', () => {
  let sqlite: Database;
  let db: AppDb;

  beforeEach(async () => {
    const ctx = createMigratedDb();
    sqlite = ctx.sqlite;
    db = ctx.db;

    const now = new Date('2026-12-26T12:00:00.000Z');
    const nowIso = now.toISOString();

    await db.insert(organization).values([
      { id: ORG_1, name: 'Sunlark Center One', slug: 'sunlark-1', createdAt: now },
      { id: ORG_2, name: 'Other Center Two', slug: 'other-2', createdAt: now },
    ]);

    await db.insert(user).values([
      {
        id: USER_A,
        name: 'Maya Brooks',
        email: 'maya.brooks@example.com',
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: USER_B,
        name: 'Phone User',
        email: 'phone-otp@example.com',
        emailVerified: false,
        phoneNumber: PHONE_1,
        phoneNumberVerified: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);

    await db.insert(families).values([
      {
        id: FAM_1,
        organizationId: ORG_1,
        linkedUserId: null,
        primaryGuardianName: 'Maya Brooks',
        primaryRelationship: 'Mother',
        primaryPhone: '614-555-0199',
        cellPhone: null,
        smsOptIn: false,
        primaryEmail: 'maya.brooks@example.com',
        normalizedPhone: PHONE_1,
        normalizedEmail: 'maya.brooks@example.com',
        secondaryGuardianName: 'Devon Brooks',
        kioskPin: '1234',
        status: 'active',
        createdAt: nowIso,
      },
      {
        id: FAM_2,
        organizationId: ORG_2,
        linkedUserId: null,
        primaryGuardianName: 'Other Parent',
        primaryRelationship: 'Father',
        primaryPhone: '614-555-0122',
        normalizedPhone: '+16145550122',
        kioskPin: '5678',
        status: 'active',
        createdAt: nowIso,
      },
    ]);
  });

  afterEach(() => {
    sqlite.close();
  });

  it('links families.linkedUserId directly when unlinked and grants primary_parent access', async () => {
    const [fam] = await db.select().from(families).where(eq(families.id, FAM_1));
    const fixedNow = new Date('2026-12-26T15:00:00.000Z');

    const result = await linkVerifiedPhoneParent(db, fam, USER_B, PHONE_1, fixedNow);
    expect(result).toEqual({ accessLevel: 'primary_parent', preservedPrimaryUserId: null });

    const access = await resolveParentFamilyAccess(db, ORG_1, USER_B);
    expect(access).not.toBeNull();
    expect(access?.accessLevel).toBe('primary_parent');
    expect(access?.canManageFamily).toBe(true);
    expect(access?.family.id).toBe(FAM_1);
    expect(access?.family.cellPhone).toBe(PHONE_1);
    expect(access?.family.smsOptIn).toBe(true);
    expect(access?.family.contactConfirmedAt).toBe(fixedNow.toISOString());

    const fmRows = await db
      .select()
      .from(familyMembers)
      .where(and(eq(familyMembers.organizationId, ORG_1), eq(familyMembers.familyId, FAM_1)));
    expect(fmRows).toHaveLength(0);

    const memberRows = await db
      .select()
      .from(member)
      .where(and(eq(member.organizationId, ORG_1), eq(member.userId, USER_B)));
    expect(memberRows).toHaveLength(1);
    expect(memberRows[0].role).toBe('parent');
  });

  it('preserves existing email parent as primary_parent and grants User B co_parent access', async () => {
    await db.update(families).set({ linkedUserId: USER_A }).where(eq(families.id, FAM_1));
    const [fam] = await db.select().from(families).where(eq(families.id, FAM_1));
    const fixedNow = new Date('2026-12-26T16:00:00.000Z');

    const result = await linkVerifiedPhoneParent(db, fam, USER_B, PHONE_1, fixedNow);
    expect(result).toEqual({ accessLevel: 'co_parent', preservedPrimaryUserId: USER_A });

    const [updatedFam] = await db.select().from(families).where(eq(families.id, FAM_1));
    expect(updatedFam.linkedUserId).toBe(USER_A);
    expect(updatedFam.cellPhone).toBe(PHONE_1);
    expect(updatedFam.smsOptIn).toBe(true);
    expect(updatedFam.contactConfirmedAt).toBe(fixedNow.toISOString());

    const accessA = await resolveParentFamilyAccess(db, ORG_1, USER_A);
    expect(accessA?.accessLevel).toBe('primary_parent');
    expect(accessA?.canManageFamily).toBe(true);
    expect(accessA?.family.id).toBe(FAM_1);

    const accessB = await resolveParentFamilyAccess(db, ORG_1, USER_B);
    expect(accessB?.accessLevel).toBe('co_parent');
    expect(accessB?.canManageFamily).toBe(true);
    expect(accessB?.family.id).toBe(FAM_1);
    expect(accessB?.memberRecord?.status).toBe('active');
    expect(accessB?.memberRecord?.fullName).toBe('Devon Brooks');

    const memberRowsB = await db
      .select()
      .from(member)
      .where(and(eq(member.organizationId, ORG_1), eq(member.userId, USER_B)));
    expect(memberRowsB).toHaveLength(1);
    expect(memberRowsB[0].role).toBe('parent');
  });

  it('is idempotent on repeat phone OTP logins and reactivates an existing family_members row in place', async () => {
    await db.update(families).set({ linkedUserId: USER_A }).where(eq(families.id, FAM_1));
    const [fam] = await db.select().from(families).where(eq(families.id, FAM_1));

    await linkVerifiedPhoneParent(db, fam, USER_B, PHONE_1, new Date('2026-12-26T16:00:00.000Z'));
    await linkVerifiedPhoneParent(db, fam, USER_B, PHONE_1, new Date('2026-12-26T17:00:00.000Z'));

    const fmRows = await db
      .select()
      .from(familyMembers)
      .where(
        and(
          eq(familyMembers.organizationId, ORG_1),
          eq(familyMembers.familyId, FAM_1),
          eq(familyMembers.userId, USER_B)
        )
      );
    expect(fmRows).toHaveLength(1);
    expect(fmRows[0].status).toBe('active');
    expect(fmRows[0].accessLevel).toBe('co_parent');
    expect(fmRows[0].acceptedAt).toBe('2026-12-26T16:00:00.000Z');

    // Simulate a downgraded/revoked row for the same (orgId, familyId, userId)
    await db
      .update(familyMembers)
      .set({ status: 'revoked', accessLevel: 'family_viewer' })
      .where(eq(familyMembers.id, fmRows[0].id));

    await linkVerifiedPhoneParent(db, fam, USER_B, PHONE_1, new Date('2026-12-26T18:00:00.000Z'));

    const fmRowsAfter = await db
      .select()
      .from(familyMembers)
      .where(
        and(
          eq(familyMembers.organizationId, ORG_1),
          eq(familyMembers.familyId, FAM_1),
          eq(familyMembers.userId, USER_B)
        )
      );
    expect(fmRowsAfter).toHaveLength(1);
    expect(fmRowsAfter[0].id).toBe(fmRows[0].id);
    expect(fmRowsAfter[0].status).toBe('active');
    expect(fmRowsAfter[0].accessLevel).toBe('co_parent');

    const memberRows = await db
      .select()
      .from(member)
      .where(and(eq(member.organizationId, ORG_1), eq(member.userId, USER_B)));
    expect(memberRows).toHaveLength(1);
  });

  it('keeps access strictly isolated to matchedFamily.organizationId', async () => {
    await db.update(families).set({ linkedUserId: USER_A }).where(eq(families.id, FAM_1));
    const [fam1] = await db.select().from(families).where(eq(families.id, FAM_1));

    await linkVerifiedPhoneParent(db, fam1, USER_B, PHONE_1, new Date('2026-12-26T16:00:00.000Z'));

    const accessOrg2 = await resolveParentFamilyAccess(db, ORG_2, USER_B);
    expect(accessOrg2).toBeNull();

    const org2Members = await db
      .select()
      .from(member)
      .where(and(eq(member.organizationId, ORG_2), eq(member.userId, USER_B)));
    expect(org2Members).toHaveLength(0);

    const org2FamilyMembers = await db
      .select()
      .from(familyMembers)
      .where(and(eq(familyMembers.organizationId, ORG_2), eq(familyMembers.userId, USER_B)));
    expect(org2FamilyMembers).toHaveLength(0);

    const [fam2] = await db.select().from(families).where(eq(families.id, FAM_2));
    expect(fam2.linkedUserId).toBeNull();
  });
});
