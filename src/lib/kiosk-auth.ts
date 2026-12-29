import { and, eq } from 'drizzle-orm';
import type { AppDb } from '@/db';
import { kioskDevices, organization, tenantSettings } from '@/db/schema';

export const KIOSK_COOKIE_NAME = 'kk_kiosk_device';

export async function sha256Hex(input: string): Promise<string> {
  const encoded = new TextEncoder().encode(input);
  const hashBuffer = await crypto.subtle.digest('SHA-256', encoded);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function generateRandomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function generatePairingCode(): string {
  // 8-character unambiguous uppercase code (e.g. K7M4-P9XQ)
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]);
  return `${chars.slice(0, 4).join('')}-${chars.slice(4).join('')}`;
}

export function generateKioskSigningCode(): string {
  // 6-character unambiguous uppercase code (e.g. K7M-4P9) for in-person kiosk enrollment signing
  const alphabet = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const chars = Array.from(bytes, (b) => alphabet[b % alphabet.length]);
  return `${chars.slice(0, 3).join('')}-${chars.slice(3).join('')}`;
}

export function normalizeKioskSigningCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function parseCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k === name) return decodeURIComponent(rest.join('='));
  }
  return null;
}

export function buildKioskCookieHeader(deviceId: string, rawToken: string, isSecure: boolean): string {
  const val = encodeURIComponent(`${deviceId}.${rawToken}`);
  const parts = [
    `${KIOSK_COOKIE_NAME}=${val}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=31536000', // 1 year (revocable anytime by admin in DB)
  ];
  if (isSecure) parts.push('Secure');
  return parts.join('; ');
}

export function clearKioskCookieHeader(): string {
  return `${KIOSK_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

export interface VerifiedKioskDevice {
  deviceId: string;
  deviceName: string;
  organizationId: string;
  orgName: string;
  orgSlug: string;
  logoUrl: string;
  primaryColor: string;
  accentColor: string;
  licensedCapacity: number;
  lateStrikeMinutes: number;
  latePickupFeeCents: number;
  kioskRequireSignature: boolean;
}

/**
 * Verifies the HttpOnly Kiosk Device cookie strictly against D1.
 * NEVER touches Better Auth user/admin sessions — zero privilege escalation possible.
 */
export async function verifyKioskRequest(db: AppDb, request: Request): Promise<VerifiedKioskDevice | null> {
  const raw = parseCookie(request.headers.get('cookie'), KIOSK_COOKIE_NAME);
  if (!raw || !raw.includes('.')) return null;

  const [deviceId, token] = raw.split('.');
  if (!deviceId || !token) return null;

  const [device] = await db
    .select()
    .from(kioskDevices)
    .where(and(eq(kioskDevices.id, deviceId), eq(kioskDevices.isRevoked, false)))
    .limit(1);

  if (!device || !device.tokenHash) return null;

  const computedHash = await sha256Hex(token);
  const a = new TextEncoder().encode(computedHash);
  const b = new TextEncoder().encode(device.tokenHash);
  if (a.byteLength !== b.byteLength) return null;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) {
    diff |= a[i] ^ b[i];
  }
  if (diff !== 0) {
    return null;
  }

  const [[org], [settings]] = await Promise.all([
    db.select().from(organization).where(eq(organization.id, device.organizationId)).limit(1),
    db.select().from(tenantSettings).where(eq(tenantSettings.organizationId, device.organizationId)).limit(1),
  ]);

  if (!org) return null;

  // Update lastSeenAt asynchronously (awaited cleanly per Workers best practices)
  await db
    .update(kioskDevices)
    .set({ lastSeenAt: new Date().toISOString() })
    .where(eq(kioskDevices.id, device.id));

  return {
    deviceId: device.id,
    deviceName: device.deviceName,
    organizationId: device.organizationId,
    orgName: settings?.legalName || org.name,
    orgSlug: org.slug,
    logoUrl: settings?.logoUrl || org.logo || '/assets/sunlark-icon.svg',
    primaryColor: settings?.primaryColor || '#0F4C5C',
    accentColor: settings?.accentColor || '#f5c543',
    licensedCapacity: settings?.licensedCapacity ?? 49,
    lateStrikeMinutes: settings?.lateStrikeMinutes ?? 60,
    latePickupFeeCents: settings?.latePickupFeeCents ?? 5000,
    kioskRequireSignature: Boolean(settings?.kioskRequireSignature),
  };
}
