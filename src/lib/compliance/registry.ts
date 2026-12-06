import { GENERIC_US_PACK } from './packs/generic-us';
import { OHIO_DCY_PACK } from './packs/ohio-dcy';
import { PENNSYLVANIA_DHS_PACK } from './packs/pennsylvania-dhs';
import { TEXAS_HHSC_PACK } from './packs/texas-hhsc';
import {
  ClassroomRatioOverridesSchema,
  CompliancePackSchema,
  type ClassroomRatioOverrides,
  type CompliancePack,
  type CompliancePresetId,
  type DefaultClassroom,
  type RatioBand,
} from './schema';

const RAW_PACKS: CompliancePack[] = [
  OHIO_DCY_PACK,
  PENNSYLVANIA_DHS_PACK,
  TEXAS_HHSC_PACK,
  GENERIC_US_PACK,
];

/**
 * All registered compliance packs, validated against CompliancePackSchema at load time.
 */
export const COMPLIANCE_PACKS: readonly CompliancePack[] = Object.freeze(
  RAW_PACKS.map((pack) => CompliancePackSchema.parse(pack))
);

/**
 * Lookup map keyed by CompliancePresetId.
 */
export const COMPLIANCE_PACK_MAP: Readonly<Record<CompliancePresetId, CompliancePack>> = Object.freeze(
  COMPLIANCE_PACKS.reduce(
    (acc, pack) => {
      acc[pack.id] = pack;
      return acc;
    },
    {} as Record<CompliancePresetId, CompliancePack>
  )
);

/**
 * Resolve a compliance pack by preset ID first, then by state code.
 * - Unknown/missing stateCode falls back to `generic_us` when a non-empty stateCode
 *   is explicitly given (e.g., `'CA'` -> `generic_us`).
 * - When neither `presetId` nor `stateCode` resolves (e.g., both empty/null or an
 *   unknown presetId without a stateCode), defaults to `ohio_dcy` for backwards
 *   compatibility with legacy tenant records.
 */
export function getCompliancePack(
  presetId?: string | null,
  stateCode?: string | null
): CompliancePack {
  const normalizedPreset = presetId?.trim().toLowerCase();
  if (normalizedPreset && normalizedPreset in COMPLIANCE_PACK_MAP) {
    return COMPLIANCE_PACK_MAP[normalizedPreset as CompliancePresetId];
  }

  const normalizedState = stateCode?.trim().toUpperCase();
  if (normalizedState) {
    const byState = COMPLIANCE_PACKS.find(
      (pack) => pack.stateCode.toUpperCase() === normalizedState
    );
    return byState ?? COMPLIANCE_PACK_MAP.generic_us;
  }

  return COMPLIANCE_PACK_MAP.ohio_dcy;
}

/**
 * Safely parse and Zod-validate `tenant_settings.classroom_ratios_json`.
 * Returns `{}` on null, empty string, malformed JSON, or out-of-range overrides.
 */
export function parseClassroomOverrides(json?: string | null): ClassroomRatioOverrides {
  if (!json || typeof json !== 'string' || json.trim() === '') {
    return {};
  }

  try {
    const parsed: unknown = JSON.parse(json);
    const validated = ClassroomRatioOverridesSchema.safeParse(parsed);
    if (!validated.success) {
      return {};
    }
    return validated.data;
  } catch {
    return {};
  }
}

export interface TenantComplianceSettingsInput {
  compliancePreset?: string | null;
  stateCode?: string | null;
  timezone?: string | null;
  classroomRatiosJson?: string | null;
}

export interface ResolvedTenantCompliance {
  pack: CompliancePack;
  timezone: string;
  classrooms: DefaultClassroom[];
  overrides: ClassroomRatioOverrides;
}

/**
 * Resolve the effective compliance pack, IANA timezone, and merged classroom ratios
 * from a tenant's `tenant_settings` row (or null/undefined for defaults).
 */
export function resolveTenantCompliance(
  settings?: TenantComplianceSettingsInput | null
): ResolvedTenantCompliance {
  const pack = getCompliancePack(settings?.compliancePreset, settings?.stateCode);
  const overrides = parseClassroomOverrides(settings?.classroomRatiosJson);
  const classrooms: DefaultClassroom[] = pack.defaultClassrooms.map((room) => {
    const override = overrides[room.id];
    if (!override) {
      return { ...room };
    }
    return {
      ...room,
      ratio: override.ratio,
      maxGroup: override.maxGroup,
    };
  });

  const timezone = settings?.timezone?.trim() || pack.defaultTimezone;

  return {
    pack,
    timezone,
    classrooms,
    overrides,
  };
}

/**
 * Look up the statutory staff-to-child ratio and max group size for a child's age
 * in months using the given compliance pack (defaults to `OHIO_DCY_PACK`).
 */
export function getRatioForAgeMonths(
  ageMonths: number,
  pack: CompliancePack = COMPLIANCE_PACK_MAP.ohio_dcy
): Pick<RatioBand, 'maxChildrenPerStaff' | 'maxGroupSize' | 'band'> {
  for (const band of pack.ratioBands) {
    if (ageMonths < band.maxAgeMonths) {
      return {
        maxChildrenPerStaff: band.maxChildrenPerStaff,
        maxGroupSize: band.maxGroupSize,
        band: band.band,
      };
    }
  }

  const fallbackBand = pack.ratioBands[pack.ratioBands.length - 1];
  return {
    maxChildrenPerStaff: fallbackBand.maxChildrenPerStaff,
    maxGroupSize: fallbackBand.maxGroupSize,
    band: fallbackBand.band,
  };
}
