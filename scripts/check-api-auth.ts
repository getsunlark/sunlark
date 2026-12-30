#!/usr/bin/env bun
/**
 * Build-time guardrail (inspired by Ordermatic's check-api-auth):
 * Verify every API endpoint under src/pages/api/ enforces authentication
 * or is explicitly registered in the reviewed public allowlist.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const API_DIR = join(import.meta.dir, '..', 'src', 'pages', 'api');

const AUTH_PATTERNS = [
  'locals.user',
  'locals.organization',
  'createScopedDb',
  'verifyKioskRequest',
  'requireDirector',
  'requireSession',
];

const PUBLIC_API_ALLOWLIST: Record<string, string> = {
  'auth/[...all].ts': 'Better Auth mount endpoint',
  'auth/magic-link.ts': 'Unauthenticated login magic-link request endpoint',
  'auth/parent-otp.ts': 'Unauthenticated parent phone OTP login endpoint',
  'auth/passkey/login-options.ts': 'Unauthenticated WebAuthn passkey login challenge endpoint',
  'auth/passkey/login-verify.ts': 'Unauthenticated WebAuthn passkey assertion verification endpoint',
  'health.ts': 'Public health check endpoint (returns db ready/not_ready status only)',
  'kiosk/pair.ts': '8-character one-time kiosk tablet pairing endpoint',
  'pay/[token]/checkout.ts': 'Public tuition checkout endpoint (validated via opaque pay link token)',
  'public/apply.ts': 'Public job application submission endpoint',
  'public/enroll.ts': 'Public child enrollment submission endpoint',
  'public/extract-enrollment.ts': 'Public enrollment document extraction endpoint (validated against orgSlug)',
  'public/join-family.ts': 'Parent/guardian invitation acceptance endpoint',
  'public/sign-enrollment.ts': 'Public remote parent e-signature endpoint (verified via single-use SHA-256 token)',
  'tenant/logo/[orgId].ts': 'Public GET/HEAD center logo badge image endpoint',
  'webhooks/stripe.ts': 'Stripe webhook verified via HMAC-SHA256 signature',
  'webhooks/stripe-connect.ts': 'Stripe Connect webhook verified via HMAC-SHA256 signature',
  'webhooks/tuition-stripe.ts': 'Stripe tuition pay-link webhook verified via HMAC-SHA256 signature',
};

function walkApiFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry.startsWith('_')) continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      results.push(...walkApiFiles(full));
    } else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts') && !entry.endsWith('.spec.ts')) {
      results.push(full);
    }
  }
  return results;
}

const files = walkApiFiles(API_DIR);
const failures: string[] = [];

for (const file of files) {
  const rel = relative(API_DIR, file).replaceAll('\\', '/');
  if (rel in PUBLIC_API_ALLOWLIST) continue;

  const src = readFileSync(file, 'utf8');
  const hasAuth = AUTH_PATTERNS.some((pattern) => src.includes(pattern));
  if (!hasAuth) {
    failures.push(rel);
  }
}

if (failures.length > 0) {
  console.error('❌ API route(s) missing recognized auth guard or PUBLIC_API_ALLOWLIST entry:');
  for (const f of failures) console.error(`  - src/pages/api/${f}`);
  console.error(
    '\nFix: add a recognized auth guard (locals.user, locals.organization, createScopedDb, verifyKioskRequest, requireDirector, or requireSession) or register intentionally public routes in PUBLIC_API_ALLOWLIST in scripts/check-api-auth.ts (see AGENTS.md).',
  );
  process.exit(1);
}

console.log(`✓ API auth guardrail passed (${files.length} routes checked, ${Object.keys(PUBLIC_API_ALLOWLIST).length} explicitly allowlisted).`);
