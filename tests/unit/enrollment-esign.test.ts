import { describe, expect, it } from 'bun:test';
import {
  ADMIN_ATTESTATION_TEXT,
  AdminSignatureInputSchema,
  buildEnrollmentSnapshot,
  canonicalizeJson,
  computeSignatureSeal,
  ESIGN_DISCLOSURE_VERSION,
  generateSigningToken,
  PARENT_ATTESTATION_TEXT,
  ParentSignatureInputSchema,
  renderSignatureSvgPaths,
  sha256Hex,
  verifyEnrollmentCertificate,
} from '@/lib/enrollment-esign';
import { DEFAULT_WEEKLY_SCHEDULE } from '@/lib/rules';

describe('Legally Compliant Enrollment E-Signatures (ESIGN / UETA / ORC 1306)', () => {
  it('produces deterministic canonical JSON and identical SHA-256 regardless of object key order', async () => {
    const a = { z: 1, a: { c: 'hello', b: [3, 2, 1] } };
    const b = { a: { b: [3, 2, 1], c: 'hello' }, z: 1 };
    expect(canonicalizeJson(a)).toBe(canonicalizeJson(b));
    expect(await sha256Hex(canonicalizeJson(a))).toBe(await sha256Hex(canonicalizeJson(b)));
  });

  it('verifies valid dual-signed enrollment certificates and detects any 1-character tampering', async () => {
    const snapshot = buildEnrollmentSnapshot({
      organization: {
        id: 'org-1',
        name: 'Kingdom Kids Academy',
        legalName: 'House of David Kingdom Kids Academy',
        licenseNumber: 'DCY #2260034015',
        stateCode: 'OH',
        address: '2617 E. 40th St, Cleveland, OH 44115',
        phone: '216-675-0040',
      },
      child: {
        id: 'child-1',
        fullLegalName: 'Leo Brooks',
        dob: '2025-03-14',
        ageGroup: 'toddler',
        classroom: 'Toddlers',
        startDate: '2027-01-05',
        allergies: 'None known',
        hasHealthPlan: false,
        immunizationStatus: 'pending_30d',
        emergencyTransportAuthorized: true,
        eveningCareNeeded: false,
      },
      family: {
        id: 'fam-1',
        primaryGuardianName: 'Maya Brooks',
        primaryRelationship: 'Mother',
        primaryPhone: '216-555-0148',
        paymentSource: 'private_pay',
        pfccWeeklyCopayCents: 0,
      },
      pickups: [
        {
          fullName: 'Carol Brooks',
          relationship: 'Grandmother',
          phone: '216-555-0311',
          isEmergencyContact: true,
        },
      ],
      schedule: DEFAULT_WEEKLY_SCHEDULE,
      effectiveDate: '2027-01-05',
      weeklyScheduledHours: 40,
    });

    const docHash = await sha256Hex(snapshot);
    const parentTime = '2026-12-18T12:00:00.000Z';
    const adminTime = '2026-12-18T12:05:00.000Z';

    const parentSeal = await computeSignatureSeal({
      envelopeId: 'env-1',
      signerRole: 'parent',
      signedName: 'Maya Brooks',
      signerRelationshipOrTitle: 'Mother',
      documentHashSha256: docHash,
      esignConsentVersion: ESIGN_DISCLOSURE_VERSION,
      esignConsentAcceptedAt: parentTime,
      signedAt: parentTime,
      ipAddress: '198.51.100.10',
    });

    const adminSeal = await computeSignatureSeal({
      envelopeId: 'env-1',
      signerRole: 'administrator',
      signedName: 'Hannah Reed',
      signerRelationshipOrTitle: 'Center Director',
      documentHashSha256: docHash,
      esignConsentVersion: ESIGN_DISCLOSURE_VERSION,
      esignConsentAcceptedAt: adminTime,
      signedAt: adminTime,
      ipAddress: '198.51.100.20',
    });

    const baseEnvelope = {
      id: 'env-1',
      status: 'completed' as const,
      documentSnapshotJson: snapshot,
      documentHashSha256: docHash,
    };

    const baseSigs = [
      {
        envelopeId: 'env-1',
        signerRole: 'parent' as const,
        signedName: 'Maya Brooks',
        signerRelationshipOrTitle: 'Mother',
        esignConsentAccepted: true,
        esignConsentVersion: ESIGN_DISCLOSURE_VERSION,
        esignConsentAcceptedAt: parentTime,
        documentHashSha256: docHash,
        signatureSealSha256: parentSeal,
        ipAddress: '198.51.100.10',
        signedAt: parentTime,
      },
      {
        envelopeId: 'env-1',
        signerRole: 'administrator' as const,
        signedName: 'Hannah Reed',
        signerRelationshipOrTitle: 'Center Director',
        esignConsentAccepted: true,
        esignConsentVersion: ESIGN_DISCLOSURE_VERSION,
        esignConsentAcceptedAt: adminTime,
        documentHashSha256: docHash,
        signatureSealSha256: adminSeal,
        ipAddress: '198.51.100.20',
        signedAt: adminTime,
      },
    ];

    const valid = await verifyEnrollmentCertificate({ envelope: baseEnvelope, signatures: baseSigs });
    expect(valid.isLegallyExecuted).toBe(true);
    expect(valid.issues).toEqual([]);

    // Tamper 1 character in document snapshot -> must fail verification!
    const tamperedDoc = await verifyEnrollmentCertificate({
      envelope: { ...baseEnvelope, documentSnapshotJson: snapshot.replace('Leo Brooks', 'Leo Brookz') },
      signatures: baseSigs,
    });
    expect(tamperedDoc.isDocumentHashValid).toBe(false);
    expect(tamperedDoc.isLegallyExecuted).toBe(false);

    // Tamper 1 character in signature seal -> must fail verification!
    const tamperedSig = await verifyEnrollmentCertificate({
      envelope: baseEnvelope,
      signatures: [
        baseSigs[0],
        { ...baseSigs[1], signatureSealSha256: `0${adminSeal.slice(1)}` },
      ],
    });
    expect(tamperedSig.allSignatureSealsValid).toBe(false);
    expect(tamperedSig.isLegallyExecuted).toBe(false);

    // Missing admin counter-signature -> not legally executed!
    const onlyParent = await verifyEnrollmentCertificate({
      envelope: { ...baseEnvelope, status: 'awaiting_admin' },
      signatures: [baseSigs[0]],
    });
    expect(onlyParent.hasParentSignature).toBe(true);
    expect(onlyParent.hasAdminSignature).toBe(false);
    expect(onlyParent.isLegallyExecuted).toBe(false);
  });

  it('enforces ESIGN consent, handbook/review acknowledgments, and valid drawn stroke bounds', () => {
    expect(PARENT_ATTESTATION_TEXT).toContain('Parent Handbook');
    expect(ADMIN_ATTESTATION_TEXT).toContain('accuracy and completeness');

    const missingConsent = ParentSignatureInputSchema.safeParse({
      signedName: 'Maya Brooks',
      signerRelationship: 'Mother',
      signatureMethod: 'typed',
      signatureData: { typedText: 'Maya Brooks', fontStyle: 'script' },
      esignConsentAccepted: false,
      handbookAcknowledged: true,
    });
    expect(missingConsent.success).toBe(false);

    const missingReview = AdminSignatureInputSchema.safeParse({
      signedName: 'Hannah Reed',
      signerTitle: 'Director',
      signatureMethod: 'typed',
      signatureData: { typedText: 'Hannah Reed', fontStyle: 'script' },
      esignConsentAccepted: true,
      reviewAcknowledged: false,
    });
    expect(missingReview.success).toBe(false);

    const emptyDrawn = ParentSignatureInputSchema.safeParse({
      signedName: 'Maya Brooks',
      signerRelationship: 'Mother',
      signatureMethod: 'drawn',
      signatureData: { width: 560, height: 160, strokes: [] },
      esignConsentAccepted: true,
      handbookAcknowledged: true,
    });
    expect(emptyDrawn.success).toBe(false);

    const outOfBoundsDrawn = ParentSignatureInputSchema.safeParse({
      signedName: 'Maya Brooks',
      signerRelationship: 'Mother',
      signatureMethod: 'drawn',
      signatureData: { width: 560, height: 160, strokes: [[[9999, 50], [10000, 60]]] },
      esignConsentAccepted: true,
      handbookAcknowledged: true,
    });
    expect(outOfBoundsDrawn.success).toBe(false);
  });

  it('safely renders validated drawn strokes into numeric SVG paths and generates distinct signing tokens', async () => {
    const svg = renderSignatureSvgPaths(
      JSON.stringify({
        width: 560,
        height: 160,
        strokes: [
          [
            [20, 80],
            [60, 75],
            [110, 90],
          ],
        ],
      })
    );
    expect(svg).toEqual({
      width: 560,
      height: 160,
      paths: ['M 20 80 L 60 75 L 110 90'],
    });

    expect(renderSignatureSvgPaths('{"invalid":true}')).toBeNull();

    const t1 = await generateSigningToken();
    const t2 = await generateSigningToken();
    expect(t1.token).not.toBe(t2.token);
    expect(t1.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });
});
