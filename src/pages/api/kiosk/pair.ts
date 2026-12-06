import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { kioskDevices } from '@/db/schema';
import {
  buildKioskCookieHeader,
  clearKioskCookieHeader,
  generateRandomToken,
  sha256Hex,
} from '@/lib/kiosk-auth';

const PairSchema = z.object({
  pairingCode: z.string().min(6).max(16),
});

export const POST: APIRoute = async ({ request, locals, url }) => {
  try {
    const parsed = PairSchema.safeParse(await request.json());
    if (!parsed.success) {
      return Response.json({ error: 'Enter the 8-character pairing code from Admin Settings.' }, { status: 400 });
    }

    const normalized = parsed.data.pairingCode.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    const codeHash = await sha256Hex(normalized);
    const db = getDb(getWorkerEnv(locals).DB);

    const [device] = await db
      .select()
      .from(kioskDevices)
      .where(and(eq(kioskDevices.pairingCodeHash, codeHash), eq(kioskDevices.isRevoked, false)))
      .limit(1);

    if (!device) {
      return Response.json({ error: 'Invalid or already used pairing code.' }, { status: 404 });
    }

    if (device.pairingExpiresAt && new Date(device.pairingExpiresAt).getTime() < Date.now()) {
      return Response.json({ error: 'Pairing code expired. Generate a new code in Admin Settings.' }, { status: 410 });
    }

    const rawToken = generateRandomToken(32);
    const tokenHash = await sha256Hex(rawToken);
    const now = new Date().toISOString();

    await db
      .update(kioskDevices)
      .set({
        pairingCodeHash: null,
        pairingExpiresAt: null,
        tokenHash,
        pairedAt: now,
        lastSeenAt: now,
      })
      .where(eq(kioskDevices.id, device.id));

    const isSecure = url.protocol === 'https:';
    return new Response(JSON.stringify({ ok: true, deviceName: device.deviceName }), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'Set-Cookie': buildKioskCookieHeader(device.id, rawToken, isSecure),
      },
    });
  } catch (err) {
    console.error('Kiosk pair error:', err);
    return Response.json({ error: 'Failed to pair tablet.' }, { status: 500 });
  }
};

export const DELETE: APIRoute = async () => {
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'Set-Cookie': clearKioskCookieHeader(),
    },
  });
};
