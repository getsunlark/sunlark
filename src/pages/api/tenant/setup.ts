import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { getPostHogServer, logToPostHog } from '@/lib/posthog-server';
import { member, organization, session, tenantSettings } from '@/db/schema';
import {
  OptionalCompliancePresetSchema,
  OptionalIanaTimezoneSchema,
  OptionalStateCodeSchema,
  resolveTenantComplianceDefaults,
  seedTenantDefaults,
} from '@/lib/tenant';

export const SetupSchema = z.object({
  name: z.string().min(2),
  slug: z
    .string()
    .min(2)
    .max(48)
    .regex(/^[a-z0-9-]+$/, 'Slug must be lowercase letters, numbers, and hyphens only'),
  legalName: z.string().min(2),
  licenseNumber: z.string().optional(),
  licensedCapacity: z.coerce.number().int().min(1).max(500).default(49),
  address: z.string().optional(),
  phone: z.string().optional(),
  email: z.string().email().optional().or(z.literal('')),
  administratorName: z.string().optional(),
  ownerName: z.string().optional(),
  operatingHours: z.string().optional(),
  compliancePreset: OptionalCompliancePresetSchema,
  stateCode: OptionalStateCodeSchema,
  timezone: OptionalIanaTimezoneSchema,
});

export function resolveSetupCompliance(input: {
  compliancePreset?: string;
  stateCode?: string;
  timezone?: string;
}) {
  const resolved = resolveTenantComplianceDefaults({
    compliancePreset: input.compliancePreset,
    stateCode: input.stateCode,
    timezone: input.timezone,
  });
  return {
    resolvedPack: resolved.pack,
    compliancePreset: resolved.compliancePreset,
    stateCode: resolved.stateCode,
    timezone: resolved.timezone,
    metadataState:
      resolved.pack.stateCode === 'US' ? resolved.stateCode : resolved.pack.stateCode,
  };
}

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.user || !locals.session) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const body = await request.json();
    const parsed = SetupSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json({ error: 'Invalid center setup details.', details: parsed.error.flatten() }, { status: 400 });
    }

    const d = parsed.data;
    const db = getDb(getWorkerEnv(locals).DB);
    const compliance = resolveSetupCompliance(d);

    const existing = await db.select().from(organization).where(eq(organization.slug, d.slug)).limit(1);
    if (existing.length > 0) {
      return Response.json({ error: 'That center URL slug is already taken. Try another.' }, { status: 409 });
    }

    const orgId = crypto.randomUUID();
    const now = new Date();

    await db.insert(organization).values({
      id: orgId,
      name: d.name,
      slug: d.slug,
      logo: '',
      createdAt: now,
      metadata: JSON.stringify({ state: compliance.metadataState }),
    });

    await db.insert(member).values({
      id: crypto.randomUUID(),
      organizationId: orgId,
      userId: locals.user.id,
      role: 'owner',
      createdAt: now,
    });

    await seedTenantDefaults(db, orgId, {
      legalName: d.legalName,
      licenseNumber: d.licenseNumber,
      licensedCapacity: d.licensedCapacity,
      address: d.address,
      phone: d.phone,
      email: d.email || locals.user.email,
      administratorName: d.administratorName || locals.user.name,
      ownerName: d.ownerName || locals.user.name,
      operatingHours: d.operatingHours,
      compliancePreset: compliance.compliancePreset,
      stateCode: compliance.stateCode,
      timezone: compliance.timezone,
    });

    await db
      .update(tenantSettings)
      .set({
        tagline: 'Licensed Childcare Operations',
        primaryColor: '#0F4C5C',
        logoUrl: '',
      })
      .where(eq(tenantSettings.organizationId, orgId));

    await db
      .update(session)
      .set({ activeOrganizationId: orgId, updatedAt: now })
      .where(eq(session.id, locals.session.id));

    const posthog = getPostHogServer(locals);
    if (posthog) {
      posthog.capture({
        event: 'organization_created',
        properties: {
          organization_id: orgId,
          compliance_preset: compliance.compliancePreset,
          state_code: compliance.stateCode,
          licensed_capacity: d.licensedCapacity,
        },
        groups: { organization: orgId },
      });
      logToPostHog(posthog, 'info', 'Organization setup completed', {
        organization_id: orgId,
        compliance_preset: compliance.compliancePreset,
      });
      await posthog.flush().catch(() => {});
    }

    return Response.json({ ok: true, organizationId: orgId, slug: d.slug });
  } catch (err) {
    console.error('Tenant setup error:', err);
    return Response.json({ error: 'Failed to create organization.' }, { status: 500 });
  }
};
