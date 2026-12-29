import type { APIRoute } from 'astro';
import { getWorkerEnv } from '@/lib/cf-env';

export const prerender = false;

export const APP_VERSION = '0.2.0';

export const REQUIRED_HEALTH_TABLES = [
  'organization',
  'user',
  'tenant_settings',
  'families',
  'children',
  'invoices',
] as const;

const JSON_HEADERS = {
  'Cache-Control': 'no-store',
  'Content-Type': 'application/json; charset=utf-8',
};

export const GET: APIRoute = async ({ locals }) => {
  const env = getWorkerEnv(locals);
  const db = env?.DB;

  if (!db || typeof db.prepare !== 'function') {
    return new Response(JSON.stringify({ ok: false, db: 'not_ready' }), {
      status: 503,
      headers: JSON_HEADERS,
    });
  }

  try {
    const placeholders = REQUIRED_HEALTH_TABLES.map(() => '?').join(', ');
    const query = `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`;
    const result = await db
      .prepare(query)
      .bind(...REQUIRED_HEALTH_TABLES)
      .all<{ name: string }>();

    const existing = new Set((result?.results ?? []).map((row) => row.name));
    const ready = REQUIRED_HEALTH_TABLES.every((table) => existing.has(table));

    if (!ready) {
      return new Response(JSON.stringify({ ok: false, db: 'not_ready' }), {
        status: 503,
        headers: JSON_HEADERS,
      });
    }

    const envMap = env as unknown as Record<string, string | undefined>;
    const edition = envMap.SUNLARK_EDITION?.trim() || 'self_hosted';

    return new Response(
      JSON.stringify({
        ok: true,
        db: 'ready',
        version: APP_VERSION,
        edition,
      }),
      {
        status: 200,
        headers: JSON_HEADERS,
      }
    );
  } catch {
    return new Response(JSON.stringify({ ok: false, db: 'not_ready' }), {
      status: 503,
      headers: JSON_HEADERS,
    });
  }
};
