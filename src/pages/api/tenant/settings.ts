import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { eq } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '@/db';
import { organization, tenantSettings } from '@/db/schema';
import { ClassroomRatioOverridesSchema, getCompliancePack } from '@/lib/compliance';
import {
  OptionalCompliancePresetSchema,
  OptionalIanaTimezoneSchema,
  OptionalStateCodeSchema,
} from '@/lib/tenant';

export const SettingsSchema = z.object({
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
  schoolAgeBreakWeeklyDollars: z.coerce.number().min(0).optional(),
  infantHourlyDollars: z.coerce.number().min(0).optional(),
  toddlerHourlyDollars: z.coerce.number().min(0).optional(),
  preschoolHourlyDollars: z.coerce.number().min(0).optional(),
  schoolAgeHourlyDollars: z.coerce.number().min(0).optional(),
  weeklyIncludedHours: z.coerce.number().int().min(1).max(168).optional(),
  latePickupFeeDollars: z.coerce.number().min(0),
  lateStrikeMinutes: z.coerce.number().int().min(15).max(180),
  kioskRequireSignature: z.boolean().optional(),
  kinderBridgeProviderId: z.string().optional(),
  compliancePreset: OptionalCompliancePresetSchema,
  stateCode: OptionalStateCodeSchema,
  timezone: OptionalIanaTimezoneSchema,
  classroomRatios: ClassroomRatioOverridesSchema.nullable().optional(),
  resetClassroomRatios: z.boolean().optional(),
});

export interface ExistingTenantComplianceRow {
  compliancePreset?: string | null;
  stateCode?: string | null;
  timezone?: string | null;
  classroomRatiosJson?: string | null;
}

export function resolveSettingsCompliancePatch(
  d: Pick<
    z.infer<typeof SettingsSchema>,
    'compliancePreset' | 'stateCode' | 'timezone' | 'classroomRatios' | 'resetClassroomRatios'
  >,
  existing?: ExistingTenantComplianceRow | null
) {
  const existingPreset = existing?.compliancePreset?.trim() || 'ohio_dcy';
  const existingState = existing?.stateCode?.trim().toUpperCase() || 'OH';
  const existingTimezone = existing?.timezone?.trim() || 'America/New_York';
  const existingRatiosJson = existing?.classroomRatiosJson ?? null;

  let nextCompliancePreset = existingPreset;
  let nextStateCode = existingState;

  if (d.compliancePreset !== undefined) {
    const pack = getCompliancePack(d.compliancePreset, d.stateCode ?? existingState);
    nextCompliancePreset = pack.id;
    nextStateCode =
      pack.stateCode === 'US' ? (d.stateCode ?? existingState) || pack.stateCode : pack.stateCode;
  } else if (d.stateCode !== undefined) {
    nextStateCode = d.stateCode;
  }

  const nextTimezone = d.timezone !== undefined ? d.timezone : existingTimezone;

  let nextClassroomRatiosJson: string | null = existingRatiosJson;
  if (d.resetClassroomRatios === true || d.classroomRatios === null) {
    nextClassroomRatiosJson = null;
  } else if (d.classroomRatios !== undefined) {
    nextClassroomRatiosJson =
      Object.keys(d.classroomRatios).length === 0 ? null : JSON.stringify(d.classroomRatios);
  }

  return {
    compliancePreset: nextCompliancePreset,
    stateCode: nextStateCode,
    timezone: nextTimezone,
    classroomRatiosJson: nextClassroomRatiosJson,
  };
}

export const POST: APIRoute = async ({ request, locals }) => {
  if (!locals.organization || !['owner', 'admin'].includes(locals.memberRole ?? '')) {
    return Response.json({ error: 'Administrator access required.' }, { status: 403 });
  }

  try {
    const body = await request.json();
    const parsed = SettingsSchema.safeParse(body);
    if (!parsed.success) {
      return Response.json({ error: 'Invalid settings payload.', details: parsed.error.flatten() }, { status: 400 });
    }

    const d = parsed.data;
    const db = getDb(getWorkerEnv(locals).DB);
    const existingSettings =
      locals.tenantSettings ??
      (
        await db
          .select()
          .from(tenantSettings)
          .where(eq(tenantSettings.organizationId, locals.organization.id))
          .limit(1)
      )[0] ??
      null;

    const compliancePatch = resolveSettingsCompliancePatch(d, existingSettings);

    await db
      .update(tenantSettings)
      .set({
        legalName: d.legalName,
        tagline: d.tagline || existingSettings?.tagline || 'Licensed Childcare Operations',
        licenseNumber: d.licenseNumber || '',
        licensedCapacity: d.licensedCapacity,
        address: d.address || '',
        phone: d.phone || '',
        email: d.email ?? existingSettings?.email ?? '',
        administratorName: d.administratorName || '',
        ownerName: d.ownerName ?? existingSettings?.ownerName ?? '',
        operatingHours: d.operatingHours ?? existingSettings?.operatingHours ?? '',
        compliancePreset: compliancePatch.compliancePreset,
        stateCode: compliancePatch.stateCode,
        timezone: compliancePatch.timezone,
        classroomRatiosJson: compliancePatch.classroomRatiosJson,
        infantWeeklyCents: Math.round(d.infantWeeklyDollars * 100),
        toddlerWeeklyCents: Math.round(d.toddlerWeeklyDollars * 100),
        preschoolWeeklyCents: Math.round(d.preschoolWeeklyDollars * 100),
        schoolAgeWeeklyCents: Math.round(d.schoolAgeWeeklyDollars * 100),
        ...(d.schoolAgeBreakWeeklyDollars !== undefined
          ? { schoolAgeBreakWeeklyCents: Math.round(d.schoolAgeBreakWeeklyDollars * 100) }
          : {}),
        ...(d.infantHourlyDollars !== undefined ? { infantHourlyCents: Math.round(d.infantHourlyDollars * 100) } : {}),
        ...(d.toddlerHourlyDollars !== undefined ? { toddlerHourlyCents: Math.round(d.toddlerHourlyDollars * 100) } : {}),
        ...(d.preschoolHourlyDollars !== undefined
          ? { preschoolHourlyCents: Math.round(d.preschoolHourlyDollars * 100) }
          : {}),
        ...(d.schoolAgeHourlyDollars !== undefined
          ? { schoolAgeHourlyCents: Math.round(d.schoolAgeHourlyDollars * 100) }
          : {}),
        ...(d.weeklyIncludedHours !== undefined ? { weeklyIncludedHours: d.weeklyIncludedHours } : {}),
        latePickupFeeCents: Math.round(d.latePickupFeeDollars * 100),
        lateStrikeMinutes: d.lateStrikeMinutes,
        ...(d.kioskRequireSignature !== undefined ? { kioskRequireSignature: d.kioskRequireSignature } : {}),
        kinderBridgeProviderId: d.kinderBridgeProviderId || null,
        updatedAt: new Date().toISOString(),
      })
      .where(eq(tenantSettings.organizationId, locals.organization.id));

    if (d.compliancePreset !== undefined || d.stateCode !== undefined) {
      let existingMeta: Record<string, unknown> = {};
      if (locals.organization.metadata) {
        try {
          const parsedMeta: unknown = JSON.parse(locals.organization.metadata);
          if (parsedMeta && typeof parsedMeta === 'object' && !Array.isArray(parsedMeta)) {
            existingMeta = parsedMeta as Record<string, unknown>;
          }
        } catch {
          existingMeta = {};
        }
      }
      await db
        .update(organization)
        .set({
          metadata: JSON.stringify({
            ...existingMeta,
            state: compliancePatch.stateCode,
          }),
        })
        .where(eq(organization.id, locals.organization.id));
    }

    return Response.json({ ok: true, compliance: compliancePatch });
  } catch (err) {
    console.error('Settings update error:', err);
    return Response.json({ error: 'Failed to update settings.' }, { status: 500 });
  }
};
