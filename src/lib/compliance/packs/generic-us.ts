import type { CompliancePack } from '../schema';

export const GENERIC_US_PACK: CompliancePack = {
  id: 'generic_us',
  stateCode: 'US',
  stateName: 'United States (Generic)',
  defaultTimezone: 'America/New_York',
  agencyName: 'State Childcare Licensing Agency',
  agencyShortName: 'State Licensing',
  statuteCode: 'State Licensing Rules',
  citations: {
    ratios: 'State Staff-to-Child Ratio Rules',
    cpr: 'Pediatric CPR & First Aid Standard',
    drills: 'Emergency Preparedness & Drills',
    immunizations: 'State Immunization Requirements',
    healthPlans: 'Allergy & Chronic Health Care Plans',
    emergencyBinder: 'Emergency Evacuation & Binder Rules',
  },
  forms: {
    enrollment: 'Child Enrollment Packet',
    medicalStatement: 'Physician Medical Statement',
    healthCarePlan: 'Individual Health Care Plan',
    incident: 'Incident & Injury Report',
    emergencyCard: 'Emergency Contact Card',
  },
  ratioBands: [
    { maxAgeMonths: 12, maxChildrenPerStaff: 4, maxGroupSize: 8, band: 'Infants 0–12m (1:4)' },
    { maxAgeMonths: 36, maxChildrenPerStaff: 6, maxGroupSize: 12, band: 'Toddlers 1–3y (1:6)' },
    { maxAgeMonths: 60, maxChildrenPerStaff: 10, maxGroupSize: 20, band: 'Preschool 3–5y (1:10)' },
    { maxAgeMonths: 999, maxChildrenPerStaff: 15, maxGroupSize: 30, band: 'School-Age 5y+ (1:15)' },
  ],
  defaultClassrooms: [
    { id: 'Infants', ageGroup: 'infant', ratio: 4, maxGroup: 8, label: 'Infants (0–12m)', tint: '#f3eaf9' },
    { id: 'Toddlers', ageGroup: 'toddler', ratio: 6, maxGroup: 12, label: 'Toddlers (12–36m)', tint: '#fff2cf' },
    { id: 'Preschool', ageGroup: 'preschool', ratio: 10, maxGroup: 20, label: 'Preschool / Pre-K (3–5y)', tint: '#e8f4e9' },
    { id: 'School-Age', ageGroup: 'school_age', ratio: 15, maxGroup: 30, label: 'School-Age (5–12y)', tint: '#e8f0fb' },
  ],
  drills: {
    fire: { frequency: 'monthly', label: 'Monthly Fire' },
    tornado: { frequency: 'quarterly', label: 'Quarterly Weather' },
    lockdown: { frequency: 'quarterly', label: 'Quarterly Lockdown' },
  },
  childHealth: {
    immunizationGraceDays: 30,
    medicalRenewalMonths: 12,
    medicalSchoolAgeExempt: false,
  },
  staff: {
    cprWarningDays: 30,
    registryLabel: 'Staff Registry ID',
    registryFullName: 'State Workforce Registry',
    backgroundCheckLabel: 'State / FBI Background Check',
  },
  qualityProgram: {
    enabled: false,
    name: '',
    shortName: '',
    screeningLabel: '',
  },
  subsidy: {
    programName: 'State Subsidy',
    portalName: null,
    portalUrl: null,
    kinderConnectEnabled: false,
  },
  provenance: {
    status: 'experimental',
    sourceUrls: [
      'https://childcare.gov/consumer-education/state-child-care-licensing',
    ],
    lastReviewedAt: '2026-12-06',
    notes: 'Informational baseline — not legal advice; verify your state childcare licensing agency rules.',
  },
};
