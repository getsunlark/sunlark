import { describe, expect, it } from 'bun:test';
import {
  parseAvailability,
  PublicApplicationSchema,
  serializeAvailability,
  serializeWorkExperience,
  type AvailabilityMap,
  type PublicApplicationInput,
} from '@/db/hiring-schema';

function makeValidApplication(overrides: Partial<PublicApplicationInput> = {}): PublicApplicationInput {
  return {
    orgSlug: 'sunlark-demo',
    fullLegalName: 'Jordan Michelle Carter',
    preferredName: 'Jordy',
    phone: '(216) 555-0192',
    email: 'jordan.carter@example.com',
    address: '1420 Maple Grove Ave Apt 3B, Columbus, OH 43215',
    positions: ['Lead Teacher', 'Evening / Extended Care Staff'],
    employmentType: 'full_time',
    earliestStartDate: '2026-12-01',
    preferredWeeklyHours: 40,
    availability: {
      mon: { available: true, earliest: '06:30', latest: '18:00' },
      tue: { available: true, earliest: '06:30', latest: '18:00' },
      wed: { available: true, earliest: '06:30', latest: '18:00' },
      thu: { available: true, earliest: '06:30', latest: '18:00' },
      fri: { available: true, earliest: '07:00', latest: '00:00' }, // Midnight end time
      sat: { available: false, earliest: '08:00', latest: '14:00' },
    },
    preferredShifts: ['opening', 'evening'],
    authorizedToWorkUs: true,
    highestEducation: 'Child Development Associate (CDA) Credential',
    schoolOrProgram: 'Cuyahoga Community College',
    credentials: ['cpr', 'first_aid', 'child_abuse', 'communicable_disease', 'cda'],
    hasOprProfile: true,
    cprExpiresAt: '2027-08-15',
    workExperience: [
      {
        employer: 'Bright Steps Early Learning',
        roleTitle: 'Lead Toddler Teacher',
        dates: 'Jan 2023 – Oct 2026',
        responsibilities: 'Led classroom of 12 toddlers, lesson plans, family communication.',
        reasonForLeaving: 'Seeking evening-hours center closer to home',
      },
      {
        employer: '',
        roleTitle: '',
        dates: '',
        responsibilities: '',
        reasonForLeaving: '',
      },
    ],
    skillsStrengths: 'Patient, structured classroom routines, infant/toddler sign language.',
    references: [
      {
        name: 'Denise Holloway',
        relationship: 'Former Center Director',
        phone: '216-555-0144',
        email: 'd.holloway@brightsteps.example.com',
      },
      {
        name: 'Marcus Grant',
        relationship: 'ECE Practicum Instructor',
        phone: '(440) 555-0188',
        email: '',
      },
    ],
    certifiedTruthful: true,
    certifiedSignature: 'Jordan Michelle Carter',
    ...overrides,
  };
}

describe('Public Employment Application Zod Schema & Availability Serialization', () => {
  it('accepts a complete, valid employment application (including 12:00 midnight closing)', () => {
    const result = PublicApplicationSchema.safeParse(makeValidApplication());
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.fullLegalName).toBe('Jordan Michelle Carter');
      expect(result.data.positions).toHaveLength(2);
      expect(result.data.availability.fri.latest).toBe('00:00');
      expect(result.data.references).toHaveLength(2);
    }
  });

  it('rejects missing required fields (name, positions, certification, references)', () => {
    const missingName = PublicApplicationSchema.safeParse(
      makeValidApplication({ fullLegalName: '' })
    );
    expect(missingName.success).toBe(false);

    const noPositions = PublicApplicationSchema.safeParse(
      makeValidApplication({ positions: [] })
    );
    expect(noPositions.success).toBe(false);

    const uncertified = PublicApplicationSchema.safeParse({
      ...makeValidApplication(),
      certifiedTruthful: false,
    });
    expect(uncertified.success).toBe(false);

    const missingSignature = PublicApplicationSchema.safeParse(
      makeValidApplication({ certifiedSignature: ' ' })
    );
    expect(missingSignature.success).toBe(false);

    const onlyOneRef = PublicApplicationSchema.safeParse(
      makeValidApplication({
        references: [
          {
            name: 'Denise Holloway',
            relationship: 'Director',
            phone: '216-555-0144',
            email: '',
          },
        ],
      })
    );
    expect(onlyOneRef.success).toBe(false);
  });

  it('rejects invalid phone numbers and invalid email addresses', () => {
    const badPhone = PublicApplicationSchema.safeParse(
      makeValidApplication({ phone: '123-45' })
    );
    expect(badPhone.success).toBe(false);

    const alphaPhone = PublicApplicationSchema.safeParse(
      makeValidApplication({ phone: 'not-a-phone' })
    );
    expect(alphaPhone.success).toBe(false);

    const badEmail = PublicApplicationSchema.safeParse(
      makeValidApplication({ email: 'jordan-at-example' })
    );
    expect(badEmail.success).toBe(false);

    const badRefPhone = PublicApplicationSchema.safeParse(
      makeValidApplication({
        references: [
          { name: 'Denise Holloway', relationship: 'Director', phone: '555', email: '' },
          { name: 'Marcus Grant', relationship: 'Instructor', phone: '440-555-0188', email: '' },
        ],
      })
    );
    expect(badRefPhone.success).toBe(false);

    const badRefEmail = PublicApplicationSchema.safeParse(
      makeValidApplication({
        references: [
          { name: 'Denise Holloway', relationship: 'Director', phone: '216-555-0144', email: 'bad-email' },
          { name: 'Marcus Grant', relationship: 'Instructor', phone: '440-555-0188', email: '' },
        ],
      })
    );
    expect(badRefEmail.success).toBe(false);
  });

  it('rejects invalid availability time ranges when a day is marked available', () => {
    const base = makeValidApplication();
    const reversedTimes = PublicApplicationSchema.safeParse(
      makeValidApplication({
        availability: {
          ...base.availability,
          mon: { available: true, earliest: '17:00', latest: '09:00' },
        },
      })
    );
    expect(reversedTimes.success).toBe(false);

    const missingTimes = PublicApplicationSchema.safeParse(
      makeValidApplication({
        availability: {
          ...base.availability,
          tue: { available: true, earliest: '', latest: '' },
        },
      })
    );
    expect(missingTimes.success).toBe(false);
  });

  it('serializes and parses Mon–Sat availability cleanly, clearing unavailable days', () => {
    const input: AvailabilityMap = {
      mon: { available: true, earliest: '06:00', latest: '14:00' },
      tue: { available: true, earliest: '09:00', latest: '17:00' },
      wed: { available: false, earliest: '08:00', latest: '16:00' },
      thu: { available: true, earliest: '12:00', latest: '00:00' },
      fri: { available: false, earliest: '', latest: '' },
      sat: { available: true, earliest: '07:00', latest: '15:00' },
    };

    const json = serializeAvailability(input);
    const parsed = parseAvailability(json);

    expect(parsed.mon).toEqual({ available: true, earliest: '06:00', latest: '14:00' });
    expect(parsed.wed).toEqual({ available: false, earliest: '', latest: '' });
    expect(parsed.thu).toEqual({ available: true, earliest: '12:00', latest: '00:00' });
    expect(parsed.sat).toEqual({ available: true, earliest: '07:00', latest: '15:00' });

    // Malformed JSON safely returns all-unavailable fallback
    const fallback = parseAvailability('not-json');
    expect(fallback.mon.available).toBe(false);
    expect(fallback.sat.available).toBe(false);
  });

  it('filters out blank employer entries when serializing work experience', () => {
    const valid = makeValidApplication();
    const serialized = serializeWorkExperience(valid.workExperience);
    const parsed = JSON.parse(serialized) as Array<{ employer: string }>;
    expect(parsed).toHaveLength(1);
    expect(parsed[0].employer).toBe('Bright Steps Early Learning');
  });
});
