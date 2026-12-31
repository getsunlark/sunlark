import type { APIRoute } from 'astro';
import { getCanonicalOrigin } from '@/lib/seo';

export const GET: APIRoute = ({ url }) => {
  const origin = getCanonicalOrigin(url);
  const body = [
    'User-agent: *',
    'Allow: /',
    'Disallow: /api/',
    'Disallow: /dashboard',
    'Disallow: /enrollment',
    'Disallow: /attendance',
    'Disallow: /billing',
    'Disallow: /staff',
    'Disallow: /books',
    'Disallow: /settings',
    'Disallow: /portal',
    'Disallow: /onboarding',
    'Disallow: /emergency-binder',
    'Disallow: /receipts/',
    'Disallow: /auth/',
    'Disallow: /join-family/',
    '',
    `Sitemap: ${origin}/sitemap.xml`,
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
