import { describe, expect, it } from 'bun:test';
import {
  computeWeeklyScheduledHours,
  PublicEnrollmentApplicationSchema,
} from '@/db/enrollment-application-schema';
import {
  EnrollmentPatchSchema,
  formatAgeFromMonths,
  hasReportedAllergies,
  parseScheduleJson,
  summarizeSchedule,
} from '@/lib/enrollment-review';
import { DEFAULT_WEEKLY_SCHEDULE, type WeeklyScheduleMap } from '@/lib/rules';

describe('Enrollment Application Review Helpers & Patch Schema', () => {
  it('formats child ages in months and years cleanly', () => {
    expect(formatAgeFromMonths(0)).toBe('0 mos');
    expect(formatAgeFromMonths(1)).toBe('1 mo');
    expect(formatAgeFromMonths(8)).toBe('8 mos');
    expect(formatAgeFromMonths(12)).toBe('1 yr');
    expect(formatAgeFromMonths(14)).toBe('1 yr, 2 mos');
    expect(formatAgeFromMonths(24)).toBe('2 yrs');
    expect(formatAgeFromMonths(38)).toBe('3 yrs, 2 mos');
  });

  it('parses schedule JSON safely and falls back to null on invalid values', () => {
    const valid = parseScheduleJson(JSON.stringify(DEFAULT_WEEKLY_SCHEDULE));
    expect(valid?.mon.attending).toBe(true);
    expect(valid?.sat.attending).toBe(false);

    expect(parseScheduleJson(null)).toBeNull();
    expect(parseScheduleJson('')).toBeNull();
    expect(parseScheduleJson('{bad json')).toBeNull();
    expect(parseScheduleJson('[]')).toBeNull();
  });

  it('summarizes uniform, Saturday, custom, and empty schedules', () => {
    expect(summarizeSchedule(null)).toBe('Schedule not specified');

    expect(summarizeSchedule(DEFAULT_WEEKLY_SCHEDULE)).toBe('Mon–Fri 7:30 a.m.–5:30 p.m.');

    const withSaturday: WeeklyScheduleMap = {
      ...structuredClone(DEFAULT_WEEKLY_SCHEDULE),
      sat: { attending: true, earliest: '08:00', latest: '14:00' },
    };
    expect(summarizeSchedule(withSaturday)).toBe('Mon–Fri 7:30 a.m.–5:30 p.m. · Sat 8:00 a.m.–2:00 p.m.');

    const customDays: WeeklyScheduleMap = {
      mon: { attending: true, earliest: '07:30', latest: '17:30' },
      tue: { attending: false, earliest: '', latest: '' },
      wed: { attending: true, earliest: '08:00', latest: '16:00' },
      thu: { attending: false, earliest: '', latest: '' },
      fri: { attending: true, earliest: '07:30', latest: '15:00' },
      sat: { attending: false, earliest: '', latest: '' },
    };
    expect(summarizeSchedule(customDays)).toBe(
      'Mon 7:30 a.m.–5:30 p.m., Wed 8:00 a.m.–4:00 p.m., Fri 7:30 a.m.–3:00 p.m.'
    );

    const allOff: WeeklyScheduleMap = {
      mon: { attending: false, earliest: '', latest: '' },
      tue: { attending: false, earliest: '', latest: '' },
      wed: { attending: false, earliest: '', latest: '' },
      thu: { attending: false, earliest: '', latest: '' },
      fri: { attending: false, earliest: '', latest: '' },
      sat: { attending: false, earliest: '', latest: '' },
    };
    expect(summarizeSchedule(allOff)).toBe('Schedule not specified');
  });

  it('distinguishes real allergy entries from placeholder strings', () => {
    expect(hasReportedAllergies('Peanuts')).toBe(true);
    expect(hasReportedAllergies('Dairy, eggs')).toBe(true);
    expect(hasReportedAllergies('')).toBe(false);
    expect(hasReportedAllergies(null)).toBe(false);
    expect(hasReportedAllergies('None known')).toBe(false);
    expect(hasReportedAllergies('none')).toBe(false);
    expect(hasReportedAllergies('N/A')).toBe(false);
    expect(hasReportedAllergies('No known allergies')).toBe(false);
  });

  it('validates minimal and extended approve_enrollment payloads plus lifecycle actions', () => {
    const minimalApprove = EnrollmentPatchSchema.safeParse({
      action: 'approve_enrollment',
      childId: 'child-1',
      kioskPin: '2468',
    });
    expect(minimalApprove.success).toBe(true);

    const fullApprove = EnrollmentPatchSchema.safeParse({
      action: 'approve_enrollment',
      childId: 'child-1',
      kioskPin: '4321',
      classroom: 'Toddlers',
      ageGroup: 'toddler',
      startDate: '2026-12-01',
      allergies: 'Tree nuts',
      immunizationStatus: 'complete',
      paymentSource: 'pfcc',
      pfccCaseNumber: 'OH-PFCC-100',
      pfccWeeklyCopayDollars: 25,
      kinderConnectId: 'KC-55',
    });
    expect(fullApprove.success).toBe(true);

    const badPin = EnrollmentPatchSchema.safeParse({
      action: 'approve_enrollment',
      childId: 'child-1',
      kioskPin: '12',
    });
    expect(badPin.success).toBe(false);

    expect(EnrollmentPatchSchema.safeParse({ action: 'waitlist_enrollment', childId: 'child-1' }).success).toBe(true);
    expect(EnrollmentPatchSchema.safeParse({ action: 'decline_enrollment', childId: 'child-1' }).success).toBe(true);
    expect(EnrollmentPatchSchema.safeParse({ action: 'reopen_enrollment', childId: 'child-1' }).success).toBe(true);
    expect(
      EnrollmentPatchSchema.safeParse({
        action: 'update_immunization',
        childId: 'child-1',
        immunizationStatus: 'exempt',
      }).success
    ).toBe(true);
    expect(
      EnrollmentPatchSchema.safeParse({
        action: 'replace_agreement',
        childId: 'child-1',
        effectiveDate: '2026-12-01',
        earliestDropOff: '07:30',
        latestPickUp: '17:30',
        saturdayCare: false,
        parentSignedName: 'Maya Brooks',
      }).success
    ).toBe(true);
    expect(
      EnrollmentPatchSchema.safeParse({
        action: 'add_pickup',
        childId: 'child-1',
        fullName: 'Carol Brooks',
        relationship: 'Grandmother',
        phone: '614-555-0311',
      }).success
    ).toBe(true);
    expect(
      EnrollmentPatchSchema.safeParse({
        action: 'save_application_review',
        childId: 'child-1',
        fileCheck: {
          attendanceAgreement: true,
          handbookNotice: true,
          healthPlan: false,
          approvedPickups: true,
          feeAgreement: true,
          other: false,
          otherText: '',
        },
        adminReviewerName: 'Hannah Reed',
        adminReviewedAt: '2026-12-17',
      }).success
    ).toBe(true);
    expect(
      EnrollmentPatchSchema.safeParse({
        action: 'add_annual_review',
        childId: 'child-1',
        entry: {
          parentInitials: 'MB',
          parentDate: '2026-12-17',
          adminInitials: 'HR',
          adminDate: '2026-12-17',
        },
      }).success
    ).toBe(true);
  });

  it('validates full 11-section DCY 01234 public enrollment payloads and legacy payloads', () => {
    const legacyPayload = {
      orgSlug: 'kingdom-kids',
      primaryGuardianName: 'Maya Brooks',
      primaryPhone: '614-555-0199',
      primaryEmail: 'maya@example.com',
      address: '510 Oak St, Columbus, OH 43215',
      paymentSource: 'private_pay',
      fullLegalName: 'Leo Brooks',
      dob: '2026-03-14',
      ageGroup: 'infant',
      classroom: 'Infants',
      startDate: '2026-11-16',
      allergies: 'None known',
      emergencyContactName: 'Carol Brooks',
      emergencyContactRel: 'Grandmother',
      emergencyContactPhone: '614-555-0311',
      earliestDropOff: '07:30',
      latestPickUp: '17:30',
    };
    expect(PublicEnrollmentApplicationSchema.safeParse(legacyPayload).success).toBe(true);

    const fullPayload = {
      ...legacyPayload,
      preferredName: 'Leo B.',
      childStreetAddress: '2617 E. 40th St.',
      childCityStateZip: 'Cleveland, OH 44115',
      ageGroup: 'school_age',
      classroom: 'School-Age',
      schoolName: 'George Washington Carver Elementary',
      schoolGrade: '1st Grade',
      primaryRelationship: 'Mother',
      primaryCellPhone: '216-555-0101',
      primaryAddressSameAsChild: false,
      primaryStreetAddress: '900 Euclid Ave',
      primaryCityStateZip: 'Cleveland, OH 44115',
      primaryWorkSchoolName: 'MetroHealth',
      primaryWorkSchoolPhone: '216-555-0188',
      secondaryNotApplicable: false,
      secondaryGuardianName: 'Marcus Brooks',
      secondaryRelationship: 'Father',
      secondaryPhone: '216-555-0102',
      secondaryEmail: 'marcus@example.com',
      secondaryAddressSameAsChild: true,
      emergencyContactAltContact: 'carol@example.com',
      emergencyContactCanRelease: true,
      secondEmergencyNotApplicable: false,
      secondEmergencyName: 'Denise Holloway',
      secondEmergencyRel: 'Aunt',
      secondEmergencyPhone: '216-555-0177',
      secondEmergencyCanRelease: false,
      additionalPickups: [{ fullName: 'Uncle Ray', relationship: 'Uncle', phone: '216-555-0145' }],
      custodyCourtOrdersStatus: 'copies_attached',
      hasChronicCondition: true,
      allergies: 'Peanuts; EpiPen in office',
      medicationExpected: 'yes',
      childRoutinesAndComfort: 'Likes quiet reading corner before nap',
      accommodationsNeeded: 'Peanut-free table',
      receivesIndividualizedServices: true,
      individualizedServicesDetails: 'Speech therapy · County ESC · Thursdays 10am',
      weeklySchedule: {
        mon: { attending: true, earliest: '07:00', latest: '18:00' },
        tue: { attending: true, earliest: '07:00', latest: '18:00' },
        wed: { attending: true, earliest: '07:00', latest: '18:00' },
        thu: { attending: true, earliest: '07:00', latest: '18:00' },
        fri: { attending: true, earliest: '07:00', latest: '00:00' },
        sat: { attending: false, earliest: '', latest: '' },
      },
      paymentSource: 'undecided',
      eveningCareNeeded: true,
      emergencyTransportAuthorized: true,
      parentAcknowledged: true,
      parentSignedName: 'Maya Brooks',
      parentSignedDate: '2026-12-17',
    };
    expect(PublicEnrollmentApplicationSchema.safeParse(fullPayload).success).toBe(true);

    const deniedTransportNoAlt = PublicEnrollmentApplicationSchema.safeParse({
      ...legacyPayload,
      emergencyTransportAuthorized: false,
      emergencyTransportAltAction: '',
    });
    expect(deniedTransportNoAlt.success).toBe(false);

    const deniedTransportWithAlt = PublicEnrollmentApplicationSchema.safeParse({
      ...legacyPayload,
      emergencyTransportAuthorized: false,
      emergencyTransportAltAction: 'Call Mother immediately and await arrival before transport.',
    });
    expect(deniedTransportWithAlt.success).toBe(true);
  });

  it('computes weekly scheduled hours including midnight evening closing', () => {
    expect(computeWeeklyScheduledHours(DEFAULT_WEEKLY_SCHEDULE)).toBe(50);

    const eveningSchedule: WeeklyScheduleMap = {
      mon: { attending: true, earliest: '14:00', latest: '00:00' },
      tue: { attending: true, earliest: '14:00', latest: '00:00' },
      wed: { attending: false, earliest: '', latest: '' },
      thu: { attending: false, earliest: '', latest: '' },
      fri: { attending: false, earliest: '', latest: '' },
      sat: { attending: true, earliest: '08:00', latest: '14:00' },
    };
    expect(computeWeeklyScheduledHours(eveningSchedule)).toBe(26);
  });

  it('preserves null/empty/0/numeric values in update_billing_config and rejects booleans', () => {
    const reset = EnrollmentPatchSchema.parse({
      action: 'update_billing_config',
      childId: 'child-1',
      billingPlan: 'weekly',
      weeklyIncludedHours: null,
      customWeeklyDollars: null,
      customHourlyDollars: null,
    });
    expect(reset).toEqual({
      action: 'update_billing_config',
      childId: 'child-1',
      billingPlan: 'weekly',
      weeklyIncludedHours: null,
      customWeeklyDollars: null,
      customHourlyDollars: null,
    });

    const blanks = EnrollmentPatchSchema.parse({
      action: 'update_billing_config',
      childId: 'child-1',
      billingPlan: 'weekly',
      weeklyIncludedHours: '',
      customWeeklyDollars: '  ',
      customHourlyDollars: '',
    });
    expect(blanks).toEqual({
      action: 'update_billing_config',
      childId: 'child-1',
      billingPlan: 'weekly',
      weeklyIncludedHours: null,
      customWeeklyDollars: null,
      customHourlyDollars: null,
    });

    const zeroAndDecimal = EnrollmentPatchSchema.parse({
      action: 'update_billing_config',
      childId: 'child-1',
      billingPlan: 'hourly',
      weeklyIncludedHours: '42',
      customWeeklyDollars: 0,
      customHourlyDollars: '12.25',
    });
    expect(zeroAndDecimal).toEqual({
      action: 'update_billing_config',
      childId: 'child-1',
      billingPlan: 'hourly',
      weeklyIncludedHours: 42,
      customWeeklyDollars: 0,
      customHourlyDollars: 12.25,
    });

    const omitted = EnrollmentPatchSchema.parse({
      action: 'update_billing_config',
      childId: 'child-1',
      billingPlan: 'weekly',
    });
    expect(omitted.weeklyIncludedHours).toBeUndefined();
    expect(omitted.customWeeklyDollars).toBeUndefined();
    expect(omitted.customHourlyDollars).toBeUndefined();

    expect(
      EnrollmentPatchSchema.safeParse({
        action: 'update_billing_config',
        childId: 'child-1',
        billingPlan: 'weekly',
        customWeeklyDollars: false,
      }).success
    ).toBe(false);

    expect(
      EnrollmentPatchSchema.safeParse({
        action: 'update_billing_config',
        childId: 'child-1',
        billingPlan: 'weekly',
        weeklyIncludedHours: true,
      }).success
    ).toBe(false);
  });
});
