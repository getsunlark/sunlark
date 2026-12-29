import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
import { children, families, organization } from './schema';

export const ENVELOPE_STATUSES = [
  'awaiting_parent',
  'awaiting_admin',
  'completed',
  'voided',
] as const;
export type EnvelopeStatus = (typeof ENVELOPE_STATUSES)[number];

export const SIGNER_ROLES = ['parent', 'administrator'] as const;
export type SignerRole = (typeof SIGNER_ROLES)[number];

export const SIGNATURE_METHODS = ['drawn', 'typed'] as const;
export type SignatureMethod = (typeof SIGNATURE_METHODS)[number];

export const ENROLLMENT_EVENT_TYPES = [
  'envelope_created',
  'document_extracted',
  'signing_link_issued',
  'signing_page_viewed',
  'esign_consent_accepted',
  'parent_signed',
  'admin_countersigned',
  'enrollment_activated',
  'certificate_viewed',
  'envelope_voided',
] as const;
export type EnrollmentEventType = (typeof ENROLLMENT_EVENT_TYPES)[number];

// ============================================================================
// ESIGN / UETA / OHIO ORC 1306 COMPLIANT ENROLLMENT E-SIGNATURE TABLES
// ============================================================================

export const enrollmentEnvelopes = sqliteTable(
  'enrollment_envelopes',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    childId: text('child_id')
      .notNull()
      .references(() => children.id, { onDelete: 'cascade' }),
    familyId: text('family_id')
      .notNull()
      .references(() => families.id, { onDelete: 'cascade' }),
    status: text('status', { enum: ENVELOPE_STATUSES }).notNull().default('awaiting_parent'),
    documentVersion: text('document_version').notNull(),
    disclosureVersion: text('disclosure_version').notNull(),
    documentSnapshotJson: text('document_snapshot_json').notNull(),
    documentHashSha256: text('document_hash_sha256').notNull(),
    parentSignTokenHash: text('parent_sign_token_hash'),
    parentSignTokenExpiresAt: text('parent_sign_token_expires_at'),
    kioskSignCodeHash: text('kiosk_sign_code_hash'),
    kioskSignCodeExpiresAt: text('kiosk_sign_code_expires_at'),
    sourceDocumentId: text('source_document_id'),
    extractionMethod: text('extraction_method'),
    fileChecklistJson: text('file_checklist_json'),
    parentSignedAt: text('parent_signed_at'),
    adminSignedAt: text('admin_signed_at'),
    completedAt: text('completed_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('idx_enroll_env_org_child').on(t.organizationId, t.childId),
    index('idx_enroll_env_org_status').on(t.organizationId, t.status),
    index('idx_enroll_env_token').on(t.parentSignTokenHash),
    index('idx_enroll_env_kiosk_code').on(t.organizationId, t.kioskSignCodeHash),
  ]
);

export const enrollmentSignatures = sqliteTable(
  'enrollment_signatures',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    envelopeId: text('envelope_id')
      .notNull()
      .references(() => enrollmentEnvelopes.id, { onDelete: 'cascade' }),
    childId: text('child_id')
      .notNull()
      .references(() => children.id, { onDelete: 'cascade' }),
    signerRole: text('signer_role', { enum: SIGNER_ROLES }).notNull(),
    signerUserId: text('signer_user_id'),
    signedName: text('signed_name').notNull(),
    signerRelationshipOrTitle: text('signer_relationship_or_title').notNull(),
    signerEmail: text('signer_email'),
    signerPhone: text('signer_phone'),
    signatureMethod: text('signature_method', { enum: SIGNATURE_METHODS }).notNull(),
    signatureData: text('signature_data').notNull(),
    esignConsentAccepted: integer('esign_consent_accepted', { mode: 'boolean' }).notNull().default(true),
    esignConsentVersion: text('esign_consent_version').notNull(),
    esignConsentAcceptedAt: text('esign_consent_accepted_at').notNull(),
    attestationText: text('attestation_text').notNull(),
    emergencyTransportChoice: text('emergency_transport_choice', { enum: ['authorized', 'declined'] }),
    documentHashSha256: text('document_hash_sha256').notNull(),
    signatureSealSha256: text('signature_seal_sha256').notNull(),
    ipAddress: text('ip_address').notNull(),
    userAgent: text('user_agent').notNull(),
    signedAt: text('signed_at').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    index('idx_enroll_sig_org_env').on(t.organizationId, t.envelopeId),
    index('idx_enroll_sig_org_child').on(t.organizationId, t.childId),
  ]
);

export const enrollmentSignatureEvents = sqliteTable(
  'enrollment_signature_events',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    envelopeId: text('envelope_id')
      .notNull()
      .references(() => enrollmentEnvelopes.id, { onDelete: 'cascade' }),
    childId: text('child_id')
      .notNull()
      .references(() => children.id, { onDelete: 'cascade' }),
    eventType: text('event_type', { enum: ENROLLMENT_EVENT_TYPES }).notNull(),
    actorRole: text('actor_role', { enum: ['parent', 'administrator', 'system'] }).notNull(),
    actorName: text('actor_name').notNull(),
    actorUserId: text('actor_user_id'),
    ipAddress: text('ip_address').notNull(),
    userAgent: text('user_agent').notNull(),
    documentHashSha256: text('document_hash_sha256').notNull(),
    metadataJson: text('metadata_json'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    index('idx_enroll_ev_org_env').on(t.organizationId, t.envelopeId, t.createdAt),
    index('idx_enroll_ev_org_child').on(t.organizationId, t.childId),
  ]
);

export type EnrollmentEnvelopeRow = typeof enrollmentEnvelopes.$inferSelect;
export type NewEnrollmentEnvelopeRow = typeof enrollmentEnvelopes.$inferInsert;
export type EnrollmentSignatureRow = typeof enrollmentSignatures.$inferSelect;
export type NewEnrollmentSignatureRow = typeof enrollmentSignatures.$inferInsert;
export type EnrollmentSignatureEventRow = typeof enrollmentSignatureEvents.$inferSelect;
export type NewEnrollmentSignatureEventRow = typeof enrollmentSignatureEvents.$inferInsert;
