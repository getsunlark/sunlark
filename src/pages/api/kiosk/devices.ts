import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { kioskDevices } from '@/db/schema';
import { generatePairingCode, sha256Hex } from '@/lib/kiosk-auth';

const CreateDeviceSchema = z.object({
  deviceName: z.string().min(2).max(60),
});

const RevokeDeviceSchema = z.object({
  deviceId: z.string().min(1),
});

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.user || !locals.organization || !['owner', 'admin'].includes(locals.memberRole ?? '')) {
    return Response.json({ error: 'Administrator access required.' }, { status: 403 });
  }

  const parsed = CreateDeviceSchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json({ error: 'Please provide a tablet/device name.' }, { status: 400 });
  }

  const db = getDb(getWorkerEnv(locals).DB);
  const pairingCode = generatePairingCode();
  const pairingCodeHash = await sha256Hex(pairingCode.replace(/-/g, '').toUpperCase());
  const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString(); // 15-minute window
  const id = crypto.randomUUID();

  await db.insert(kioskDevices).values({
    id,
    organizationId: locals.organization.id,
    deviceName: parsed.data.deviceName,
    pairingCodeHash,
    pairingExpiresAt: expiresAt,
    tokenHash: null,
    pairedAt: null,
    lastSeenAt: null,
    isRevoked: false,
    createdByUserId: locals.user.id,
    createdAt: new Date().toISOString(),
  });

  // Pairing code is shown ONCE to the administrator to type onto the front-desk tablet
  return Response.json({
    ok: true,
    deviceId: id,
    deviceName: parsed.data.deviceName,
    pairingCode,
    expiresAt,
  });
};

export const DELETE: APIRoute = async ({ request, locals }) => {
  if (!locals.organization || !['owner', 'admin'].includes(locals.memberRole ?? '')) {
    return Response.json({ error: 'Administrator access required.' }, { status: 403 });
  }

  const parsed = RevokeDeviceSchema.safeParse(await request.json());
  if (!parsed.success) {
    return Response.json({ error: 'Invalid device ID.' }, { status: 400 });
  }

  const db = getDb(getWorkerEnv(locals).DB);
  await db
    .update(kioskDevices)
    .set({ isRevoked: true, tokenHash: null, pairingCodeHash: null })
    .where(and(eq(kioskDevices.id, parsed.data.deviceId), eq(kioskDevices.organizationId, locals.organization.id)));

  return Response.json({ ok: true });
};
