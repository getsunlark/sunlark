import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb, type AppDb } from '@/db';
import { families, familyMembers, member, session, user } from '@/db/schema';
import { createAuth, normalizeUsPhone } from '@/lib/auth';

const ActionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('send'),
    phone: z.string().min(10, 'Enter your 10-digit cell phone number'),
  }),
  z.object({
    action: z.literal('verify'),
    phone: z.string().min(10),
    code: z.string().regex(/^\d{6}$/, 'Enter the 6-digit verification code'),
  }),
]);

function digitsOnly(v: string | null | undefined): string {
  return (v ?? '').replace(/\D/g, '').slice(-10);
}

/**
 * Links a phone-OTP-verified user to the matched family within its organization.
 * - Always ensures a `member` row (role: 'parent') if the user has no org membership yet.
 * - Always confirms `cellPhone`, `smsOptIn`, and `contactConfirmedAt` on the family.
 * - Preserves an existing `families.linkedUserId` belonging to a different user (e.g., an
 *   email/passkey primary parent) and grants idempotent `co_parent` access via `family_members`.
 */
export async function linkVerifiedPhoneParent(
  db: AppDb,
  matchedFamily: typeof families.$inferSelect,
  userId: string,
  normalizedPhone: string,
  now = new Date()
): Promise<{ accessLevel: 'primary_parent' | 'co_parent'; preservedPrimaryUserId: string | null }> {
  const nowIso = now.toISOString();

  // Ensure parent membership in the family's organization (never overwrites existing staff/admin/owner roles)
  const [existingMember] = await db
    .select()
    .from(member)
    .where(and(eq(member.organizationId, matchedFamily.organizationId), eq(member.userId, userId)))
    .limit(1);

  if (!existingMember) {
    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: matchedFamily.organizationId,
      userId,
      role: 'parent',
      createdAt: now,
    });
  }

  if (!matchedFamily.linkedUserId || matchedFamily.linkedUserId === userId) {
    await db
      .update(families)
      .set({
        linkedUserId: userId,
        cellPhone: normalizedPhone,
        smsOptIn: true,
        contactConfirmedAt: nowIso,
      })
      .where(and(eq(families.organizationId, matchedFamily.organizationId), eq(families.id, matchedFamily.id)));

    return { accessLevel: 'primary_parent', preservedPrimaryUserId: null };
  }

  // Existing primary parent linked to a different user — preserve linkedUserId and grant co_parent access
  await db
    .update(families)
    .set({
      cellPhone: normalizedPhone,
      smsOptIn: true,
      contactConfirmedAt: nowIso,
    })
    .where(and(eq(families.organizationId, matchedFamily.organizationId), eq(families.id, matchedFamily.id)));

  const [existingFamilyMember] = await db
    .select()
    .from(familyMembers)
    .where(
      and(
        eq(familyMembers.organizationId, matchedFamily.organizationId),
        eq(familyMembers.familyId, matchedFamily.id),
        eq(familyMembers.userId, userId)
      )
    )
    .limit(1);

  if (existingFamilyMember) {
    await db
      .update(familyMembers)
      .set({
        accessLevel: 'co_parent',
        status: 'active',
        phone: normalizedPhone,
        normalizedPhone,
        acceptedAt: existingFamilyMember.acceptedAt ?? nowIso,
      })
      .where(
        and(
          eq(familyMembers.id, existingFamilyMember.id),
          eq(familyMembers.organizationId, matchedFamily.organizationId),
          eq(familyMembers.familyId, matchedFamily.id)
        )
      );
  } else {
    await db.insert(familyMembers).values({
      id: crypto.randomUUID(),
      organizationId: matchedFamily.organizationId,
      familyId: matchedFamily.id,
      userId,
      fullName: matchedFamily.secondaryGuardianName?.trim() || matchedFamily.primaryGuardianName,
      relationship: 'Co-Parent',
      email: null,
      phone: normalizedPhone,
      normalizedPhone,
      normalizedEmail: null,
      accessLevel: 'co_parent',
      inviteToken: `otp-${crypto.randomUUID()}`,
      status: 'active',
      invitedBy: 'phone_otp',
      createdAt: nowIso,
      acceptedAt: nowIso,
    });
  }

  return { accessLevel: 'co_parent', preservedPrimaryUserId: matchedFamily.linkedUserId };
}

export const POST: APIRoute = async ({ request, locals, url }) => {
  try {
    const parsed = ActionSchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json({ error: 'Please enter a valid 10-digit phone number and 6-digit code.' }, { status: 400 });
    }

    const db = getDb(getWorkerEnv(locals).DB);
    const normalized = normalizeUsPhone(parsed.data.phone);
    const targetDigits = digitsOnly(normalized);

    // Indexed lookup first (avoids full-table scan across all tenants), with legacy fallback for unbackfilled rows
    const indexedFamilies = await db
      .select()
      .from(families)
      .where(eq(families.normalizedPhone, normalized));

    let matchedFamily = indexedFamilies.find((f) => f.status !== 'inactive');
    if (!matchedFamily) {
      const legacyFamilies = await db.select().from(families);
      matchedFamily = legacyFamilies.find(
        (f) =>
          f.status !== 'inactive' &&
          (digitsOnly(f.cellPhone) === targetDigits || digitsOnly(f.primaryPhone) === targetDigits)
      );
      if (matchedFamily) {
        // Opportunistically backfill normalizedPhone so future logins hit the index
        await db
          .update(families)
          .set({ normalizedPhone: normalized })
          .where(eq(families.id, matchedFamily.id));
      }
    }

    if (!matchedFamily) {
      return Response.json(
        { error: 'We could not find an enrolled family with that phone number. Please check with your center administrator.' },
        { status: 404 }
      );
    }

    if (parsed.data.action === 'send') {
      let generatedCode = '';
      const auth = createAuth(getWorkerEnv(locals), url.origin, (code) => {
        generatedCode = code;
      });

      await auth.api.sendPhoneNumberOTP({
        body: { phoneNumber: normalized },
      });

      const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
      return Response.json({
        ok: true,
        phone: normalized,
        message: 'A 6-digit verification code has been sent to your phone.',
        // Only echoed on localhost when Twilio is not configured for local dev / automated testing
        ...(isLocal && generatedCode ? { devCode: generatedCode } : {}),
      });
    }

    // Verify 6-digit OTP via Better Auth phoneNumber plugin (creates real signed Better Auth session cookie!)
    const auth = createAuth(getWorkerEnv(locals), url.origin);
    const verifyRes = await auth.api.verifyPhoneNumber({
      body: {
        phoneNumber: normalized,
        code: parsed.data.code,
      },
      asResponse: true,
    });

    if (!verifyRes.ok) {
      const errBody = await verifyRes.json().catch(() => ({}));
      return Response.json(
        { error: (errBody as { message?: string }).message || 'Invalid or expired 6-digit code.' },
        { status: 400 }
      );
    }

    const payload = (await verifyRes.json()) as { user?: { id: string } };
    const userId = payload.user?.id;

    if (userId) {
      // Update user name to guardian's real name
      await db
        .update(user)
        .set({ name: matchedFamily.primaryGuardianName, updatedAt: new Date() })
        .where(eq(user.id, userId));

      await linkVerifiedPhoneParent(db, matchedFamily, userId, normalized);

      // Set activeOrganizationId on the newly created session
      await db
        .update(session)
        .set({ activeOrganizationId: matchedFamily.organizationId, updatedAt: new Date() })
        .where(eq(session.userId, userId));
    }

    // Forward Better Auth's Set-Cookie headers directly to the browser
    const headers = new Headers({ 'Content-Type': 'application/json' });
    const setCookies = verifyRes.headers.getSetCookie?.() ?? [];
    for (const sc of setCookies) {
      headers.append('Set-Cookie', sc);
    }

    return new Response(JSON.stringify({ ok: true, redirectTo: '/portal' }), {
      status: 200,
      headers,
    });
  } catch (err) {
    console.error('Parent OTP auth error:', err);
    return Response.json({ error: 'Unable to process verification code.' }, { status: 500 });
  }
};
