import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
import { organization } from './schema';

export const DOCUMENT_ENTITY_TYPES = ['child', 'employee', 'family'] as const;
export type DocumentEntityType = (typeof DOCUMENT_ENTITY_TYPES)[number];

export const DOCUMENT_CATEGORIES = [
  'enrollment_application',
  'shot_record',
  'health_plan_01236',
  'custody_order',
  'attendance_agreement',
  'cpr_card',
  'bci_fbi',
  'tb_immunization',
  'other',
] as const;
export type DocumentCategory = (typeof DOCUMENT_CATEGORIES)[number];

export const DOCUMENT_AUDIT_ACTIONS = ['upload', 'view', 'download', 'delete'] as const;
export type DocumentAuditAction = (typeof DOCUMENT_AUDIT_ACTIONS)[number];

// ============================================================================
// PRIVATE DOCUMENT VAULT (R2-BACKED, MULTI-TENANT, OPTIONAL AES-256-GCM)
// ============================================================================

export const documents = sqliteTable(
  'documents',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    entityType: text('entity_type', { enum: DOCUMENT_ENTITY_TYPES }).notNull(),
    entityId: text('entity_id').notNull(),
    category: text('category', { enum: DOCUMENT_CATEGORIES }).notNull(),
    fileName: text('file_name').notNull(),
    mimeType: text('mime_type').notNull(),
    sizeBytes: integer('size_bytes').notNull(),
    r2Key: text('r2_key').notNull(),
    isEncrypted: integer('is_encrypted', { mode: 'boolean' }).notNull().default(false),
    uploadedByUserId: text('uploaded_by_user_id').notNull(),
    uploadedByName: text('uploaded_by_name').notNull(),
    notes: text('notes'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    index('idx_documents_org_entity').on(t.organizationId, t.entityType, t.entityId),
    index('idx_documents_org_cat').on(t.organizationId, t.category),
  ]
);

export const documentAuditLogs = sqliteTable(
  'document_audit_logs',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    // Intentionally no cascade delete so delete-action audit trails are preserved.
    documentId: text('document_id').notNull(),
    action: text('action', { enum: DOCUMENT_AUDIT_ACTIONS }).notNull(),
    actorUserId: text('actor_user_id').notNull(),
    actorName: text('actor_name').notNull(),
    actorRole: text('actor_role').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    index('idx_doc_audit_org_doc').on(t.organizationId, t.documentId),
    index('idx_doc_audit_org_created').on(t.organizationId, t.createdAt),
  ]
);

export type DocumentRow = typeof documents.$inferSelect;
export type NewDocumentRow = typeof documents.$inferInsert;
export type DocumentAuditLogRow = typeof documentAuditLogs.$inferSelect;
export type NewDocumentAuditLogRow = typeof documentAuditLogs.$inferInsert;
