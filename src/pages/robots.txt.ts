import type { APIRoute } from 'astro';

export const GET: APIRoute = ({ url }) => {
  const sitemapUrl = new URL('/sitemap.xml', url.origin).toString();
  const body = [
    'User-agent: *',
    'Allow: /',
    'Allow: /vs/',
    'Allow: /docs',
    'Allow: /privacy',
    'Allow: /terms',
    'Disallow: /api/',
    'Disallow: /dashboard',
    'Disallow: /enrollment',
    'Disallow: /attendance',
    'Disallow: /billing',
    'Disallow: /staff',
    'Disallow: /books',
    'Disallow: /settings',
    'Disallow: /portal',
    'Disallow: /kiosk',
    'Disallow: /onboarding',
    'Disallow: /emergency-binder',
    'Disallow: /receipts/',
    'Disallow: /auth/',
    '',
    `Sitemap: ${sitemapUrl}`,
    '',
  ].join('\n');

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
};
