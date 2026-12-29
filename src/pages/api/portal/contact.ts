import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { families } from '@/db/schema';
import { normalizeUsPhone } from '@/lib/auth';
import { resolveParentFamilyAccess } from '@/lib/family-access';

const ContactSchema = z.object({
  primaryPhone: z.string().min(7).max(30),
  cellPhone: z
    .string()
    .min(10, 'Please enter a valid 10-digit cell phone number')
    .max(30)
    .refine((v) => v.replace(/\D/g, '').length >= 10, 'Cell phone must contain at least 10 digits'),
  primaryEmail: z.string().email().optional().or(z.literal('')),
  address: z.string().max(200).optional(),
  smsOptIn: z.boolean().default(true),
  confirmed: z.boolean().refine((v) => v === true, 'Please check the box to confirm your contact information.'),
});

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.user || !locals.organization) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const parsed = ContactSchema.safeParse(await request.json());
  if (!parsed.success) {
    const firstErr = Object.values(parsed.error.flatten().fieldErrors).flat()[0];
    return Response.json({ error: firstErr || 'Please check your contact fields.' }, { status: 400 });
  }

  const d = parsed.data;
  const db = getDb(getWorkerEnv(locals).DB);
  const orgId = locals.organization.id;

  const access = await resolveParentFamilyAccess(db, orgId, locals.user.id);
  if (!access || !access.canManageFamily) {
    return Response.json({ error: 'No family record linked to this account.' }, { status: 404 });
  }
  const family = access.family;

  const confirmedAt = new Date().toISOString();
  await db
    .update(families)
    .set({
      primaryPhone: d.primaryPhone.trim(),
      cellPhone: d.cellPhone.trim(),
      primaryEmail: d.primaryEmail?.trim() || null,
      normalizedPhone: normalizeUsPhone(d.cellPhone.trim()),
      normalizedEmail: d.primaryEmail?.trim() ? d.primaryEmail.trim().toLowerCase() : null,
      address: d.address?.trim() || null,
      smsOptIn: d.smsOptIn,
      contactConfirmedAt: confirmedAt,
    })
    .where(and(eq(families.id, family.id), eq(families.organizationId, orgId)));

  return Response.json({ ok: true, contactConfirmedAt: confirmedAt });
};
