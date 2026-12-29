import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { and, eq } from 'drizzle-orm';
import { getDb } from '@/db';
import { families, familyMembers, member, organization, session, user } from '@/db/schema';
import { createAuth } from '@/lib/auth';
import {
  checkTwilioVerifyCode,
  resolveTwilioOtpMode,
  sendTwilioVerifyCode,
  TwilioVerifyError,
} from '@/lib/twilio-verify';
import { POST as parentOtpPost } from '@/pages/api/auth/parent-otp';

const MIGRATIONS_DIR = join(import.meta.dir, '../../migrations');
const ORG_ID = 'org-sunlark-test';
const FAM_ID = 'fam-brooks-test';
const PRIMARY_EMAIL_USER_ID = 'user-existing-primary';
const TEST_PHONE = '+16145550199';
const TEST_SID = 'AC00000000000000000000000000000000';
const TEST_TOKEN = 'test-auth-token-value-1234567890';
const TEST_VERIFY_SID = 'VA00000000000000000000000000000000';
const TEST_SECRET = 'test-better-auth-secret-32-chars-minimum-ok';

function createMigratedD1(): { d1: D1Database; sqlite: DatabaseSync } {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON;');

  const files = readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();

  for (const file of files) {
    const rawSql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
    sqlite.exec(rawSql.replaceAll('--> statement-breakpoint', ''));
  }

  function makePrepared(sql: string, bound: unknown[] = []) {
    return {
      bind(...args: unknown[]) {
        return makePrepared(sql, args);
      },
      async all() {
        const stmt = sqlite.prepare(sql);
        const results = stmt.all(...(bound as never[]));
        return { results, success: true, meta: {} };
      },
      async raw() {
        const stmt = sqlite.prepare(sql);
        stmt.setReturnArrays(true);
        return stmt.all(...(bound as never[]));
      },
      async first(colName?: string) {
        const stmt = sqlite.prepare(sql);
        const row = stmt.get(...(bound as never[])) as Record<string, unknown> | undefined;
        if (!row) return null;
        return colName ? row[colName] : row;
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        const info = stmt.run(...(bound as never[]));
        return { results: [], success: true, meta: { changes: info.changes } };
      },
    };
  }

  const d1 = {
    prepare(sql: string) {
      return makePrepared(sql);
    },
    async batch(stmts: Array<{ run: () => Promise<unknown> }>) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 1, duration: 0 };
    },
  } as unknown as D1Database;

  return { d1, sqlite };
}

function makeEnv(d1: D1Database, overrides: Record<string, string | undefined> = {}): Env {
  return {
    DB: d1,
    BETTER_AUTH_SECRET: TEST_SECRET,
    APP_URL: 'https://getsunlark.com',
    ...overrides,
  } as unknown as Env;
}

async function callParentOtp(
  env: Env,
  origin: string,
  body: Record<string, unknown>
): Promise<Response> {
  const url = new URL(`${origin}/api/auth/parent-otp`);
  const request = new Request(url.toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return parentOtpPost({
    request,
    url,
    locals: { env },
  } as unknown as Parameters<typeof parentOtpPost>[0]);
}

describe('resolveTwilioOtpMode', () => {
  it('returns verify when SID, token, and Verify service SID are set and prefers verify over messaging', () => {
    expect(
      resolveTwilioOtpMode({
        TWILIO_ACCOUNT_SID: TEST_SID,
        TWILIO_AUTH_TOKEN: TEST_TOKEN,
        TWILIO_VERIFY_SERVICE_SID: TEST_VERIFY_SID,
      })
    ).toBe('verify');

    expect(
      resolveTwilioOtpMode({
        TWILIO_ACCOUNT_SID: TEST_SID,
        TWILIO_AUTH_TOKEN: TEST_TOKEN,
        TWILIO_VERIFY_SERVICE_SID: TEST_VERIFY_SID,
        TWILIO_FROM_NUMBER: '+16145550100',
      })
    ).toBe('verify');
  });

  it('returns messaging when SID, token, and from number are set without Verify service SID', () => {
    expect(
      resolveTwilioOtpMode({
        TWILIO_ACCOUNT_SID: TEST_SID,
        TWILIO_AUTH_TOKEN: TEST_TOKEN,
        TWILIO_FROM_NUMBER: '+16145550100',
      })
    ).toBe('messaging');
  });

  it('returns none when credentials are missing or whitespace-only', () => {
    expect(resolveTwilioOtpMode({})).toBe('none');
    expect(
      resolveTwilioOtpMode({
        TWILIO_ACCOUNT_SID: TEST_SID,
        TWILIO_AUTH_TOKEN: '   ',
        TWILIO_VERIFY_SERVICE_SID: TEST_VERIFY_SID,
      })
    ).toBe('none');
    expect(
      resolveTwilioOtpMode({
        TWILIO_ACCOUNT_SID: TEST_SID,
        TWILIO_AUTH_TOKEN: TEST_TOKEN,
        TWILIO_VERIFY_SERVICE_SID: '  ',
        TWILIO_FROM_NUMBER: '',
      })
    ).toBe('none');
  });
});

describe('Twilio Verify v2 client', () => {
  const creds = {
    TWILIO_ACCOUNT_SID: TEST_SID,
    TWILIO_AUTH_TOKEN: TEST_TOKEN,
    TWILIO_VERIFY_SERVICE_SID: TEST_VERIFY_SID,
  };

  it('sends Basic Auth form-encoded verification request to Verify v2 URL', async () => {
    let seenUrl = '';
    let seenInit: RequestInit | undefined;

    const fakeFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(input);
      seenInit = init;
      return Response.json({ sid: 'VE123456', status: 'pending' }, { status: 201 });
    }) as typeof fetch;

    const res = await sendTwilioVerifyCode(creds, TEST_PHONE, fakeFetch);
    expect(res).toEqual({ sid: 'VE123456', status: 'pending' });
    expect(seenUrl).toBe(`https://verify.twilio.com/v2/Services/${TEST_VERIFY_SID}/Verifications`);
    expect(seenInit?.method).toBe('POST');
    const headers = new Headers(seenInit?.headers);
    expect(headers.get('Authorization')).toBe(`Basic ${btoa(`${TEST_SID}:${TEST_TOKEN}`)}`);
    expect(headers.get('Content-Type')).toBe('application/x-www-form-urlencoded');
    const params = new URLSearchParams(String(seenInit?.body));
    expect(params.get('To')).toBe(TEST_PHONE);
    expect(params.get('Channel')).toBe('sms');
  });

  it('handles approved, pending, and 404 expired checks', async () => {
    const approvedFetch: typeof fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(
        `https://verify.twilio.com/v2/Services/${TEST_VERIFY_SID}/VerificationCheck`
      );
      const params = new URLSearchParams(String(init?.body));
      expect(params.get('To')).toBe(TEST_PHONE);
      expect(params.get('Code')).toBe('123456');
      return Response.json({ status: 'approved' }, { status: 200 });
    }) as typeof fetch;
    expect(await checkTwilioVerifyCode(creds, TEST_PHONE, '123456', approvedFetch)).toEqual({
      approved: true,
      status: 'approved',
    });

    const pendingFetch: typeof fetch = (async () =>
      Response.json({ status: 'pending' }, { status: 200 })) as typeof fetch;
    expect(await checkTwilioVerifyCode(creds, TEST_PHONE, '654321', pendingFetch)).toEqual({
      approved: false,
      status: 'pending',
    });

    const expiredFetch: typeof fetch = (async () =>
      Response.json({ code: 20404, message: 'Not found' }, { status: 404 })) as typeof fetch;
    expect(await checkTwilioVerifyCode(creds, TEST_PHONE, '654321', expiredFetch)).toEqual({
      approved: false,
      status: 'expired',
    });
  });

  it('throws TwilioVerifyError with status and Twilio errorCode on API errors', async () => {
    const cases: Array<{ status: number; code: number; expectedCode: string }> = [
      { status: 429, code: 60203, expectedCode: '60203' },
      { status: 400, code: 60200, expectedCode: '60200' },
      { status: 500, code: 20500, expectedCode: '20500' },
    ];

    for (const c of cases) {
      const errFetch: typeof fetch = (async () =>
        Response.json({ code: c.code, message: 'Error' }, { status: c.status })) as typeof fetch;
      try {
        await sendTwilioVerifyCode(creds, TEST_PHONE, errFetch);
        throw new Error('Expected TwilioVerifyError');
      } catch (err) {
        expect(err).toBeInstanceOf(TwilioVerifyError);
        const tvErr = err as TwilioVerifyError;
        expect(tvErr.status).toBe(c.status);
        expect(tvErr.errorCode).toBe(c.expectedCode);
      }
    }
  });
});

describe('POST /api/auth/parent-otp with Twilio Verify v2', () => {
  const originalFetch = globalThis.fetch;
  let sqlite: DatabaseSync;
  let d1: D1Database;

  const verifyCreds = {
    TWILIO_ACCOUNT_SID: TEST_SID,
    TWILIO_AUTH_TOKEN: TEST_TOKEN,
    TWILIO_VERIFY_SERVICE_SID: TEST_VERIFY_SID,
  };

  beforeEach(async () => {
    const ctx = createMigratedD1();
    sqlite = ctx.sqlite;
    d1 = ctx.d1;
    const db = getDb(d1);
    const now = new Date('2026-12-29T12:00:00.000Z');
    const nowIso = now.toISOString();

    await db.insert(organization).values({
      id: ORG_ID,
      name: 'Sunlark Demo Center',
      slug: 'sunlark-demo',
      createdAt: now,
    });

    await db.insert(families).values({
      id: FAM_ID,
      organizationId: ORG_ID,
      linkedUserId: null,
      primaryGuardianName: 'Maya Brooks',
      primaryRelationship: 'Mother',
      primaryPhone: '614-555-0199',
      cellPhone: null,
      smsOptIn: false,
      primaryEmail: 'maya.brooks@example.com',
      normalizedPhone: TEST_PHONE,
      normalizedEmail: 'maya.brooks@example.com',
      secondaryGuardianName: 'Devon Brooks',
      kioskPin: '1234',
      status: 'active',
      createdAt: nowIso,
    });
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    sqlite.close();
  });

  it('sends OTP via Twilio Verify v2 and omits devCode', async () => {
    globalThis.fetch = (async () =>
      Response.json({ sid: 'VE_SEND_OK', status: 'pending' }, { status: 201 })) as typeof fetch;

    const env = makeEnv(d1, verifyCreds);
    const res = await callParentOtp(env, 'https://getsunlark.com', {
      action: 'send',
      phone: '(614) 555-0199',
    });

    expect(res.status).toBe(200);
    const data = (await res.json()) as Record<string, unknown>;
    expect(data.ok).toBe(true);
    expect(data.phone).toBe(TEST_PHONE);
    expect(data.devCode).toBeUndefined();
  });

  it('maps Verify send rate limits (429/60203) to 429 and upstream 500 to 502', async () => {
    const env = makeEnv(d1, verifyCreds);

    globalThis.fetch = (async () =>
      Response.json({ code: 60203 }, { status: 429 })) as typeof fetch;
    const rlRes = await callParentOtp(env, 'https://getsunlark.com', {
      action: 'send',
      phone: TEST_PHONE,
    });
    expect(rlRes.status).toBe(429);

    globalThis.fetch = (async () =>
      Response.json({ code: 20500 }, { status: 500 })) as typeof fetch;
    const errRes = await callParentOtp(env, 'https://getsunlark.com', {
      action: 'send',
      phone: TEST_PHONE,
    });
    expect(errRes.status).toBe(502);
  });

  it('rejects pending, 404 expired, and 60202 max-attempt codes with 400 and no Set-Cookie', async () => {
    const env = makeEnv(d1, verifyCreds);

    globalThis.fetch = (async () =>
      Response.json({ status: 'pending' }, { status: 200 })) as typeof fetch;
    const pendingRes = await callParentOtp(env, 'https://getsunlark.com', {
      action: 'verify',
      phone: TEST_PHONE,
      code: '111111',
    });
    expect(pendingRes.status).toBe(400);
    expect(pendingRes.headers.get('set-cookie')).toBeNull();

    globalThis.fetch = (async () =>
      Response.json({ code: 20404 }, { status: 404 })) as typeof fetch;
    const expiredRes = await callParentOtp(env, 'https://getsunlark.com', {
      action: 'verify',
      phone: TEST_PHONE,
      code: '111111',
    });
    expect(expiredRes.status).toBe(400);
    expect(expiredRes.headers.get('set-cookie')).toBeNull();

    globalThis.fetch = (async () =>
      Response.json({ code: 60202 }, { status: 403 })) as typeof fetch;
    const maxRes = await callParentOtp(env, 'https://getsunlark.com', {
      action: 'verify',
      phone: TEST_PHONE,
      code: '111111',
    });
    expect(maxRes.status).toBe(400);
    const maxData = (await maxRes.json()) as { error?: string };
    expect(maxData.error).toContain('request a new');
    expect(maxRes.headers.get('set-cookie')).toBeNull();
  });

  it('creates user, links family, mints valid Better Auth session cookie on approved Verify check', async () => {
    globalThis.fetch = (async () =>
      Response.json({ status: 'approved' }, { status: 200 })) as typeof fetch;

    const env = makeEnv(d1, verifyCreds);
    const res = await callParentOtp(env, 'https://getsunlark.com', {
      action: 'verify',
      phone: TEST_PHONE,
      code: '482910',
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; redirectTo: string };
    expect(body).toEqual({ ok: true, redirectTo: '/portal' });

    const setCookie = res.headers.get('set-cookie');
    expect(setCookie).toBeTruthy();
    expect(setCookie).toContain('__Secure-better-auth.session_token=');

    const db = getDb(d1);
    const [createdUser] = await db.select().from(user).where(eq(user.phoneNumber, TEST_PHONE));
    expect(createdUser).toBeTruthy();
    expect(createdUser.name).toBe('Maya Brooks');
    expect(createdUser.phoneNumberVerified).toBe(true);

    const [updatedFamily] = await db.select().from(families).where(eq(families.id, FAM_ID));
    expect(updatedFamily.linkedUserId).toBe(createdUser.id);
    expect(updatedFamily.smsOptIn).toBe(true);
    expect(updatedFamily.contactConfirmedAt).toBeTruthy();

    const [memberRow] = await db
      .select()
      .from(member)
      .where(and(eq(member.organizationId, ORG_ID), eq(member.userId, createdUser.id)));
    expect(memberRow?.role).toBe('parent');

    const [sessionRow] = await db.select().from(session).where(eq(session.userId, createdUser.id));
    expect(sessionRow?.activeOrganizationId).toBe(ORG_ID);

    // Confirm the minted cookie resolves a real Better Auth session
    const cookiePair = setCookie!.split(';')[0];
    const auth = createAuth(env, 'https://getsunlark.com');
    const resolved = await auth.api.getSession({
      headers: new Headers({ cookie: cookiePair }),
    });
    expect(resolved?.user.id).toBe(createdUser.id);
    expect((resolved?.session as { activeOrganizationId?: string | null })?.activeOrganizationId).toBe(
      ORG_ID
    );
  });

  it('preserves existing primary user and grants co_parent access in family_members', async () => {
    const db = getDb(d1);
    const now = new Date('2026-12-29T12:00:00.000Z');
    await db.insert(user).values({
      id: PRIMARY_EMAIL_USER_ID,
      name: 'Maya Brooks',
      email: 'maya.brooks@example.com',
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
    await db.update(families).set({ linkedUserId: PRIMARY_EMAIL_USER_ID }).where(eq(families.id, FAM_ID));

    globalThis.fetch = (async () =>
      Response.json({ status: 'approved' }, { status: 200 })) as typeof fetch;

    const env = makeEnv(d1, verifyCreds);
    const res = await callParentOtp(env, 'https://getsunlark.com', {
      action: 'verify',
      phone: TEST_PHONE,
      code: '482910',
    });
    expect(res.status).toBe(200);

    const [fam] = await db.select().from(families).where(eq(families.id, FAM_ID));
    expect(fam.linkedUserId).toBe(PRIMARY_EMAIL_USER_ID);

    const [phoneUser] = await db.select().from(user).where(eq(user.phoneNumber, TEST_PHONE));
    expect(phoneUser).toBeTruthy();
    expect(phoneUser.id).not.toBe(PRIMARY_EMAIL_USER_ID);

    const [fm] = await db
      .select()
      .from(familyMembers)
      .where(
        and(
          eq(familyMembers.organizationId, ORG_ID),
          eq(familyMembers.familyId, FAM_ID),
          eq(familyMembers.userId, phoneUser.id)
        )
      );
    expect(fm?.accessLevel).toBe('co_parent');
    expect(fm?.status).toBe('active');
  });

  it('returns 503 on unconfigured production requests', async () => {
    const env = makeEnv(d1);
    const res = await callParentOtp(env, 'https://getsunlark.com', {
      action: 'send',
      phone: TEST_PHONE,
    });
    expect(res.status).toBe(503);
  });

  it('supports unconfigured localhost devCode send and verify flow', async () => {
    const env = makeEnv(d1, { APP_URL: 'http://localhost:4321' });

    const sendRes = await callParentOtp(env, 'http://localhost:4321', {
      action: 'send',
      phone: TEST_PHONE,
    });
    expect(sendRes.status).toBe(200);
    const sendData = (await sendRes.json()) as { ok: boolean; devCode?: string };
    expect(sendData.ok).toBe(true);
    expect(sendData.devCode).toMatch(/^\d{6}$/);

    const verifyRes = await callParentOtp(env, 'http://localhost:4321', {
      action: 'verify',
      phone: TEST_PHONE,
      code: sendData.devCode!,
    });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.headers.get('set-cookie')).toContain('better-auth.session_token=');
  });
});
