import type { CompliancePack } from '../schema';

export const PENNSYLVANIA_DHS_PACK: CompliancePack = {
  id: 'pennsylvania_dhs',
  stateCode: 'PA',
  stateName: 'Pennsylvania',
  defaultTimezone: 'America/New_York',
  agencyName: 'Pennsylvania Department of Human Services (OCDEL)',
  agencyShortName: 'PA DHS OCDEL',
  statuteCode: '55 Pa. Code Ch. 3270',
  citations: {
    ratios: '55 Pa. Code § 3270.51',
    cpr: '55 Pa. Code § 3270.31',
    drills: '55 Pa. Code § 3270.94',
    immunizations: '55 Pa. Code § 3270.131',
    healthPlans: '55 Pa. Code § 3270.133',
    emergencyBinder: '55 Pa. Code § 3270.95',
  },
  forms: {
    enrollment: 'CY 867 Enrollment & Contact',
    medicalStatement: 'CD 51 Child Health Report',
    healthCarePlan: 'Individual Care Plan',
    incident: 'OCDEL Incident Report',
    emergencyCard: 'CY 867 Emergency Contact',
  },
  ratioBands: [
    { maxAgeMonths: 12, maxChildrenPerStaff: 4, maxGroupSize: 8, band: 'Infant 0–12m (1:4)' },
    { maxAgeMonths: 24, maxChildrenPerStaff: 5, maxGroupSize: 10, band: 'Young Toddler 12–24m (1:5)' },
    { maxAgeMonths: 36, maxChildrenPerStaff: 6, maxGroupSize: 12, band: 'Older Toddler 24–36m (1:6)' },
    { maxAgeMonths: 60, maxChildrenPerStaff: 10, maxGroupSize: 20, band: 'Preschool 3–5y (1:10)' },
    { maxAgeMonths: 999, maxChildrenPerStaff: 12, maxGroupSize: 24, band: 'School-Age (1:12)' },
  ],
  defaultClassrooms: [
    { id: 'Infants', ageGroup: 'infant', ratio: 4, maxGroup: 8, label: 'Infants (0–12m)', tint: '#f3eaf9' },
    { id: 'Toddlers', ageGroup: 'toddler', ratio: 5, maxGroup: 10, label: 'Toddlers (12–36m)', tint: '#fff2cf' },
    { id: 'Preschool', ageGroup: 'preschool', ratio: 10, maxGroup: 20, label: 'Preschool / Pre-K (3–5y)', tint: '#e8f4e9' },
    { id: 'School-Age', ageGroup: 'school_age', ratio: 12, maxGroup: 24, label: 'School-Age (K–12y)', tint: '#e8f0fb' },
  ],
  drills: {
    fire: { frequency: 'monthly', label: 'Monthly Fire' },
    tornado: { frequency: 'annual', label: 'Annual Severe Weather / Tornado' },
    lockdown: { frequency: 'annual', label: 'Annual Lockdown' },
  },
  childHealth: {
    immunizationGraceDays: 30,
    medicalRenewalMonths: 12,
    medicalSchoolAgeExempt: false,
  },
  staff: {
    cprWarningDays: 30,
    registryLabel: 'PD Registry ID',
    registryFullName: 'PA PD Registry',
    backgroundCheckLabel: 'PA ChildLine / PSP / FBI Clearances',
  },
  qualityProgram: {
    enabled: true,
    name: 'Keystone STARS',
    shortName: 'Keystone STARS',
    screeningLabel: 'Keystone STARS Developmental Screenings',
  },
  subsidy: {
    programName: 'Child Care Works (ELRC)',
    portalName: 'PA Child Care Works (ELRC)',
    portalUrl: 'https://www.compass.state.pa.us',
    kinderConnectEnabled: false,
  },
  provenance: {
    status: 'experimental',
    sourceUrls: [
      'https://www.pacodeandbulletin.gov/Display/pacode?file=/secure/pacode/data/055/chapter3270/chap3270toc.html',
    ],
    lastReviewedAt: '2026-12-06',
    notes: 'Informational baseline — not legal advice; verify current PA DHS 55 Pa. Code Ch. 3270 rules.',
  },
};
