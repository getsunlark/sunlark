import { z } from 'zod';

export const CompliancePresetIdSchema = z.enum([
  'ohio_dcy',
  'pennsylvania_dhs',
  'texas_hhsc',
  'generic_us',
]);
export type CompliancePresetId = z.infer<typeof CompliancePresetIdSchema>;

export const DrillFrequencySchema = z.enum([
  'monthly',
  'quarterly',
  'semi_annual',
  'annual',
  'none',
]);
export type DrillFrequency = z.infer<typeof DrillFrequencySchema>;

export const ClassroomIdSchema = z.enum([
  'Infants',
  'Toddlers',
  'Preschool',
  'School-Age',
]);
export type ClassroomId = z.infer<typeof ClassroomIdSchema>;

export const AgeGroupSchema = z.enum([
  'infant',
  'toddler',
  'preschool',
  'school_age',
]);
export type AgeGroup = z.infer<typeof AgeGroupSchema>;

export const ClassroomRatioOverrideEntrySchema = z.object({
  ratio: z.number().int().min(1).max(35),
  maxGroup: z.number().int().min(1).max(70),
});
export type ClassroomRatioOverride = z.infer<typeof ClassroomRatioOverrideEntrySchema>;

export const ClassroomRatioOverridesSchema = z.partialRecord(
  ClassroomIdSchema,
  ClassroomRatioOverrideEntrySchema
);
export type ClassroomRatioOverrides = Partial<Record<ClassroomId, ClassroomRatioOverride>>;

export const RatioBandSchema = z.object({
  maxAgeMonths: z.number().int().positive(),
  maxChildrenPerStaff: z.number().int().min(1).max(35),
  maxGroupSize: z.number().int().min(1).max(70),
  band: z.string().min(1),
});
export type RatioBand = z.infer<typeof RatioBandSchema>;

export const DefaultClassroomSchema = z.object({
  id: ClassroomIdSchema,
  ageGroup: AgeGroupSchema,
  ratio: z.number().int().min(1).max(35),
  maxGroup: z.number().int().min(1).max(70),
  label: z.string().min(1),
  tint: z.string().min(1),
});
export type DefaultClassroom = z.infer<typeof DefaultClassroomSchema>;

export const DrillRuleSchema = z.object({
  frequency: DrillFrequencySchema,
  activeMonths: z.array(z.number().int().min(1).max(12)).optional(),
  label: z.string().min(1),
});
export type DrillRule = z.infer<typeof DrillRuleSchema>;

export const ComplianceProvenanceStatusSchema = z.enum([
  'experimental',
  'operator_reviewed',
  'maintainer_verified',
]);
export type ComplianceProvenanceStatus = z.infer<typeof ComplianceProvenanceStatusSchema>;

export const ComplianceProvenanceSchema = z.object({
  status: ComplianceProvenanceStatusSchema,
  sourceUrls: z.array(
    z.url().refine((u) => u.startsWith('https://'), 'sourceUrls must use https://')
  ),
  lastReviewedAt: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'lastReviewedAt must be YYYY-MM-DD')
    .nullable(),
  reviewedBy: z.string().min(1).optional(),
  notes: z.string().min(1).optional(),
});
export type ComplianceProvenance = z.infer<typeof ComplianceProvenanceSchema>;

export const CompliancePackSchema = z
  .object({
    id: CompliancePresetIdSchema,
    stateCode: z.string().min(2).max(4),
    stateName: z.string().min(1),
    defaultTimezone: z.string().min(1),
    agencyName: z.string().min(1),
    agencyShortName: z.string().min(1),
    statuteCode: z.string().min(1),
    citations: z.object({
      ratios: z.string().min(1),
      cpr: z.string().min(1),
      drills: z.string().min(1),
      immunizations: z.string().min(1),
      healthPlans: z.string().min(1),
      emergencyBinder: z.string().min(1),
    }),
    forms: z.object({
      enrollment: z.string().min(1),
      medicalStatement: z.string().min(1),
      healthCarePlan: z.string().min(1),
      incident: z.string().min(1),
      emergencyCard: z.string().min(1),
    }),
    ratioBands: z.array(RatioBandSchema).min(1),
    defaultClassrooms: z.array(DefaultClassroomSchema).length(4),
    drills: z.object({
      fire: z.object({
        frequency: DrillFrequencySchema,
        label: z.string().min(1),
      }),
      tornado: DrillRuleSchema,
      lockdown: z.object({
        frequency: DrillFrequencySchema,
        label: z.string().min(1),
      }),
    }),
    childHealth: z.object({
      immunizationGraceDays: z.number().int().min(0),
      medicalRenewalMonths: z.number().int().min(1),
      medicalSchoolAgeExempt: z.boolean(),
    }),
    staff: z.object({
      cprWarningDays: z.number().int().min(1),
      registryLabel: z.string().min(1),
      registryFullName: z.string().min(1),
      backgroundCheckLabel: z.string().min(1),
    }),
    qualityProgram: z.object({
      enabled: z.boolean(),
      name: z.string(),
      shortName: z.string(),
      screeningLabel: z.string(),
    }),
    subsidy: z.object({
      programName: z.string().min(1),
      portalName: z.string().nullable(),
      portalUrl: z.string().nullable(),
      kinderConnectEnabled: z.boolean(),
    }),
    provenance: ComplianceProvenanceSchema,
  })
  .superRefine((pack, ctx) => {
    for (let i = 1; i < pack.ratioBands.length; i++) {
      if (pack.ratioBands[i].maxAgeMonths <= pack.ratioBands[i - 1].maxAgeMonths) {
        ctx.addIssue({
          code: 'custom',
          path: ['ratioBands', i, 'maxAgeMonths'],
          message: 'ratioBands must be ordered strictly ascending by maxAgeMonths',
        });
      }
    }
    const lastBand = pack.ratioBands[pack.ratioBands.length - 1];
    if (lastBand && lastBand.maxAgeMonths !== 999) {
      ctx.addIssue({
        code: 'custom',
        path: ['ratioBands', pack.ratioBands.length - 1, 'maxAgeMonths'],
        message: 'Last ratioBand must have maxAgeMonths === 999',
      });
    }
    const seenIds = new Set<string>();
    for (let i = 0; i < pack.defaultClassrooms.length; i++) {
      const id = pack.defaultClassrooms[i].id;
      if (seenIds.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['defaultClassrooms', i, 'id'],
          message: `Duplicate defaultClassroom id: ${id}`,
        });
      }
      seenIds.add(id);
    }
    if (pack.id !== 'generic_us' && pack.provenance.sourceUrls.length < 1) {
      ctx.addIssue({
        code: 'custom',
        path: ['provenance', 'sourceUrls'],
        message: 'Non-generic compliance packs must cite at least one https:// sourceUrl',
      });
    }
    if (pack.provenance.status !== 'experimental' && pack.provenance.lastReviewedAt === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['provenance', 'lastReviewedAt'],
        message: 'Reviewed or verified compliance packs must set lastReviewedAt',
      });
    }
  });

export type CompliancePack = z.infer<typeof CompliancePackSchema>;
