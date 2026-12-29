import { sqliteTable, text, integer, index } from 'drizzle-orm/sqlite-core';
import { user } from './schema';

export const PASSKEY_CHALLENGE_PURPOSES = ['register', 'login'] as const;
export type PasskeyChallengePurpose = (typeof PASSKEY_CHALLENGE_PURPOSES)[number];

export const passkeyCredentials = sqliteTable(
  'passkey_credentials',
  {
    id: text('id').primaryKey(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    credentialId: text('credential_id').notNull().unique(),
    publicKeySpkiB64: text('public_key_spki_b64').notNull(),
    algorithm: integer('algorithm').notNull(), // -7 (ES256), -257 (RS256)
    counter: integer('counter').notNull().default(0),
    transportsJson: text('transports_json'),
    deviceName: text('device_name').notNull().default('Passkey'),
    createdAt: text('created_at').notNull(),
    lastUsedAt: text('last_used_at'),
  },
  (t) => [index('idx_passkey_credentials_user').on(t.userId)]
);

export const passkeyChallenges = sqliteTable(
  'passkey_challenges',
  {
    id: text('id').primaryKey(),
    challenge: text('challenge').notNull().unique(),
    userId: text('user_id'),
    purpose: text('purpose').notNull(), // 'register' | 'login'
    expiresAt: text('expires_at').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    index('idx_passkey_challenges_expires').on(t.expiresAt),
    index('idx_passkey_challenges_purpose_user').on(t.purpose, t.userId),
  ]
);

export type PasskeyCredentialRow = typeof passkeyCredentials.$inferSelect;
export type NewPasskeyCredentialRow = typeof passkeyCredentials.$inferInsert;
export type PasskeyChallengeRow = typeof passkeyChallenges.$inferSelect;
export type NewPasskeyChallengeRow = typeof passkeyChallenges.$inferInsert;
