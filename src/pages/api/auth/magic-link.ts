import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { families, familyMembers, magicLinkTokens, member, session, user } from '@/db/schema';
import { sendTransactionalEmail } from '@/lib/email';

const MagicLinkSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('send'),
    email: z.string().email('Enter a valid email address'),
  }),
  z.object({
    action: z.literal('verify'),
    token: z.string().min(32).max(128),
  }),
]);

async function sha256Hex(input: string): Promise<string> {
  const buf = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', buf);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

function generateSecureToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * 2-Step Passwordless Email Magic Link for Parents & Invited Family Circle Members.
 *
 * Security invariants:
 * - Stores ONLY SHA-256(token) in D1 with a 15-minute TTL.
 * - Immune to Microsoft SafeLinks / Proofpoint GET prefetchers: email link opens
 *   /auth/magic-link?token=... (GET) which requires an explicit POST to consume.
 * - Generic 200 response on send (zero email enumeration).
 * - Strictly links ONLY `parent` role on active `families` / `family_members` rows;
 *   NEVER modifies or escalates `owner` / `admin` / `staff` memberships.
 */
export const POST: APIRoute = async ({ request, locals, url }) => {
  try {
    const parsed = MagicLinkSchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json({ error: 'Please provide a valid email address or verification token.' }, { status: 400 });
    }

    const db = getDb(getWorkerEnv(locals).DB);
    const envMap = getWorkerEnv(locals) as unknown as Record<string, string | undefined>;
    const isLocal = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
    // Pin magic-link origin to explicit APP_URL in production to prevent Host-header poisoning
    const canonicalOrigin = isLocal
      ? url.origin
      : envMap.APP_URL || envMap.BETTER_AUTH_URL || url.origin;

    if (parsed.data.action === 'send') {
      const normalizedEmail = parsed.data.email.trim().toLowerCase();

      // Lookup matching active families or active/pending family_members via indexed normalized_email
      const [matchedFamilies, matchedInvites] = await Promise.all([
        db
          .select({ id: families.id, organizationId: families.organizationId, primaryGuardianName: families.primaryGuardianName, status: families.status })
          .from(families)
          .where(eq(families.normalizedEmail, normalizedEmail)),
        db
          .select({ id: familyMembers.id, organizationId: familyMembers.organizationId, familyId: familyMembers.familyId, fullName: familyMembers.fullName, status: familyMembers.status })
          .from(familyMembers)
          .where(eq(familyMembers.normalizedEmail, normalizedEmail)),
      ]);

      const activeMatches = [
        ...matchedFamilies.filter((f) => f.status !== 'inactive'),
        ...matchedInvites.filter((m) => m.status !== 'revoked'),
      ];

      // Always return generic 200 to prevent email enumeration
      if (activeMatches.length === 0) {
        return Response.json({
          ok: true,
          message: 'If your email is linked to an enrolled family, a sign-in link has been sent.',
        });
      }

      const rawToken = generateSecureToken();
      const tokenHash = await sha256Hex(rawToken);
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 15 * 60 * 1000).toISOString();
      const clientIp = request.headers.get('cf-connecting-ip') || 'unknown';
      const ipHash = await sha256Hex(clientIp);

      await db.insert(magicLinkTokens).values({
        tokenHash,
        email: normalizedEmail,
        expiresAt,
        consumedAt: null,
        ipHash,
        createdAt: now.toISOString(),
      });

      const magicUrl = `${canonicalOrigin}/auth/magic-link?token=${rawToken}`;
      await sendTransactionalEmail(getWorkerEnv(locals), {
        to: normalizedEmail,
        subject: 'Your Parent Portal Sign-In Link',
        html: `
          <div style="font-family:system-ui,sans-serif;max-width:520px;margin:0 auto;padding:24px;color:#292238;">
            <h2 style="color:#34104f;margin:0 0 12px;">Sign in to your Parent Portal</h2>
            <p style="font-size:14px;line-height:1.6;">Click the button below to open your family’s portal (daily care updates, classroom photos, attendance &amp; tax receipts). This link expires in 15 minutes and can only be used once.</p>
            <p style="margin:24px 0;">
              <a href="${magicUrl}" style="background:#34104f;color:#ffffff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:700;display:inline-block;">Open Parent Portal →</a>
            </p>
            <p style="font-size:12px;color:#625969;">If you did not request this sign-in link, you can safely ignore this email.</p>
          </div>
        `,
        text: `Sign in to your Parent Portal (expires in 15 minutes): ${magicUrl}`,
      });

      return Response.json({
        ok: true,
        message: 'If your email is linked to an enrolled family, a sign-in link has been sent.',
        ...(isLocal ? { devToken: rawToken, devUrl: magicUrl } : {}),
      });
    }

    // VERIFY (POST-only, atomic single-use consume)
    const tokenHash = await sha256Hex(parsed.data.token.trim());
    const nowIso = new Date().toISOString();

    const consumed = await db
      .update(magicLinkTokens)
      .set({ consumedAt: nowIso })
      .where(
        and(
          eq(magicLinkTokens.tokenHash, tokenHash),
          isNull(magicLinkTokens.consumedAt),
          gt(magicLinkTokens.expiresAt, nowIso)
        )
      )
      .returning();

    if (consumed.length === 0) {
      return Response.json(
        { error: 'This sign-in link has expired or has already been used. Please request a new one.' },
        { status: 400 }
      );
    }

    const email = consumed[0].email;

    // Resolve or create the Better Auth user (strictly parent role; never escalate existing owner/admin)
    const [matchedFamilies, matchedInvites] = await Promise.all([
      db.select().from(families).where(eq(families.normalizedEmail, email)),
      db.select().from(familyMembers).where(eq(familyMembers.normalizedEmail, email)),
    ]);

    const activeFams = matchedFamilies.filter((f) => f.status !== 'inactive');
    const activeInvs = matchedInvites.filter((m) => m.status !== 'revoked');
    if (activeFams.length === 0 && activeInvs.length === 0) {
      return Response.json({ error: 'No active family enrollment found for this email.' }, { status: 403 });
    }

    const displayName = activeFams[0]?.primaryGuardianName || activeInvs[0]?.fullName || 'Parent Guardian';
    const primaryOrgId = activeFams[0]?.organizationId || activeInvs[0]!.organizationId;

    let [existingUser] = await db.select().from(user).where(eq(user.email, email)).limit(1);
    const nowDate = new Date();
    if (!existingUser) {
      const newUserId = crypto.randomUUID();
      await db.insert(user).values({
        id: newUserId,
        name: displayName,
        email,
        emailVerified: true,
        createdAt: nowDate,
        updatedAt: nowDate,
      });
      existingUser = {
        id: newUserId,
        name: displayName,
        email,
        emailVerified: true,
        image: null,
        phoneNumber: null,
        phoneNumberVerified: false,
        createdAt: nowDate,
        updatedAt: nowDate,
      };
    }

    // Link parent memberships across every matched org (never overwriting owner/admin/staff!)
    const orgIds = Array.from(
      new Set([...activeFams.map((f) => f.organizationId), ...activeInvs.map((i) => i.organizationId)])
    );
    for (const orgId of orgIds) {
      const [m] = await db
        .select()
        .from(member)
        .where(and(eq(member.organizationId, orgId), eq(member.userId, existingUser.id)))
        .limit(1);
      if (!m) {
        await db.insert(member).values({
          id: crypto.randomUUID(),
          organizationId: orgId,
          userId: existingUser.id,
          role: 'parent',
          createdAt: nowDate,
        });
      }
    }

    // Link families.linkedUserId if not already linked, and activate pending family_members
    for (const fam of activeFams) {
      if (!fam.linkedUserId) {
        await db.update(families).set({ linkedUserId: existingUser.id }).where(eq(families.id, fam.id));
      }
    }
    for (const inv of activeInvs) {
      if (inv.status === 'pending') {
        await db
          .update(familyMembers)
          .set({ userId: existingUser.id, status: 'active', acceptedAt: nowIso })
          .where(eq(familyMembers.id, inv.id));
      }
    }

    // Create a genuine Better Auth session row & signed session cookie
    const sessionToken = generateSecureToken();
    const sessionId = crypto.randomUUID();
    const sessionExpires = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    await db.insert(session).values({
      id: sessionId,
      token: sessionToken,
      userId: existingUser.id,
      activeOrganizationId: primaryOrgId,
      expiresAt: sessionExpires,
      ipAddress: request.headers.get('cf-connecting-ip') || null,
      userAgent: request.headers.get('user-agent') || null,
      createdAt: nowDate,
      updatedAt: nowDate,
    });

    // Sign cookie token using Better Auth's HMAC-SHA256 format (`token.base64sig`)
    const secret = envMap.BETTER_AUTH_SECRET || (isLocal ? 'dev-fallback-secret-change-in-production-32chars' : '');
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(secret),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign']
    );
    const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(sessionToken));
    const sigBase64 = btoa(String.fromCharCode(...new Uint8Array(sigBuf)));
    const signedCookieValue = encodeURIComponent(`${sessionToken}.${sigBase64}`);
    const isSecure = url.protocol === 'https:';
    const cookieName = isSecure ? '__Secure-better-auth.session_token' : 'better-auth.session_token';
    const cookieStr = `${cookieName}=${signedCookieValue}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${7 * 24 * 60 * 60}${isSecure ? '; Secure' : ''}`;

    return new Response(JSON.stringify({ ok: true, redirectTo: '/portal' }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Set-Cookie': cookieStr,
      },
    });
  } catch (err) {
    console.error('[magic-link]', err);
    return Response.json({ error: 'Could not process sign-in link.' }, { status: 500 });
  }
};
