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
import { applySecurityHeaders, getHttpsRedirectUrl, isMissingStaticFilePath } from '@/lib/seo';
import { resolveUserOrganization } from '@/lib/tenant';

export { SAFETY_EXEMPT_PREFIXES };

const PUBLIC_EXACT = new Set([
  '/login',
  '/signup',
  '/auth/magic-link',
  '/api/webhooks/stripe',
  '/privacy',
  '/terms',
  '/about',
  '/contact',
  '/robots.txt',
  '/sitemap.xml',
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

const PROTECTED_PAGE_PREFIXES = [
  '/dashboard',
  '/enrollment',
  '/attendance',
  '/billing',
  '/staff',
  '/books',
  '/settings',
  '/portal',
  '/onboarding',
  '/emergency-binder',
  '/receipts',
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

function isProtectedPagePath(pathname: string): boolean {
  const normalized = pathname.length > 1 && pathname.endsWith('/') ? pathname.slice(0, -1) : pathname;
  return PROTECTED_PAGE_PREFIXES.some((prefix) => normalized === prefix || normalized.startsWith(`${prefix}/`));
}

async function handleRequest(
  context: Parameters<Parameters<typeof defineMiddleware>[0]>[0],
  next: Parameters<Parameters<typeof defineMiddleware>[0]>[1],
): Promise<Response> {
  const canonicalRedirect = getCanonicalRedirectUrl(context.url);
  if (canonicalRedirect) {
    return new Response(null, {
      status: 301,
      headers: { Location: canonicalRedirect },
    });
  }

  const httpsRedirect = getHttpsRedirectUrl(context.url, context.request);
  if (httpsRedirect) {
    return new Response(null, {
      status: 301,
      headers: { Location: httpsRedirect },
    });
  }

  const { pathname } = context.url;

  // Serve optional IndexNow verification key file when INDEXNOW_KEY is configured
  const indexNowKey = (context.locals.runtime.env as unknown as Record<string, string | undefined>).INDEXNOW_KEY?.trim();
  if (indexNowKey && pathname === `/${indexNowKey}.txt`) {
    return new Response(indexNowKey, {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }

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

  // Return real 404 responses for unknown paths & missing static files instead of 302 -> /login (soft 404)
  if (!OPTIONAL_AUTH_EXACT.has(pathname) && !pathname.startsWith('/api/') && !isProtectedPagePath(pathname)) {
    if (isMissingStaticFilePath(pathname)) {
      return new Response('Not Found', {
        status: 404,
        headers: {
          'Content-Type': 'text/plain; charset=utf-8',
          'Cache-Control': 'no-store',
        },
      });
    }
    return next();
  }

  // Authenticate via Better Auth
  const isOptionalAuth = OPTIONAL_AUTH_EXACT.has(pathname);
  const auth = createAuth(context.locals.runtime.env, context.url.origin);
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

  const db = getDb(context.locals.runtime.env.DB);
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
    const entitlements = await getOrgEntitlements(db, resolved.activeOrg.id, context.locals.runtime.env);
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

export const onRequest = defineMiddleware(async (context, next) => {
  const response = await handleRequest(context, next);
  return applySecurityHeaders(response);
});
