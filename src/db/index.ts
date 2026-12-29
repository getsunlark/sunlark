import { drizzle } from 'drizzle-orm/d1';
import * as schema from './schema';
import * as pushSchema from './push-schema';
import * as passkeySchema from './passkey-schema';
import * as payLinksSchema from './pay-links-schema';

const mergedSchema = {
  ...schema,
  ...pushSchema,
  ...passkeySchema,
  ...payLinksSchema,
};

export function getDb(d1: D1Database) {
  return drizzle(d1, { schema: mergedSchema });
}

export type AppDb = ReturnType<typeof getDb>;
