#!/usr/bin/env node
/**
 * Notifies IndexNow search engines about updated public Sunlark URLs.
 *
 * Usage:
 *   INDEXNOW_KEY=<your-key> node scripts/ping-indexnow.mjs
 *   INDEXNOW_KEY=<your-key> SITE_ORIGIN=https://getsunlark.com node scripts/ping-indexnow.mjs
 */

const key = process.env.INDEXNOW_KEY?.trim();
const origin = (process.env.SITE_ORIGIN?.trim() || 'https://getsunlark.com').replace(/\/$/, '');

if (!key) {
  console.log(
    [
      'INDEXNOW_KEY is not set; skipping IndexNow ping.',
      'To enable IndexNow after deploying:',
      '  1. Generate a key (e.g. `openssl rand -hex 16`)',
      '  2. Set INDEXNOW_KEY in your Cloudflare Worker env/secrets (served at /<key>.txt)',
      '  3. Run: INDEXNOW_KEY=<your-key> node scripts/ping-indexnow.mjs',
    ].join('\n'),
  );
  process.exit(0);
}

const host = new URL(origin).host;
const paths = ['/', '/docs', '/about', '/contact', '/privacy', '/terms'];
const urlList = paths.map((p) => `${origin}${p}`);

const payload = {
  host,
  key,
  keyLocation: `${origin}/${key}.txt`,
  urlList,
};

const res = await fetch('https://api.indexnow.org/IndexNow', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json; charset=utf-8' },
  body: JSON.stringify(payload),
});

if (!res.ok) {
  const text = await res.text().catch(() => '');
  console.error(`IndexNow ping failed: HTTP ${res.status} ${text}`);
  process.exit(1);
}

console.log(`IndexNow accepted ${urlList.length} URLs for ${host} (HTTP ${res.status}).`);
