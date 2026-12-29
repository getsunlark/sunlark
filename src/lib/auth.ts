import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { organization, phoneNumber } from 'better-auth/plugins';
import { getDb } from '@/db';
import * as schema from '@/db/schema';
import { fetchWithTimeout } from '@/lib/http';

export function normalizeUsPhone(raw: string): string {
  const digits = raw.replace(/\D/g, '');
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith('1')) return `+${digits}`;
  if (raw.trim().startsWith('+') && digits.length >= 10) return `+${digits}`;
  return `+${digits}`;
}

export async function sendSmsViaTwilio(
  env: Record<string, string | undefined>,
  toPhone: string,
  body: string
): Promise<boolean> {
  const sid = env.TWILIO_ACCOUNT_SID?.trim();
  const token = env.TWILIO_AUTH_TOKEN?.trim();
  const from = env.TWILIO_FROM_NUMBER?.trim();
  if (!sid || !token || !from) return false;

  const authHeader = btoa(`${sid}:${token}`);
  const params = new URLSearchParams({ To: toPhone, From: from, Body: body });
  const res = await fetchWithTimeout(
    `https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`,
    {
      method: 'POST',
      headers: {
        Authorization: `Basic ${authHeader}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    },
    15_000
  );
  if (!res.ok) {
    let code: string | null = null;
    try {
      const data = (await res.json()) as { code?: number | string | null };
      if (data && data.code !== undefined && data.code !== null) {
        code = String(data.code);
      }
    } catch {
      code = null;
    }
    console.error(JSON.stringify({ event: 'twilio_sms_failed', status: res.status, code }));
    return false;
  }
  return true;
}

export function createAuth(
  env: Env,
  requestOrigin?: string,
  onOtpGenerated?: (code: string) => void
) {
  const db = getDb(env.DB);
  const envMap = env as unknown as Record<string, string | undefined>;
  const isLocalOrigin = Boolean(
    requestOrigin && (requestOrigin.startsWith('http://localhost') || requestOrigin.startsWith('http://127.0.0.1'))
  );
  const pinnedProdOrigin = envMap.APP_URL || envMap.BETTER_AUTH_URL;
  const baseURL = isLocalOrigin
    ? requestOrigin!
    : pinnedProdOrigin || requestOrigin || 'http://localhost:4321';

  const secret = envMap.BETTER_AUTH_SECRET;
  if (!secret && !isLocalOrigin && !baseURL.startsWith('http://localhost')) {
    throw new Error('BETTER_AUTH_SECRET is required in production environments.');
  }

  const trustedOrigins = Array.from(
    new Set(
      [
        baseURL,
        pinnedProdOrigin,
        ...(isLocalOrigin ? [requestOrigin] : []),
        'http://localhost:4321',
        'http://localhost:8788',
        'http://localhost:8794',
      ].filter(Boolean) as string[]
    )
  );

  return betterAuth({
    secret: secret || 'dev-fallback-secret-change-in-production-32chars',
    baseURL,
    trustedOrigins,
    database: drizzleAdapter(db, {
      provider: 'sqlite',
      schema: {
        user: schema.user,
        session: schema.session,
        account: schema.account,
        verification: schema.verification,
        organization: schema.organization,
        member: schema.member,
        invitation: schema.invitation,
      },
    }),
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 8,
    },
    plugins: [
      organization({
        allowUserToCreateOrganization: true,
      }),
      phoneNumber({
        otpLength: 6,
        expiresIn: 600, // 10 minutes
        sendOTP: async ({ phoneNumber: to, code }) => {
          onOtpGenerated?.(code);
          const messagingConfigured = Boolean(
            envMap.TWILIO_ACCOUNT_SID?.trim() &&
              envMap.TWILIO_AUTH_TOKEN?.trim() &&
              envMap.TWILIO_FROM_NUMBER?.trim()
          );
          if (messagingConfigured) {
            const sent = await sendSmsViaTwilio(
              envMap,
              to,
              `Your Sunlark Parent Portal verification code is ${code}. It expires in 10 minutes.`
            );
            if (!sent) {
              throw new Error('Twilio SMS delivery failed');
            }
          } else if (isLocalOrigin) {
            console.log(`[Parent OTP] ${to} -> ${code}`);
          }
        },
        signUpOnVerification: {
          getTempEmail: (phone) => `${phone.replace(/\D/g, '')}@parents.sunlark.local`,
          getTempName: (phone) => `Parent ${phone}`,
        },
      }),
    ],
  });
}

export type AuthInstance = ReturnType<typeof createAuth>;
