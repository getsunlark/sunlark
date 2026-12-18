import { Database } from 'bun:sqlite';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'bun:test';

const MIGRATIONS_DIR = join(import.meta.dir, '../../migrations');

const EXPECTED_TABLES = [
  'organization',
  'user',
  'session',
  'member',
  'tenant_settings',
  'families',
  'children',
  'enrollment_applications',
  'enrollment_envelopes',
  'enrollment_signatures',
  'enrollment_signature_events',
  'attendance_logs',
  'employees',
  'employee_time_logs',
  'safety_drills',
  'daily_care_logs',
  'child_incident_logs',
  'family_messages',
  'care_log_reactions',
  'subscriptions',
  'stripe_events',
  'kiosk_devices',
  'journal_entries',
  'journal_lines',
];

describe('D1 SQLite Migration Chain', () => {
  it('applies every SQL migration sequentially from scratch on SQLite with zero errors', () => {
    const files = readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    expect(files.length).toBeGreaterThanOrEqual(11);
    expect(files[0]).toBe('0000_initial.sql');

    const db = new Database(':memory:');
    db.exec('PRAGMA foreign_keys = ON;');

    for (const file of files) {
      const rawSql = readFileSync(join(MIGRATIONS_DIR, file), 'utf8');
      const cleanedSql = rawSql.replaceAll('--> statement-breakpoint', '');
      expect(() => db.exec(cleanedSql)).not.toThrow();

      // Ordermatic additive DDL discipline for post-baseline hand-authored migrations (0003+)
      const prefix = Number(file.slice(0, 4));
      if (prefix >= 3) {
        const bareCreates = cleanedSql.match(/\bCREATE\s+(?:UNIQUE\s+)?(?:TABLE|INDEX)\s+(?!IF\s+NOT\s+EXISTS\b)/gi);
        expect(bareCreates).toBeNull();
      }
    }

    const tableRows = db
      .query("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    const tableNames = new Set(tableRows.map((r) => r.name));

    for (const expected of EXPECTED_TABLES) {
      expect(tableNames.has(expected)).toBe(true);
    }

    const childCols = db
      .query("PRAGMA table_info('children')")
      .all() as Array<{ name: string }>;
    expect(childCols.some((c) => c.name === 'billing_plan')).toBe(true);

    db.close();
  });
});
