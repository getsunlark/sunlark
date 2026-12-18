import { getWorkerEnv } from '@/lib/cf-env';
import { getPostHogServer, runWithPostHogIdentity } from '@/lib/posthog-server';
import type { APIContext, MiddlewareNext } from 'astro';
import { defineMiddleware } from 'astro:middleware';
import { getDb } from '@/db';
import { createAuth } from '@/lib/auth';
import { getCanonicalRedirectUrl } from '@/lib/brand';
import {
  getOrgEntitlements,
  isSafetyExemptPath,
  isWriteAllowed,
  SAFETY_EXEMPT_PREFIXES,
} from '@/lib/entitlements';
import { resolveUserOrganization } from '@/lib/tenant';

export { SAFETY_EXEMPT_PREFIXES };

const PUBLIC_EXACT = new Set([
  '/login',
  '/signup',
  '/auth/magic-link',
  '/api/webhooks/stripe',
  '/privacy',
  '/terms',
  '/manifest-portal.webmanifest',
  '/sw-portal.js',
]);

// Public pages that should STILL resolve the signed-in user's role if a session exists:
// - `/` renders the public SaaS storefront when signed out, and redirects signed-in users to /dashboard or /portal.
// - `/docs` renders role-aware nav menus when signed in.
const OPTIONAL_AUTH_EXACT = new Set(['/', '/docs']);

const PUBLIC_PREFIXES = [
  '/api/auth/',
  '/assets/',
  '/tutorials/',
  '/_astro/',
  '/enroll/',
  '/apply/',
  '/join-family/',
  '/api/public/',
  // Kiosk PWA + Kiosk API are strictly isolated from user/admin auth!
  '/kiosk',
  '/api/kiosk/',
];

const DIRECTOR_ONLY_PREFIXES = [
  '/enrollment',
  '/billing',
  '/staff',
  '/books',
  '/settings',
  '/receipts',
  '/api/enrollment',
  '/api/billing',
  '/api/saas',
  '/api/staff',
  '/api/books',
  '/api/tenant',
  '/api/kiosk/devices',
];

const BILLING_WRITE_EXEMPT_API_PREFIXES = [
  '/api/saas',
  '/api/tenant/switch',
  '/api/tenant/setup',
];

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

// Single server-side error boundary: any error thrown by a page, API route or the logic below is sent to PostHog, then rethrown.
const appMiddleware = defineMiddleware(async (context, next) => {
  try {
    return await handleRequest(context, next);
  } catch (error) {
    try {
      const posthog = getPostHogServer(context.locals);
      if (posthog) {
        const distinctId = context.locals.user?.id;
        const sessionId = context.request.headers.get('X-POSTHOG-SESSION-ID');
        posthog.withContext(
          {
            distinctId: distinctId || context.request.headers.get('X-POSTHOG-DISTINCT-ID') || undefined,
            sessionId: sessionId || undefined,
          },
          () => {
            posthog.captureException(error, undefined, {
              $current_url: context.url.href,
              request_method: context.request.method,
            });
          }
        );
        await posthog.flush().catch(() => {});
      }
    } catch {
      // Analytics must never mask the original error
    }
    throw error;
  }
});

async function handleRequest(context: APIContext, next: MiddlewareNext): Promise<Response> {
  const canonicalRedirect = getCanonicalRedirectUrl(context.url);
  if (canonicalRedirect) {
    return new Response(null, {
      status: 301,
      headers: { Location: canonicalRedirect },
    });
  }

  const { pathname } = context.url;

  context.locals.user = null;
  context.locals.session = null;
  context.locals.organization = null;
  context.locals.memberRole = null;
  context.locals.tenantSettings = null;
  context.locals.memberships = [];

  // Kiosk device pairing/revocation management IS an admin API — do not skip auth for /api/kiosk/devices!
  const isKioskDeviceAdmin = pathname.startsWith('/api/kiosk/devices');
  const isPublicLogoAsset =
    (context.request.method === 'GET' || context.request.method === 'HEAD') &&
    pathname.startsWith('/api/tenant/logo/');

  // Strict isolation: Kiosk routes NEVER load Better Auth user sessions and NEVER get billing-locked
  if (!isKioskDeviceAdmin && (pathname === '/kiosk' || pathname.startsWith('/kiosk/') || pathname.startsWith('/api/kiosk/'))) {
    return next();
  }

  // Static / Auth / Webhook / Legal / Public intake / Public logo GET|HEAD routes
  if (
    isPublicLogoAsset ||
    PUBLIC_EXACT.has(pathname) ||
    (!isKioskDeviceAdmin && PUBLIC_PREFIXES.some((p) => pathname.startsWith(p)))
  ) {
    return next();
  }

  // Authenticate via Better Auth
  const isOptionalAuth = OPTIONAL_AUTH_EXACT.has(pathname);
  const auth = createAuth(getWorkerEnv(context.locals), context.url.origin);
  const sessionData = await auth.api.getSession({
    headers: context.request.headers,
  });

  if (!sessionData?.user || !sessionData?.session) {
    if (isOptionalAuth) {
      return next();
    }
    if (pathname.startsWith('/api/')) {
      return Response.json({ error: 'Unauthorized. Please sign in.' }, { status: 401 });
    }
    return context.redirect(`/login?next=${encodeURIComponent(pathname)}`);
  }

  context.locals.user = sessionData.user;
  context.locals.session = {
    id: sessionData.session.id,
    userId: sessionData.session.userId,
    activeOrganizationId: (sessionData.session as { activeOrganizationId?: string | null }).activeOrganizationId ?? null,
  };

  const db = getDb(getWorkerEnv(context.locals).DB);
  const resolved = await resolveUserOrganization(db, sessionData.user.id, context.locals.session.activeOrganizationId);

  context.locals.memberships = resolved.memberships;
  context.locals.organization = resolved.activeOrg;
  context.locals.memberRole = resolved.memberRole;
  context.locals.tenantSettings = resolved.settings;

  // Signed-in visitors hitting `/` are routed cleanly to their workspace
  if (pathname === '/') {
    if (!resolved.activeOrg) {
      return context.redirect('/onboarding');
    }
    if (resolved.memberRole === 'parent') {
      return context.redirect('/portal');
    }
    return context.redirect('/dashboard');
  }

  if (isOptionalAuth) {
    return next();
  }

  // Onboarding gate if user belongs to no organization yet
  if (!resolved.activeOrg) {
    if (pathname === '/onboarding' || pathname === '/api/tenant/setup') {
      return next();
    }
    if (pathname.startsWith('/api/')) {
      return Response.json({ error: 'No active organization. Complete onboarding first.' }, { status: 403 });
    }
    return context.redirect('/onboarding');
  }

  // Role-Based Access Control:
  // 1. Parents are strictly confined to /portal, /docs, and their own /receipts/[id]
  if (resolved.memberRole === 'parent') {
    const isRestrictedForParent =
      pathname === '/' ||
      pathname === '/dashboard' ||
      pathname.startsWith('/dashboard/') ||
      pathname.startsWith('/attendance') ||
      pathname.startsWith('/emergency-binder') ||
      pathname.startsWith('/api/attendance') ||
      DIRECTOR_ONLY_PREFIXES.some((p) => p !== '/receipts' && pathname.startsWith(p));
    if (isRestrictedForParent) {
      if (pathname.startsWith('/api/')) {
        return Response.json({ error: 'Forbidden: Administrator access required.' }, { status: 403 });
      }
      return context.redirect('/portal');
    }
  }

  // 2. Staff (teachers/assistants) are strictly confined to Classroom Operations (/dashboard, /attendance, /docs)
  //    and NEVER see billing, SaaS plan, books, payroll, staff HR, enrollment financials, or center settings.
  if (resolved.memberRole !== 'owner' && resolved.memberRole !== 'admin' && resolved.memberRole !== 'parent') {
    const isDirectorOnly = DIRECTOR_ONLY_PREFIXES.some((p) => pathname.startsWith(p));
    if (isDirectorOnly) {
      if (pathname.startsWith('/api/')) {
        return Response.json({ error: 'Forbidden: Director / Administrator access required.' }, { status: 403 });
      }
      return context.redirect('/dashboard');
    }
  }

  // 3. Compliance-Safe Billing Write Guard:
  //    SAFETY_EXEMPT_PREFIXES (Kiosk, Attendance, Emergency Binder, 12-Month Export) are NEVER locked.
  //    Non-exempt mutating API calls return 402 only when the org is in read_only billing state.
  if (
    MUTATING_METHODS.has(context.request.method.toUpperCase()) &&
    pathname.startsWith('/api/') &&
    !isSafetyExemptPath(pathname) &&
    !BILLING_WRITE_EXEMPT_API_PREFIXES.some((p) => pathname.startsWith(p))
  ) {
    const entitlements = await getOrgEntitlements(db, resolved.activeOrg.id, getWorkerEnv(context.locals));
    if (!isWriteAllowed(entitlements, pathname)) {
      return Response.json(
        {
          error:
            'Your subscription is currently in read-only mode. Update billing in Plan & Add-Ons to resume changes. Child safety features (Kiosk, Attendance, Emergency Binder & Data Export) remain 100% active.',
          code: 'BILLING_READ_ONLY',
        },
        { status: 402 }
      );
    }
  }

  return next();
}

// Identify everything the request reports (events and errors) as the authenticated user.
// `next` is wrapped so the PostHog context opens only once auth has resolved `locals.user`.
export const onRequest = defineMiddleware((context, next) => {
  const identifiedNext: MiddlewareNext = (...args) =>
    runWithPostHogIdentity(context.locals, context.request, context.locals.user?.id, () => next(...args));
  return appMiddleware(context, identifiedNext);
});
