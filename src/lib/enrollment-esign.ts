import { z } from 'zod';
import type { EnrollmentEnvelopeRow, EnrollmentSignatureRow } from '@/db/enrollment-esign-schema';
import type { WeeklyScheduleMap } from './rules';

// ============================================================================
// LEGAL CONSTANTS & ESIGN / UETA / OHIO ORC CHAPTER 1306 DISCLOSURES
// ============================================================================

export const ESIGN_DISCLOSURE_VERSION = 'ESIGN-UETA-2026-v1';
export const ENROLLMENT_DOCUMENT_VERSION = 'DCY-01234-2025.12';

export const ESIGN_DISCLOSURE_SUMMARY =
  'Under the federal ESIGN Act (15 U.S.C. § 7001), UETA, and Ohio ORC Chapter 1306, your electronic signature has the same legal force and effect as a handwritten ink signature. You have the right to request a paper copy or withdraw electronic consent prospectively at any time.';

export const ESIGN_DISCLOSURE_FULL_TEXT = [
  'Electronic Record and Signature Disclosure (ESIGN Act, UETA & Ohio ORC Ch. 1306):',
  '1. Consent to Electronic Records & Signatures: By checking the Electronic Signature Consent box and signing below, you affirmatively consent to conduct this childcare enrollment, emergency transportation authorization, handbook acknowledgment, and attendance agreement electronically.',
  '2. Right to Paper Copies: You may request a free paper copy of this executed enrollment packet and audit certificate at any time by contacting the childcare center administrator or printing directly from your Family Portal.',
  '3. Right to Withdraw Consent: You may withdraw your consent to use electronic signatures prospectively by notifying the center administrator in writing. Withdrawal does not affect the legal validity or enforceability of enrollment records already signed electronically prior to withdrawal.',
  '4. Hardware & Software Requirements: Viewing, signing, and retaining these electronic records requires a modern web browser (Chrome, Safari, Firefox, or Edge) with JavaScript enabled and a PDF viewer or printer to save/print the executed certificate.',
  '5. Tamper-Evident Integrity: Upon signature, Sunlark locks a canonical SHA-256 cryptographic hash of the exact enrollment record, records your IP address, browser user-agent, and UTC timestamp, and preserves an append-only audit certificate.',
].join('\n');

export const PARENT_ATTESTATION_TEXT =
  'By signing, I confirm this enrollment information is accurate to the best of my knowledge, I have received and reviewed the center policies, Parent Handbook, and State Parent Information Notice, and I agree to notify the center promptly if contacts, custody orders, medical needs, service arrangements, or safety information change.';

export const ADMIN_ATTESTATION_TEXT =
  'By counter-signing, I confirm I reviewed this completed enrollment application for accuracy and completeness, verified the parent/guardian signature, and identified all required follow-up health, custody, and attendance records needed before care begins.';

// ============================================================================
// STRICT SIGNATURE & CHECKLIST SCHEMAS
// ============================================================================

export const DrawnSignatureDataSchema = z
  .object({
    width: z.number().min(100).max(1200),
    height: z.number().min(60).max(500),
    strokes: z
      .array(
        z.array(z.tuple([z.number().finite(), z.number().finite()])).min(1)
      )
      .min(1, 'Please draw your signature on the pad.')
      .max(80, 'Too many strokes in signature.'),
  })
  .superRefine((val, ctx) => {
    let totalPoints = 0;
    for (const stroke of val.strokes) {
      totalPoints += stroke.length;
      for (const [x, y] of stroke) {
        if (x < -10 || x > val.width + 10 || y < -10 || y > val.height + 10) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: 'Drawn signature coordinates are out of bounds.',
          });
          return;
        }
      }
    }
    if (totalPoints < 2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Drawn signature must contain at least 2 points.',
      });
    }
    if (totalPoints > 2000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Drawn signature exceeds maximum point complexity (2000 points).',
      });
    }
  });

export const TypedSignatureDataSchema = z.object({
  typedText: z.string().trim().min(2, 'Please type your full legal signature.').max(120),
  fontStyle: z.enum(['script', 'serif']).default('script'),
});

export type DrawnSignatureData = z.infer<typeof DrawnSignatureDataSchema>;
export type TypedSignatureData = z.infer<typeof TypedSignatureDataSchema>;

function validateSignatureDataForMethod(
  method: 'drawn' | 'typed',
  data: unknown,
  ctx: z.RefinementCtx
): void {
  if (method === 'drawn') {
    const res = DrawnSignatureDataSchema.safeParse(data);
    if (!res.success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['signatureData'],
        message: res.error.issues[0]?.message || 'Invalid drawn signature.',
      });
    }
  } else {
    const res = TypedSignatureDataSchema.safeParse(data);
    if (!res.success) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['signatureData'],
        message: res.error.issues[0]?.message || 'Invalid typed signature.',
      });
    }
  }
}

export const ParentSignatureInputSchema = z
  .object({
    signedName: z.string().trim().min(2, 'Parent/Guardian full legal name is required.').max(120),
    signerRelationship: z.string().trim().min(2, 'Relationship to child is required.').max(80),
    signatureMethod: z.enum(['drawn', 'typed']),
    signatureData: z.unknown(),
    esignConsentAccepted: z.literal(true, {
      errorMap: () => ({ message: 'Electronic Signature Consent (ESIGN / UETA) must be accepted.' }),
    }),
    handbookAcknowledged: z.literal(true, {
      errorMap: () => ({ message: 'Accuracy & Parent Handbook acknowledgment must be accepted.' }),
    }),
  })
  .superRefine((val, ctx) => {
    validateSignatureDataForMethod(val.signatureMethod, val.signatureData, ctx);
  });

export const AdminSignatureInputSchema = z
  .object({
    signedName: z.string().trim().min(2, 'Administrator full legal name is required.').max(120),
    signerTitle: z.string().trim().min(2).max(100).default('Center Director / Administrator'),
    signatureMethod: z.enum(['drawn', 'typed']),
    signatureData: z.unknown(),
    esignConsentAccepted: z.literal(true, {
      errorMap: () => ({ message: 'Administrator Electronic Signature Consent must be accepted.' }),
    }),
    reviewAcknowledged: z.literal(true, {
      errorMap: () => ({ message: 'Administrator completeness review acknowledgment must be accepted.' }),
    }),
  })
  .superRefine((val, ctx) => {
    validateSignatureDataForMethod(val.signatureMethod, val.signatureData, ctx);
  });

export const AdminFileChecklistSchema = z.object({
  attendanceAgreement: z.boolean().default(false),
  handbookNotice: z.boolean().default(false),
  healthPlanIfNeeded: z.boolean().default(false),
  approvedPickupsVerified: z.boolean().default(false),
  feeAgreement: z.boolean().default(false),
  otherNotes: z.string().max(300).optional(),
});

export type ParentSignatureInput = z.infer<typeof ParentSignatureInputSchema>;
export type AdminSignatureInput = z.infer<typeof AdminSignatureInputSchema>;
export type AdminFileChecklist = z.infer<typeof AdminFileChecklistSchema>;

// ============================================================================
// DETERMINISTIC CANONICAL JSON & WEB CRYPTO HASHING
// ============================================================================

function sortValueDeterministically(val: unknown): unknown {
  if (Array.isArray(val)) {
    return val.map(sortValueDeterministically);
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(val as Record<string, unknown>).sort()) {
      const v = (val as Record<string, unknown>)[key];
      if (v !== undefined) {
        out[key] = sortValueDeterministically(v);
      }
    }
    return out;
  }
  return val;
}

export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(sortValueDeterministically(value));
}

export async function sha256Hex(text: string): Promise<string> {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function generateSigningToken(): Promise<{ token: string; tokenHash: string }> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  const token = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const tokenHash = await sha256Hex(token);
  return { token, tokenHash };
}

// ============================================================================
// CANONICAL ENROLLMENT SNAPSHOT & SIGNATURE SEALS
// ============================================================================

export interface EnrollmentSnapshotInput {
  documentVersion?: string;
  disclosureVersion?: string;
  organization: {
    id: string;
    name: string;
    legalName?: string | null;
    licenseNumber?: string | null;
    stateCode?: string | null;
    address?: string | null;
    phone?: string | null;
  };
  child: {
    id: string;
    fullLegalName: string;
    preferredName?: string | null;
    dob: string;
    ageGroup: string;
    classroom: string;
    startDate: string;
    schoolName?: string | null;
    schoolGrade?: string | null;
    allergies?: string | null;
    chronicConditions?: string | null;
    hasHealthPlan: boolean;
    immunizationStatus: string;
    emergencyTransportAuthorized: boolean;
    emergencyTransportDeclinedAction?: string | null;
    eveningCareNeeded: boolean;
  };
  family: {
    id: string;
    primaryGuardianName: string;
    primaryRelationship: string;
    primaryPhone: string;
    cellPhone?: string | null;
    primaryEmail?: string | null;
    secondaryGuardianName?: string | null;
    secondaryPhone?: string | null;
    address?: string | null;
    paymentSource: string;
    pfccCaseNumber?: string | null;
    pfccWeeklyCopayCents: number;
  };
  pickups: Array<{
    fullName: string;
    relationship: string;
    phone: string;
    isEmergencyContact: boolean;
    isRestricted?: boolean;
  }>;
  schedule: WeeklyScheduleMap;
  effectiveDate: string;
  weeklyScheduledHours: number;
  extendedDetails?: Record<string, unknown> | null;
}

export function buildEnrollmentSnapshot(input: EnrollmentSnapshotInput): string {
  const payload = {
    documentVersion: input.documentVersion ?? ENROLLMENT_DOCUMENT_VERSION,
    disclosureVersion: input.disclosureVersion ?? ESIGN_DISCLOSURE_VERSION,
    center: {
      organizationId: input.organization.id,
      name: input.organization.legalName || input.organization.name,
      licenseNumber: input.organization.licenseNumber || '',
      stateCode: input.organization.stateCode || 'OH',
      address: input.organization.address || '',
      phone: input.organization.phone || '',
    },
    child: {
      childId: input.child.id,
      fullLegalName: input.child.fullLegalName,
      preferredName: input.child.preferredName || null,
      dob: input.child.dob,
      ageGroup: input.child.ageGroup,
      classroom: input.child.classroom,
      startDate: input.child.startDate,
      schoolName: input.child.schoolName || null,
      schoolGrade: input.child.schoolGrade || null,
      allergies: input.child.allergies || 'None known',
      chronicConditions: input.child.chronicConditions || null,
      hasHealthPlan: Boolean(input.child.hasHealthPlan),
      immunizationStatus: input.child.immunizationStatus,
      emergencyTransportAuthorized: Boolean(input.child.emergencyTransportAuthorized),
      emergencyTransportDeclinedAction: input.child.emergencyTransportDeclinedAction || null,
      eveningCareNeeded: Boolean(input.child.eveningCareNeeded),
    },
    family: {
      familyId: input.family.id,
      primaryGuardianName: input.family.primaryGuardianName,
      primaryRelationship: input.family.primaryRelationship,
      primaryPhone: input.family.primaryPhone,
      cellPhone: input.family.cellPhone || null,
      primaryEmail: input.family.primaryEmail || null,
      secondaryGuardianName: input.family.secondaryGuardianName || null,
      secondaryPhone: input.family.secondaryPhone || null,
      address: input.family.address || null,
      paymentSource: input.family.paymentSource,
      pfccCaseNumber: input.family.pfccCaseNumber || null,
      pfccWeeklyCopayCents: input.family.pfccWeeklyCopayCents,
    },
    authorizedPickupsAndEmergencyContacts: [...input.pickups]
      .map((p) => ({
        fullName: p.fullName,
        relationship: p.relationship,
        phone: p.phone,
        isEmergencyContact: Boolean(p.isEmergencyContact),
        isRestricted: Boolean(p.isRestricted),
      }))
      .sort((a, b) => a.fullName.localeCompare(b.fullName) || a.phone.localeCompare(b.phone)),
    attendanceAgreement: {
      effectiveDate: input.effectiveDate,
      weeklyScheduledHours: input.weeklyScheduledHours,
      schedule: input.schedule,
    },
    extendedDetails: input.extendedDetails ?? null,
    legalTerms: {
      parentAttestation: PARENT_ATTESTATION_TEXT,
      adminAttestation: ADMIN_ATTESTATION_TEXT,
    },
  };
  return canonicalizeJson(payload);
}

export async function computeSignatureSeal(params: {
  envelopeId: string;
  signerRole: 'parent' | 'administrator';
  signedName: string;
  signerRelationshipOrTitle: string;
  documentHashSha256: string;
  esignConsentVersion: string;
  esignConsentAcceptedAt: string;
  signedAt: string;
  ipAddress: string;
}): Promise<string> {
  const canonical = canonicalizeJson({
    envelopeId: params.envelopeId,
    signerRole: params.signerRole,
    signedName: params.signedName,
    signerRelationshipOrTitle: params.signerRelationshipOrTitle,
    documentHashSha256: params.documentHashSha256,
    esignConsentVersion: params.esignConsentVersion,
    esignConsentAcceptedAt: params.esignConsentAcceptedAt,
    signedAt: params.signedAt,
    ipAddress: params.ipAddress,
  });
  return sha256Hex(canonical);
}

export interface CertificateVerificationResult {
  isDocumentHashValid: boolean;
  hasParentSignature: boolean;
  hasAdminSignature: boolean;
  allSignatureHashesMatchDocument: boolean;
  allSignatureSealsValid: boolean;
  isLegallyExecuted: boolean;
  issues: string[];
}

export async function verifyEnrollmentCertificate(input: {
  envelope: Pick<
    EnrollmentEnvelopeRow,
    'id' | 'status' | 'documentSnapshotJson' | 'documentHashSha256'
  >;
  signatures: Array<
    Pick<
      EnrollmentSignatureRow,
      | 'envelopeId'
      | 'signerRole'
      | 'signedName'
      | 'signerRelationshipOrTitle'
      | 'esignConsentAccepted'
      | 'esignConsentVersion'
      | 'esignConsentAcceptedAt'
      | 'documentHashSha256'
      | 'signatureSealSha256'
      | 'ipAddress'
      | 'signedAt'
    >
  >;
}): Promise<CertificateVerificationResult> {
  const issues: string[] = [];
  const recomputedDocHash = await sha256Hex(input.envelope.documentSnapshotJson);
  const isDocumentHashValid = recomputedDocHash === input.envelope.documentHashSha256;
  if (!isDocumentHashValid) {
    issues.push('Document snapshot SHA-256 hash mismatch.');
  }

  let hasParentSignature = false;
  let hasAdminSignature = false;
  let allSignatureHashesMatchDocument = true;
  let allSignatureSealsValid = true;

  for (const sig of input.signatures) {
    if (sig.signerRole === 'parent' && sig.esignConsentAccepted) hasParentSignature = true;
    if (sig.signerRole === 'administrator' && sig.esignConsentAccepted) hasAdminSignature = true;

    if (sig.documentHashSha256 !== input.envelope.documentHashSha256) {
      allSignatureHashesMatchDocument = false;
      issues.push(`${sig.signerRole} signature hash does not match envelope document hash.`);
    }

    const expectedSeal = await computeSignatureSeal({
      envelopeId: sig.envelopeId,
      signerRole: sig.signerRole,
      signedName: sig.signedName,
      signerRelationshipOrTitle: sig.signerRelationshipOrTitle,
      documentHashSha256: sig.documentHashSha256,
      esignConsentVersion: sig.esignConsentVersion,
      esignConsentAcceptedAt: sig.esignConsentAcceptedAt,
      signedAt: sig.signedAt,
      ipAddress: sig.ipAddress,
    });
    if (expectedSeal !== sig.signatureSealSha256) {
      allSignatureSealsValid = false;
      issues.push(`${sig.signerRole} signature cryptographic seal mismatch.`);
    }
  }

  if (!hasParentSignature) issues.push('Missing Parent/Guardian e-signature.');
  if (!hasAdminSignature) issues.push('Missing Administrator counter-signature.');

  const isLegallyExecuted =
    input.envelope.status === 'completed' &&
    isDocumentHashValid &&
    hasParentSignature &&
    hasAdminSignature &&
    allSignatureHashesMatchDocument &&
    allSignatureSealsValid;

  return {
    isDocumentHashValid,
    hasParentSignature,
    hasAdminSignature,
    allSignatureHashesMatchDocument,
    allSignatureSealsValid,
    isLegallyExecuted,
    issues,
  };
}

// ============================================================================
// AUDIT CONTEXT, SAFE SVG SIGNATURE RENDERING & HTML ESCAPING
// ============================================================================

export function extractRequestAuditContext(request: Request): { ipAddress: string; userAgent: string } {
  const cfIp = request.headers.get('cf-connecting-ip')?.trim();
  const xff = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const ipAddress = (cfIp || xff || 'unknown').slice(0, 64);
  const rawUa = request.headers.get('user-agent') || 'unknown';
  const userAgent = rawUa.replace(/[\u0000-\u001f\u007f]/g, '').slice(0, 300) || 'unknown';
  return { ipAddress, userAgent };
}

export function renderSignatureSvgPaths(signatureDataJson: string): {
  width: number;
  height: number;
  paths: string[];
} | null {
  try {
    const parsed = JSON.parse(signatureDataJson);
    const checked = DrawnSignatureDataSchema.safeParse(parsed);
    if (!checked.success) return null;

    const paths: string[] = [];
    for (const stroke of checked.data.strokes) {
      if (stroke.length === 0) continue;
      const [firstX, firstY] = stroke[0];
      let d = `M ${Number(firstX.toFixed(1))} ${Number(firstY.toFixed(1))}`;
      if (stroke.length === 1) {
        d += ` L ${Number((firstX + 0.5).toFixed(1))} ${Number((firstY + 0.5).toFixed(1))}`;
      } else {
        for (let i = 1; i < stroke.length; i++) {
          const [x, y] = stroke[i];
          d += ` L ${Number(x.toFixed(1))} ${Number(y.toFixed(1))}`;
        }
      }
      paths.push(d);
    }

    return {
      width: checked.data.width,
      height: checked.data.height,
      paths,
    };
  } catch {
    return null;
  }
}

export function parseTypedSignatureText(signatureDataJson: string): string | null {
  try {
    const parsed = JSON.parse(signatureDataJson);
    const checked = TypedSignatureDataSchema.safeParse(parsed);
    return checked.success ? checked.data.typedText : null;
  } catch {
    return null;
  }
}

export function escapeHtml(str: string | null | undefined): string {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
