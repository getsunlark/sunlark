import { describe, expect, it } from 'vitest';
import {
  PUBLIC_PAGE_META,
  PUBLIC_SITEMAP_ENTRIES,
  SECURITY_HEADERS,
  applySecurityHeaders,
  buildArticleJsonLd,
  buildBreadcrumbJsonLd,
  buildCanonicalUrl,
  buildFaqJsonLd,
  buildJsonLdGraph,
  buildOrganizationJsonLd,
  buildWebApplicationJsonLd,
  getHttpsRedirectUrl,
  isMissingStaticFilePath,
  serializeJsonLd,
} from '@/lib/seo';

describe('Sunlark SEO helpers, security headers, sitemap, and structured data', () => {
  it('builds self-referencing canonical URLs without query strings and maps alias hosts', () => {
    expect(
      buildCanonicalUrl(new URL('https://getsunlark.com/docs?utm_source=test&ref=1#setup')),
    ).toBe('https://getsunlark.com/docs');

    expect(
      buildCanonicalUrl(new URL('https://www.sunlarkcare.com/login?next=%2Fdashboard')),
    ).toBe('https://getsunlark.com/login');

    expect(
      buildCanonicalUrl(new URL('https://getsunlark.com/kiosk'), '/kiosk/'),
    ).toBe('https://getsunlark.com/kiosk/');

    expect(
      buildCanonicalUrl(new URL('http://localhost:4321/docs?foo=bar')),
    ).toBe('http://localhost:4321/docs');
  });

  it('redirects non-local HTTP requests to HTTPS without redirecting localhost or HTTPS', () => {
    expect(
      getHttpsRedirectUrl(
        new URL('http://getsunlark.com/docs?a=1'),
        new Request('http://getsunlark.com/docs?a=1'),
      ),
    ).toBe('https://getsunlark.com/docs?a=1');

    expect(
      getHttpsRedirectUrl(
        new URL('https://getsunlark.com/docs?a=1'),
        new Request('https://getsunlark.com/docs?a=1', {
          headers: { 'x-forwarded-proto': 'http' },
        }),
      ),
    ).toBe('https://getsunlark.com/docs?a=1');

    expect(
      getHttpsRedirectUrl(
        new URL('https://getsunlark.com/docs'),
        new Request('https://getsunlark.com/docs', {
          headers: { 'x-forwarded-proto': 'https' },
        }),
      ),
    ).toBeNull();

    expect(
      getHttpsRedirectUrl(
        new URL('http://localhost:4321/docs'),
        new Request('http://localhost:4321/docs'),
      ),
    ).toBeNull();
  });

  it('applies HSTS and security headers without overwriting stricter route CSP', () => {
    const base = new Response('ok', { status: 200 });
    const secured = applySecurityHeaders(base);
    for (const [key, value] of Object.entries(SECURITY_HEADERS)) {
      expect(secured.headers.get(key)).toBe(value);
    }

    const strictLogo = new Response('svg', {
      status: 200,
      headers: { 'Content-Security-Policy': "default-src 'none'" },
    });
    const securedLogo = applySecurityHeaders(strictLogo);
    expect(securedLogo.headers.get('Content-Security-Policy')).toBe("default-src 'none'");
    expect(securedLogo.headers.get('Strict-Transport-Security')).toBe(
      SECURITY_HEADERS['Strict-Transport-Security'],
    );
    expect(securedLogo.headers.get('X-Content-Type-Options')).toBe('nosniff');
  });

  it('detects missing static file extensions while allowing robots.txt and sitemap.xml', () => {
    expect(isMissingStaticFilePath('/llms.txt')).toBe(true);
    expect(isMissingStaticFilePath('/foo.xml')).toBe(true);
    expect(isMissingStaticFilePath('/missing.json')).toBe(true);
    expect(isMissingStaticFilePath('/images/missing.png')).toBe(true);

    expect(isMissingStaticFilePath('/robots.txt')).toBe(false);
    expect(isMissingStaticFilePath('/sitemap.xml')).toBe(false);
    expect(isMissingStaticFilePath('/docs')).toBe(false);
    expect(isMissingStaticFilePath('/some-nonsense')).toBe(false);
  });

  it('builds valid JSON-LD structured data and escapes script-breaking characters', () => {
    const origin = 'https://getsunlark.com';
    const graph = buildJsonLdGraph([
      buildOrganizationJsonLd(origin),
      buildArticleJsonLd({
        origin,
        path: '/docs',
        headline: 'How to Set Up & Run Your Childcare Center',
        description: PUBLIC_PAGE_META.docs.description,
        datePublished: '2026-12-05',
        dateModified: '2026-12-31',
      }),
      buildWebApplicationJsonLd({
        origin,
        path: '/kiosk/',
        name: 'Sunlark Front Desk Check-In Kiosk',
        description: PUBLIC_PAGE_META.kiosk.description,
      }),
      buildBreadcrumbJsonLd(origin, [
        { name: 'Home', path: '/' },
        { name: 'Help & Video Guides', path: '/docs' },
      ]),
      buildFaqJsonLd([{ q: 'Safe <script>?', a: 'Yes.' }]),
    ]);

    const serialized = serializeJsonLd(graph);
    expect(serialized).not.toContain('<script>');
    expect(serialized).toContain('\\u003cscript>');

    const parsed = JSON.parse(serialized) as {
      '@context': string;
      '@graph': Array<Record<string, unknown>>;
    };
    expect(parsed['@context']).toBe('https://schema.org');
    const org = parsed['@graph'].find((n) => n['@type'] === 'Organization');
    expect(org).toMatchObject({
      '@type': 'Organization',
      name: 'Sunlark',
      url: origin,
      logo: `${origin}/assets/sunlark-icon-512.png`,
    });
    expect(Array.isArray(org?.sameAs)).toBe(true);
    expect((org?.sameAs as string[]).length).toBeGreaterThanOrEqual(1);
    expect(parsed['@graph'].some((n) => n['@type'] === 'Article')).toBe(true);
    expect(parsed['@graph'].some((n) => n['@type'] === 'WebApplication')).toBe(true);
    expect(parsed['@graph'].some((n) => n['@type'] === 'BreadcrumbList')).toBe(true);
    expect(parsed['@graph'].some((n) => n['@type'] === 'FAQPage')).toBe(true);
  });

  it('defines honest sitemap entries excluding auth and kiosk routes', () => {
    const isoDateRe = /^\d{4}-\d{2}-\d{2}$/;
    const paths = PUBLIC_SITEMAP_ENTRIES.map((e) => e.path);
    expect(paths).not.toContain('/kiosk/');
    expect(paths).not.toContain('/login');
    expect(paths).not.toContain('/signup');
    for (const entry of PUBLIC_SITEMAP_ENTRIES) {
      expect(entry.lastmod).toMatch(isoDateRe);
      expect(entry.path.startsWith('/')).toBe(true);
    }
  });

  it('keeps all public page titles within 30-60 chars, unique, and descriptions within 110-160 chars', () => {
    const titles: string[] = [];
    for (const [key, meta] of Object.entries(PUBLIC_PAGE_META)) {
      const renderedTitle = 'renderedTitle' in meta ? meta.renderedTitle : meta.title;
      expect(renderedTitle.length, `${key} title "${renderedTitle}"`).toBeGreaterThanOrEqual(30);
      expect(renderedTitle.length, `${key} title "${renderedTitle}"`).toBeLessThanOrEqual(60);
      expect(meta.description.length, `${key} desc`).toBeGreaterThanOrEqual(110);
      expect(meta.description.length, `${key} desc`).toBeLessThanOrEqual(160);
      titles.push(renderedTitle);
    }
    expect(new Set(titles).size).toBe(titles.length);
  });
});
