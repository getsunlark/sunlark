import type { CompliancePack } from '../schema';

export const OHIO_DCY_PACK: CompliancePack = {
  id: 'ohio_dcy',
  stateCode: 'OH',
  stateName: 'Ohio',
  defaultTimezone: 'America/New_York',
  agencyName: 'Ohio Department of Children and Youth',
  agencyShortName: 'Ohio DCY',
  statuteCode: 'OAC 5180:2-12',
  citations: {
    ratios: 'OAC 5180:2-12-18',
    cpr: 'OAC 5180:2-12-10',
    drills: 'OAC 5180:2-12-16',
    immunizations: 'OAC 5180:2-12-15',
    healthPlans: 'OAC 5180:2-12-25',
    emergencyBinder: 'OAC 5180:2-12-16',
  },
  forms: {
    enrollment: 'DCY 01234',
    medicalStatement: 'DCY 01305',
    healthCarePlan: 'DCY 01236',
    incident: 'DCY 01299',
    emergencyCard: 'DCY 01234',
  },
  ratioBands: [
    { maxAgeMonths: 12, maxChildrenPerStaff: 5, maxGroupSize: 12, band: 'Birth–12m (1:5)' },
    { maxAgeMonths: 18, maxChildrenPerStaff: 6, maxGroupSize: 12, band: '12–18m (1:6)' },
    { maxAgeMonths: 30, maxChildrenPerStaff: 7, maxGroupSize: 14, band: '18–30m (1:7)' },
    { maxAgeMonths: 36, maxChildrenPerStaff: 8, maxGroupSize: 16, band: '2.5–3y (1:8)' },
    { maxAgeMonths: 48, maxChildrenPerStaff: 12, maxGroupSize: 24, band: '3–4y (1:12)' },
    { maxAgeMonths: 60, maxChildrenPerStaff: 14, maxGroupSize: 28, band: '4y–K (1:14)' },
    { maxAgeMonths: 132, maxChildrenPerStaff: 18, maxGroupSize: 36, band: 'K–11y (1:18)' },
    { maxAgeMonths: 999, maxChildrenPerStaff: 20, maxGroupSize: 40, band: '11–12y (1:20)' },
  ],
  defaultClassrooms: [
    { id: 'Infants', ageGroup: 'infant', ratio: 5, maxGroup: 12, label: 'Infants (0–12m)', tint: '#f3eaf9' },
    { id: 'Toddlers', ageGroup: 'toddler', ratio: 7, maxGroup: 14, label: 'Toddlers (12–30m)', tint: '#fff2cf' },
    { id: 'Preschool', ageGroup: 'preschool', ratio: 12, maxGroup: 24, label: 'Preschool / Pre-K (3–5y)', tint: '#e8f4e9' },
    { id: 'School-Age', ageGroup: 'school_age', ratio: 18, maxGroup: 36, label: 'School-Age (K–12y)', tint: '#e8f0fb' },
  ],
  drills: {
    fire: { frequency: 'monthly', label: 'Monthly Fire' },
    tornado: { frequency: 'monthly', activeMonths: [3, 4, 5, 6, 7, 8, 9], label: 'Monthly Tornado (Mar–Sep)' },
    lockdown: { frequency: 'quarterly', label: 'Quarterly Lockdown' },
  },
  childHealth: {
    immunizationGraceDays: 30,
    medicalRenewalMonths: 13,
    medicalSchoolAgeExempt: true,
  },
  staff: {
    cprWarningDays: 30,
    registryLabel: 'OPR ID',
    registryFullName: 'Ohio Professional Registry (OPR)',
    backgroundCheckLabel: 'BCI / FBI Background Check',
  },
  qualityProgram: {
    enabled: true,
    name: 'Step Up To Quality',
    shortName: 'SUTQ',
    screeningLabel: 'SUTQ Developmental Screenings (60-Day / Annual)',
  },
  subsidy: {
    programName: 'Publicly Funded Child Care (PFCC)',
    portalName: 'Ohio KinderConnect (CCTAP)',
    portalUrl: 'https://ohiocctap.com',
    kinderConnectEnabled: true,
  },
  provenance: {
    status: 'maintainer_verified',
    sourceUrls: [
      'https://codes.ohio.gov/ohio-administrative-code/chapter-5180:2-12',
      'https://childrenandyouth.ohio.gov',
    ],
    lastReviewedAt: '2026-12-06',
    notes: 'Informational baseline — not legal advice; verify current Ohio DCY OAC 5180:2-12 rules.',
  },
};
