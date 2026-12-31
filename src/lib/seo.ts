import { ALIAS_REDIRECT_HOSTS, CANONICAL_HOST, SUNLARK_BRAND } from '@/lib/brand';

export const CANONICAL_ORIGIN = `https://${CANONICAL_HOST}`;

/**
 * Known company profiles owned by Sunlark.
 * TODO(a_sameas): Add at least 2 more verified company-owned profile URLs
 * (for example: LinkedIn, X, YouTube, G2, or Crunchbase) to reach 3+ sameAs links.
 */
export const SUNLARK_SAME_AS: readonly string[] = [
  'https://github.com/getsunlark/sunlark',
];

export const DEFAULT_CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; media-src 'self' blob:; connect-src 'self'; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; frame-ancestors 'none'";

export const SECURITY_HEADERS: Record<string, string> = {
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
  'Content-Security-Policy': DEFAULT_CONTENT_SECURITY_POLICY,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);

function isLocalHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return LOCAL_HOSTNAMES.has(lower) || lower.endsWith('.local');
}

export function getCanonicalOrigin(url: URL): string {
  const host = url.hostname.toLowerCase();
  if (host === CANONICAL_HOST || ALIAS_REDIRECT_HOSTS.has(host)) {
    return CANONICAL_ORIGIN;
  }
  return url.origin;
}

export function buildCanonicalUrl(url: URL, pathnameOverride?: string): string {
  const path = pathnameOverride ?? url.pathname;
  return new URL(path, getCanonicalOrigin(url)).toString();
}

export function getHttpsRedirectUrl(url: URL, request: Request): string | null {
  if (isLocalHostname(url.hostname)) {
    return null;
  }
  const forwardedProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  if (url.protocol === 'http:' || forwardedProto === 'http') {
    return `https://${url.host}${url.pathname}${url.search}`;
  }
  return null;
}

/**
 * Adds baseline HSTS and browser security headers without overwriting stricter
 * headers set by individual routes (for example, /api/tenant/logo/ sets default-src 'none').
 */
export function applySecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
    if (!headers.has(key)) {
      headers.set(key, value);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const MISSING_FILE_EXTENSION_RE =
  /\.(?:txt|xml|json|ico|map|js|mjs|css|png|jpe?g|gif|webp|svg|woff2?|ttf|eot|pdf|webmanifest|mp4|webm)$/i;

export function isMissingStaticFilePath(pathname: string): boolean {
  if (pathname === '/robots.txt' || pathname === '/sitemap.xml') {
    return false;
  }
  return MISSING_FILE_EXTENSION_RE.test(pathname);
}

export interface SitemapEntry {
  path: string;
  lastmod: string;
  changefreq: 'daily' | 'weekly' | 'monthly' | 'yearly';
  priority: string;
}

/**
 * Public indexable URLs for sitemap.xml with honest last-modified dates.
 * Update lastmod only when a page's actual content changes.
 */
export const PUBLIC_SITEMAP_ENTRIES: readonly SitemapEntry[] = [
  { path: '/', lastmod: '2026-12-31', changefreq: 'weekly', priority: '1.0' },
  { path: '/docs', lastmod: '2026-12-31', changefreq: 'monthly', priority: '0.9' },
  { path: '/about', lastmod: '2026-12-31', changefreq: 'monthly', priority: '0.7' },
  { path: '/contact', lastmod: '2026-12-31', changefreq: 'monthly', priority: '0.7' },
  { path: '/privacy', lastmod: '2026-12-31', changefreq: 'yearly', priority: '0.4' },
  { path: '/terms', lastmod: '2026-12-31', changefreq: 'yearly', priority: '0.4' },
];

export const DEFAULT_META_DESCRIPTION =
  'Track live classroom ratios, print Emergency Binders, run a locked front-desk kiosk, and manage family billing with Sunlark.';

export const PUBLIC_PAGE_META = {
  home: {
    title: 'Inspection-Ready Ohio Childcare Operations — Sunlark',
    description:
      'Track Ohio OAC 5180:2-12 ratios, print Emergency Binders, run a locked front-desk kiosk, manage PFCC billing, and share classroom photos.',
  },
  docs: {
    title: 'How to Set Up & Run Your Childcare Center',
    renderedTitle: 'How to Set Up & Run Your Childcare Center • Sunlark',
    description:
      'Step-by-step setup instructions and 8 video guides for childcare directors, teachers, parents, bookkeepers, and licensing inspectors.',
  },
  kiosk: {
    title: 'Pair Front Desk Tablet Kiosk',
    renderedTitle: 'Pair Front Desk Tablet Kiosk • Sunlark',
    description:
      'Pair a front-desk tablet with an 8-character code so families check children in with a 4-digit PIN and staff clock into classrooms.',
  },
  about: {
    title: 'About Sunlark — Independent Childcare Operations',
    description:
      'Learn who builds Sunlark, how our open-source AGPL-3.0 and managed cloud childcare platform works, and our child-safety data commitments.',
  },
  contact: {
    title: 'Contact the Sunlark Team — Support & Inquiries',
    description:
      'Contact the Sunlark team for childcare center onboarding questions, technical support, security reports, or self-hosting inquiries.',
  },
  privacy: {
    title: 'Privacy Policy for Childcare Centers · Sunlark',
    description:
      'How Sunlark handles children’s records, opt-in Media Waivers, encrypted document storage, 12-month archive export, and zero data selling.',
  },
  terms: {
    title: 'Terms of Service for Childcare Centers · Sunlark',
    description:
      'Plain-English Terms of Service for Sunlark including our 14-day free trial, Compliance-Safe Grace Period, child safety guarantee, and 12-month archive export.',
  },
  login: {
    title: 'Sign In to Your Center',
    renderedTitle: 'Sign In to Your Center • Sunlark',
    description:
      'Sign in to your Sunlark childcare center using a parent phone code, passwordless email link, or director and staff email and password.',
  },
  signup: {
    title: 'Create Your Sunlark Account',
    renderedTitle: 'Create Your Sunlark Account • Sunlark',
    description:
      'Create your Sunlark childcare center account and start a 14-day free trial with Ohio ratios, billing, and kiosk setup in 5 minutes.',
  },
} as const;

export function buildOrganizationJsonLd(origin: string): Record<string, unknown> {
  return {
    '@type': 'Organization',
    '@id': `${origin}/#organization`,
    name: SUNLARK_BRAND.name,
    url: origin,
    logo: new URL('/assets/sunlark-icon-512.png', origin).toString(),
    description: SUNLARK_BRAND.tagline,
    email: 'security@getsunlark.com',
    sameAs: [...SUNLARK_SAME_AS],
  };
}

export function buildWebsiteJsonLd(origin: string): Record<string, unknown> {
  return {
    '@type': 'WebSite',
    '@id': `${origin}/#website`,
    name: SUNLARK_BRAND.name,
    url: origin,
    publisher: { '@id': `${origin}/#organization` },
  };
}

export function buildBreadcrumbJsonLd(
  origin: string,
  items: Array<{ name: string; path: string }>,
): Record<string, unknown> {
  return {
    '@type': 'BreadcrumbList',
    itemListElement: items.map((item, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      name: item.name,
      item: new URL(item.path, origin).toString(),
    })),
  };
}

export function buildArticleJsonLd(params: {
  origin: string;
  path: string;
  headline: string;
  description: string;
  datePublished: string;
  dateModified: string;
  imageUrl?: string;
}): Record<string, unknown> {
  const pageUrl = new URL(params.path, params.origin).toString();
  return {
    '@type': 'Article',
    headline: params.headline,
    description: params.description,
    image: params.imageUrl ?? new URL(SUNLARK_BRAND.ogImage, params.origin).toString(),
    author: {
      '@type': 'Organization',
      name: SUNLARK_BRAND.name,
      url: params.origin,
    },
    publisher: { '@id': `${params.origin}/#organization` },
    datePublished: params.datePublished,
    dateModified: params.dateModified,
    mainEntityOfPage: {
      '@type': 'WebPage',
      '@id': pageUrl,
    },
  };
}

export function buildSoftwareApplicationJsonLd(origin: string): Record<string, unknown> {
  return {
    '@type': 'SoftwareApplication',
    name: SUNLARK_BRAND.name,
    applicationCategory: 'BusinessApplication',
    operatingSystem: 'Web',
    url: origin,
    description: PUBLIC_PAGE_META.home.description,
    publisher: { '@id': `${origin}/#organization` },
    offers: [
      {
        '@type': 'Offer',
        name: 'Home Starter',
        price: '29',
        priceCurrency: 'USD',
        url: `${origin}/#pricing`,
      },
      {
        '@type': 'Offer',
        name: 'Licensed Center Core',
        price: '79',
        priceCurrency: 'USD',
        url: `${origin}/#pricing`,
      },
    ],
  };
}

export function buildFaqJsonLd(faqs: Array<{ q: string; a: string }>): Record<string, unknown> {
  return {
    '@type': 'FAQPage',
    mainEntity: faqs.map((item) => ({
      '@type': 'Question',
      name: item.q,
      acceptedAnswer: {
        '@type': 'Answer',
        text: item.a,
      },
    })),
  };
}

export function buildWebApplicationJsonLd(params: {
  origin: string;
  path: string;
  name: string;
  description: string;
}): Record<string, unknown> {
  return {
    '@type': 'WebApplication',
    name: params.name,
    applicationCategory: 'BusinessApplication',
    operatingSystem: 'Web',
    url: new URL(params.path, params.origin).toString(),
    description: params.description,
    publisher: { '@id': `${params.origin}/#organization` },
  };
}

export function buildJsonLdGraph(nodes: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    '@context': 'https://schema.org',
    '@graph': nodes,
  };
}

export function serializeJsonLd(data: unknown): string {
  return JSON.stringify(data).replace(/</g, '\\u003c');
}
