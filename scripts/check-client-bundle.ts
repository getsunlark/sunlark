#!/usr/bin/env bun
/**
 * Build-time guardrail (inspired by Ordermatic's check-client-bundle):
 * Fails CI if server-only modules or secret env identifiers leak into built browser JS.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const CLIENT_DIR = join(import.meta.dir, '..', 'dist', 'client');

if (!existsSync(CLIENT_DIR)) {
  console.error('❌ dist/client directory does not exist. Run `bun run build` first.');
  process.exit(1);
}

function collectJsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      out.push(...collectJsFiles(full));
    } else if (entry.endsWith('.js') || entry.endsWith('.mjs')) {
      out.push(full);
    }
  }
  return out;
}

const FORBIDDEN_MARKERS = [
  'drizzle-orm',
  'better-auth/adapters',
  'cloudflare:workers',
  'BETTER_AUTH_SECRET',
  'DOCUMENT_ENCRYPTION_KEY',
  'STRIPE_SECRET_KEY',
  'STRIPE_WEBHOOK_SECRET',
  'TWILIO_AUTH_TOKEN',
  'RESEND_API_KEY',
];

const files = collectJsFiles(CLIENT_DIR);
const leaks: string[] = [];

for (const file of files) {
  const src = readFileSync(file, 'utf8');
  for (const marker of FORBIDDEN_MARKERS) {
    if (src.includes(marker)) {
      leaks.push(`${file}: contains "${marker}"`);
    }
  }
}

if (leaks.length > 0) {
  console.error('❌ Server-only marker or secret identifier leaked into client JS bundle:');
  for (const leak of leaks) console.error(`  - ${leak}`);
  process.exit(1);
}

console.log(`✓ Client bundle leak check passed (${files.length} client JS files scanned).`);
