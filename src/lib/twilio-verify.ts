import { fetchWithTimeout } from '@/lib/http';

export type TwilioOtpMode = 'verify' | 'messaging' | 'none';

export class TwilioVerifyError extends Error {
  readonly status: number;
  readonly errorCode: string | null;

  constructor(status: number, errorCode: string | null) {
    super(
      errorCode
        ? `Twilio Verify error (${status}, code ${errorCode})`
        : `Twilio Verify error (${status})`
    );
    this.name = 'TwilioVerifyError';
    this.status = status;
    this.errorCode = errorCode;
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;

function readTrimmed(env: Record<string, string | undefined>, key: string): string {
  const val = env[key];
  return typeof val === 'string' ? val.trim() : '';
}

function basicAuthHeader(accountSid: string, authToken: string): string {
  return `Basic ${btoa(`${accountSid}:${authToken}`)}`;
}

async function readTwilioErrorCode(response: Response): Promise<string | null> {
  try {
    const data = (await response.json()) as { code?: number | string | null };
    if (data && data.code !== undefined && data.code !== null) {
      return String(data.code);
    }
    return null;
  } catch {
    return null;
  }
}

export function resolveTwilioOtpMode(env: Record<string, string | undefined>): TwilioOtpMode {
  const sid = readTrimmed(env, 'TWILIO_ACCOUNT_SID');
  const token = readTrimmed(env, 'TWILIO_AUTH_TOKEN');
  const verifySid = readTrimmed(env, 'TWILIO_VERIFY_SERVICE_SID');
  const from = readTrimmed(env, 'TWILIO_FROM_NUMBER');

  if (sid && token && verifySid) return 'verify';
  if (sid && token && from) return 'messaging';
  return 'none';
}

export async function sendTwilioVerifyCode(
  env: Record<string, string | undefined>,
  toPhone: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ sid: string; status: string }> {
  const sid = readTrimmed(env, 'TWILIO_ACCOUNT_SID');
  const token = readTrimmed(env, 'TWILIO_AUTH_TOKEN');
  const verifyServiceSid = readTrimmed(env, 'TWILIO_VERIFY_SERVICE_SID');
  if (!sid || !token || !verifyServiceSid) {
    throw new Error('TWILIO_VERIFY_SERVICE_SID credentials are not configured');
  }

  const url = `https://verify.twilio.com/v2/Services/${encodeURIComponent(verifyServiceSid)}/Verifications`;
  const params = new URLSearchParams({ To: toPhone, Channel: 'sms' });
  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: {
        Authorization: basicAuthHeader(sid, token),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    },
    DEFAULT_TIMEOUT_MS,
    fetchImpl
  );

  if (!res.ok) {
    throw new TwilioVerifyError(res.status, await readTwilioErrorCode(res));
  }

  const data = (await res.json()) as { sid?: string; status?: string };
  return { sid: String(data.sid ?? ''), status: String(data.status ?? '') };
}

export async function checkTwilioVerifyCode(
  env: Record<string, string | undefined>,
  toPhone: string,
  code: string,
  fetchImpl: typeof fetch = fetch
): Promise<{ approved: boolean; status: string }> {
  const sid = readTrimmed(env, 'TWILIO_ACCOUNT_SID');
  const token = readTrimmed(env, 'TWILIO_AUTH_TOKEN');
  const verifyServiceSid = readTrimmed(env, 'TWILIO_VERIFY_SERVICE_SID');
  if (!sid || !token || !verifyServiceSid) {
    throw new Error('TWILIO_VERIFY_SERVICE_SID credentials are not configured');
  }

  const url = `https://verify.twilio.com/v2/Services/${encodeURIComponent(verifyServiceSid)}/VerificationCheck`;
  const params = new URLSearchParams({ To: toPhone, Code: code });
  const res = await fetchWithTimeout(
    url,
    {
      method: 'POST',
      headers: {
        Authorization: basicAuthHeader(sid, token),
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: params.toString(),
    },
    DEFAULT_TIMEOUT_MS,
    fetchImpl
  );

  if (res.status === 404) {
    return { approved: false, status: 'expired' };
  }
  if (!res.ok) {
    throw new TwilioVerifyError(res.status, await readTwilioErrorCode(res));
  }

  const data = (await res.json()) as { status?: string };
  const status = String(data.status ?? '');
  return { approved: status === 'approved', status };
}

export function logTwilioVerifyFailure(step: 'send' | 'check', error: unknown): void {
  const details =
    error instanceof TwilioVerifyError
      ? { status: error.status, code: error.errorCode }
      : { error: 'request_failed', kind: error instanceof Error ? error.name : typeof error };
  console.error(JSON.stringify({ event: 'twilio_verify_failed', step, ...details }));
}
