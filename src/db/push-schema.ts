import { sqliteTable, text, integer, index, unique } from 'drizzle-orm/sqlite-core';
import { organization } from './schema';

export const PUSH_PLATFORMS = ['ios', 'android', 'desktop', 'unknown'] as const;
export type PushPlatform = (typeof PUSH_PLATFORMS)[number];

// ============================================================================
// W3C WEB PUSH + SAFARI 18.4+ DECLARATIVE WEB PUSH SUBSCRIPTIONS
// ============================================================================

export const pushSubscriptions = sqliteTable(
  'push_subscriptions',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id')
      .notNull()
      .references(() => organization.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    endpoint: text('endpoint').notNull(),
    p256dh: text('p256dh').notNull(),
    auth: text('auth').notNull(),
    userAgent: text('user_agent'),
    platform: text('platform', { enum: PUSH_PLATFORMS }).notNull().default('unknown'),
    declarativeSupported: integer('declarative_supported', { mode: 'boolean' })
      .notNull()
      .default(false),
    createdAt: text('created_at').notNull(),
    lastUsedAt: text('last_used_at'),
  },
  (t) => [
    unique('uq_push_subscriptions_user_endpoint').on(t.userId, t.endpoint),
    index('idx_push_subscriptions_org_user').on(t.organizationId, t.userId),
    index('idx_push_subscriptions_org').on(t.organizationId),
  ]
);

export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;
export type NewPushSubscriptionRow = typeof pushSubscriptions.$inferInsert;
