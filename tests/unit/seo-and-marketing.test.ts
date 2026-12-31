import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { APIContext } from 'astro';
import { describe, expect, it } from 'vitest';
import { FOUNDER_PROFILE, TESTIMONIALS, THIRD_PARTY_PROOF, USAGE_PROOF } from '@/data/social-proof';
import { GET as getLlms } from '@/pages/llms.txt';
import { GET as getRobots } from '@/pages/robots.txt';
import { GET as getSitemap } from '@/pages/sitemap.xml';

const mockContext = (path: string) =>
  ({
    url: new URL(`https://getsunlark.com${path}`),
  }) as unknown as APIContext;

describe('Public SEO endpoints', () => {
  it('serves a permissive robots.txt with sitemap pointer and private route disallows', async () => {
    const res = await getRobots(mockContext('/robots.txt'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    const text = await res.text();
    expect(text).toContain('Allow: /');
    expect(text).toContain('Disallow: /dashboard');
    expect(text).toContain('Disallow: /api/');
    expect(text).toContain('Sitemap: https://getsunlark.com/sitemap.xml');
  });

  it('serves sitemap.xml listing homepage, /vs pages, /docs, /privacy, and /terms', async () => {
    const res = await getSitemap(mockContext('/sitemap.xml'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/xml');
    const xml = await res.text();
    expect(xml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    for (const path of ['/', '/vs/brightwheel', '/vs/procare', '/docs', '/privacy', '/terms']) {
      expect(xml).toContain(`<loc>https://getsunlark.com${path}</loc>`);
    }
  });

  it('serves llms.txt with Ohio compliance scope, flat pricing, never-locked guarantee, and /vs links', async () => {
    const res = await getLlms(mockContext('/llms.txt'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/markdown');
    const md = await res.text();
    expect(md).toContain('OAC 5180:2-12');
    expect(md).toContain('$29');
    expect(md).toContain('$79');
    expect(md).toContain('never locked');
    expect(md).toContain('https://getsunlark.com/vs/brightwheel');
    expect(md).toContain('https://getsunlark.com/vs/procare');
  });
});

describe('Social proof stubs remain empty/disabled until populated by the owner', () => {
  it('ships zero fabricated usage counts, testimonials, founder details, or third-party ratings', () => {
    expect(USAGE_PROOF.enabled).toBe(false);
    expect(USAGE_PROOF.avatars).toHaveLength(0);
    expect(FOUNDER_PROFILE.enabled).toBe(false);
    expect(TESTIMONIALS).toHaveLength(0);
    expect(THIRD_PARTY_PROOF).toHaveLength(0);
  });
});

describe('SEO title and meta description length limits', () => {
  const pages = [
    'src/pages/index.astro',
    'src/pages/vs/brightwheel.astro',
    'src/pages/vs/procare.astro',
  ];

  it.each(pages)('%s keeps pageTitle <= 60 chars and pageDescription <= 155 chars', (relPath) => {
    const source = readFileSync(resolve(process.cwd(), relPath), 'utf8');
    const titleMatch = source.match(/const pageTitle = '([^']+)';/);
    const descMatch = source.match(/const pageDescription =\s*'([^']+)';/);
    expect(titleMatch, `pageTitle missing in ${relPath}`).toBeTruthy();
    expect(descMatch, `pageDescription missing in ${relPath}`).toBeTruthy();
    expect(titleMatch![1].length).toBeLessThanOrEqual(60);
    expect(descMatch![1].length).toBeLessThanOrEqual(155);
  });
});
