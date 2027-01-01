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
    const childColNames = new Set(childCols.map((c) => c.name));
    expect(childColNames.has('billing_plan')).toBe(true);
    expect(childColNames.has('custom_weekly_cents')).toBe(true);
    expect(childColNames.has('custom_hourly_cents')).toBe(true);
    expect(childColNames.has('weekly_included_hours')).toBe(true);

    const settingsCols = db
      .query("PRAGMA table_info('tenant_settings')")
      .all() as Array<{ name: string }>;
    const settingsColNames = new Set(settingsCols.map((c) => c.name));
    expect(settingsColNames.has('kiosk_require_signature')).toBe(true);
    expect(settingsColNames.has('weekly_included_hours')).toBe(true);

    const attCols = db
      .query("PRAGMA table_info('attendance_logs')")
      .all() as Array<{ name: string }>;
    const attColNames = new Set(attCols.map((c) => c.name));
    expect(attColNames.has('check_in_signature_json')).toBe(true);
    expect(attColNames.has('check_in_device_id')).toBe(true);
    expect(attColNames.has('check_out_signature_json')).toBe(true);
    expect(attColNames.has('check_out_device_id')).toBe(true);
    expect(attColNames.has('logged_by')).toBe(true);
    expect(attColNames.has('updated_by')).toBe(true);
    expect(attColNames.has('updated_at')).toBe(true);

    const envCols = db
      .query("PRAGMA table_info('enrollment_envelopes')")
      .all() as Array<{ name: string }>;
    const envColNames = new Set(envCols.map((c) => c.name));
    expect(envColNames.has('kiosk_sign_code_hash')).toBe(true);
    expect(envColNames.has('kiosk_sign_code_expires_at')).toBe(true);

    const timeLogCols = db
      .query("PRAGMA table_info('employee_time_logs')")
      .all() as Array<{ name: string }>;
    const timeLogColNames = new Set(timeLogCols.map((c) => c.name));
    expect(timeLogColNames.has('source')).toBe(true);
    expect(timeLogColNames.has('logged_by')).toBe(true);
    expect(timeLogColNames.has('updated_by')).toBe(true);
    expect(timeLogColNames.has('updated_at')).toBe(true);

    const integrationCols = db
      .query("PRAGMA table_info('tenant_integrations')")
      .all() as Array<{ name: string }>;
    const integrationColNames = new Set(integrationCols.map((c) => c.name));
    expect(integrationColNames.has('stripe_connect_account_id')).toBe(true);
    expect(integrationColNames.has('stripe_connect_charges_enabled')).toBe(true);
    expect(integrationColNames.has('stripe_connect_payouts_enabled')).toBe(true);
    expect(integrationColNames.has('stripe_connect_details_submitted')).toBe(true);
    expect(integrationColNames.has('stripe_connect_onboarded_at')).toBe(true);
    expect(integrationColNames.has('stripe_connect_fee_bps_override')).toBe(true);
    expect(integrationColNames.has('stripe_connect_fee_fixed_cents_override')).toBe(true);

    const familyCols = db
      .query("PRAGMA table_info('families')")
      .all() as Array<{ name: string }>;
    const familyColNames = new Set(familyCols.map((c) => c.name));
    expect(familyColNames.has('stripe_connect_customer_id')).toBe(true);

    const invoiceCols = db
      .query("PRAGMA table_info('invoices')")
      .all() as Array<{ name: string }>;
    const invoiceColNames = new Set(invoiceCols.map((c) => c.name));
    expect(invoiceColNames.has('stripe_invoice_id')).toBe(true);
    expect(invoiceColNames.has('stripe_invoice_number')).toBe(true);
    expect(invoiceColNames.has('stripe_invoice_status')).toBe(true);
    expect(invoiceColNames.has('stripe_hosted_invoice_url')).toBe(true);
    expect(invoiceColNames.has('stripe_invoice_pdf')).toBe(true);
    expect(invoiceColNames.has('stripe_sent_at')).toBe(true);
    expect(invoiceColNames.has('stripe_sync_error')).toBe(true);
    expect(invoiceColNames.has('delivery_channel')).toBe(true);
    expect(invoiceColNames.has('last_delivered_at')).toBe(true);
    expect(invoiceColNames.has('last_email_message_id')).toBe(true);

    db.close();
  });
});
