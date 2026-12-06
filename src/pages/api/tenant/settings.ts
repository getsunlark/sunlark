import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { tenantSettings } from '@/db/schema';

const SettingsSchema = z.object({
  legalName: z.string().min(2),
  tagline: z.string().optional(),
  licenseNumber: z.string().optional(),
  licensedCapacity: z.coerce.number().int().min(1).max(500),
  address: z.string().optional(),
  phone: z.string().optional(),
  email: z.string().optional(),
  administratorName: z.string().optional(),
  ownerName: z.string().optional(),
  operatingHours: z.string().optional(),
  infantWeeklyDollars: z.coerce.number().min(0),
  toddlerWeeklyDollars: z.coerce.number().min(0),
  preschoolWeeklyDollars: z.coerce.number().min(0),
  schoolAgeWeeklyDollars: z.coerce.number().min(0),
  latePickupFeeDollars: z.coerce.number().min(0),
  lateStrikeMinutes: z.coerce.number().int().min(15).max(180),
  kinderBridgeProviderId: z.string().optional(),
});

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.organization || !['owner', 'admin'].includes(locals.memberRole ?? '')) {
    return Response.json({ error: 'Administrator access required.' }, { status: 403 });
  }

  try {
    const body = await request.json();
    const parsed = SettingsSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json({ error: 'Invalid settings payload.' }, { status: 400 });
    }

    const d = parsed.data;
    const db = getDb(locals.runtime.env.DB);

    await db
      .update(tenantSettings)
      .set({
        legalName: d.legalName,
        tagline: d.tagline || 'Licensed Childcare Operations',
        licenseNumber: d.licenseNumber || '',
        licensedCapacity: d.licensedCapacity,
        address: d.address || '',
        phone: d.phone || '',
        email: d.email || '',
        administratorName: d.administratorName || '',
        ownerName: d.ownerName || '',
        operatingHours: d.operatingHours || '',
        infantWeeklyCents: Math.round(d.infantWeeklyDollars * 100),
        toddlerWeeklyCents: Math.round(d.toddlerWeeklyDollars * 100),
        preschoolWeeklyCents: Math.round(d.preschoolWeeklyDollars * 100),
        schoolAgeWeeklyCents: Math.round(d.schoolAgeWeeklyDollars * 100),
        latePickupFeeCents: Math.round(d.latePickupFeeDollars * 100),
        lateStrikeMinutes: d.lateStrikeMinutes,
        kinderBridgeProviderId: d.kinderBridgeProviderId || null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(tenantSettings.organizationId, locals.organization.id));

    return Response.json({ ok: true });
  } catch (err) {
    console.error('Settings update error:', err);
    return Response.json({ error: 'Failed to update settings.' }, { status: 500 });
  }
};
