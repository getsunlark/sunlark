import type { CompliancePack } from '../schema';

export const TEXAS_HHSC_PACK: CompliancePack = {
  id: 'texas_hhsc',
  stateCode: 'TX',
  stateName: 'Texas',
  defaultTimezone: 'America/Chicago',
  agencyName: 'Texas Health and Human Services Commission (CCR)',
  agencyShortName: 'Texas HHSC CCR',
  statuteCode: '26 TAC Ch. 746',
  citations: {
    ratios: '26 TAC § 746.1601',
    cpr: '26 TAC § 746.1315',
    drills: '26 TAC § 746.5207',
    immunizations: '26 TAC § 746.613',
    healthPlans: '26 TAC § 746.3817',
    emergencyBinder: '26 TAC § 746.5202',
  },
  forms: {
    enrollment: 'Form 2935 Admission Info',
    medicalStatement: 'Form 3014 Health Statement',
    healthCarePlan: 'Allergy Emergency Plan',
    incident: 'Form 7239 Incident / Illness',
    emergencyCard: 'Form 2935 Emergency Card',
  },
  ratioBands: [
    { maxAgeMonths: 12, maxChildrenPerStaff: 4, maxGroupSize: 10, band: '0–11m (1:4)' },
    { maxAgeMonths: 18, maxChildrenPerStaff: 5, maxGroupSize: 13, band: '12–17m (1:5)' },
    { maxAgeMonths: 24, maxChildrenPerStaff: 9, maxGroupSize: 18, band: '18–23m (1:9)' },
    { maxAgeMonths: 36, maxChildrenPerStaff: 11, maxGroupSize: 22, band: '2y (1:11)' },
    { maxAgeMonths: 48, maxChildrenPerStaff: 15, maxGroupSize: 30, band: '3y (1:15)' },
    { maxAgeMonths: 60, maxChildrenPerStaff: 18, maxGroupSize: 35, band: '4y (1:18)' },
    { maxAgeMonths: 72, maxChildrenPerStaff: 22, maxGroupSize: 35, band: '5y (1:22)' },
    { maxAgeMonths: 999, maxChildrenPerStaff: 26, maxGroupSize: 35, band: 'School-Age 6y+ (1:26)' },
  ],
  defaultClassrooms: [
    { id: 'Infants', ageGroup: 'infant', ratio: 4, maxGroup: 10, label: 'Infants (0–11m)', tint: '#f3eaf9' },
    { id: 'Toddlers', ageGroup: 'toddler', ratio: 9, maxGroup: 18, label: 'Toddlers (12–35m)', tint: '#fff2cf' },
    { id: 'Preschool', ageGroup: 'preschool', ratio: 15, maxGroup: 30, label: 'Preschool / Pre-K (3–5y)', tint: '#e8f4e9' },
    { id: 'School-Age', ageGroup: 'school_age', ratio: 26, maxGroup: 35, label: 'School-Age (6–13y)', tint: '#e8f0fb' },
  ],
  drills: {
    fire: { frequency: 'monthly', label: 'Monthly Fire' },
    tornado: { frequency: 'quarterly', label: 'Quarterly Severe Weather' },
    lockdown: { frequency: 'quarterly', label: 'Quarterly Lockdown' },
  },
  childHealth: {
    immunizationGraceDays: 30,
    medicalRenewalMonths: 12,
    medicalSchoolAgeExempt: false,
  },
  staff: {
    cprWarningDays: 30,
    registryLabel: 'TECPDS ID',
    registryFullName: 'Texas Early Childhood Professional Development System (TECPDS)',
    backgroundCheckLabel: 'DFPS / DPS / FBI Background Check',
  },
  qualityProgram: {
    enabled: true,
    name: 'Texas Rising Star',
    shortName: 'TRS',
    screeningLabel: 'Texas Rising Star Developmental Screenings',
  },
  subsidy: {
    programName: 'CCS (Child Care Services)',
    portalName: 'TWC Child Care Attendance',
    portalUrl: null,
    kinderConnectEnabled: false,
  },
  provenance: {
    status: 'experimental',
    sourceUrls: [
      'https://www.hhs.texas.gov/providers/protective-services-providers/child-care-regulation/child-care-regulation-standards',
    ],
    lastReviewedAt: '2026-12-06',
    notes: 'Informational baseline — not legal advice; verify current Texas HHSC 26 TAC Ch. 746 rules.',
  },
};
