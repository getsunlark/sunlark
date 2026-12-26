import { describe, expect, it, vi } from 'vitest';
import { GET, REQUIRED_HEALTH_TABLES } from '@/pages/api/health';

function createMockContext(opts: {
  db?: unknown;
  edition?: string;
}) {
  return {
    locals: {
      runtime: {
        env: {
          DB: opts.db,
          ...(opts.edition !== undefined ? { SUNLARK_EDITION: opts.edition } : {}),
        },
      },
    },
  } as unknown as Parameters<typeof GET>[0];
}

function createMockD1(tableNames: string[]) {
  const all = vi.fn().mockResolvedValue({
    results: tableNames.map((name) => ({ name })),
  });
  const bind = vi.fn().mockReturnValue({ all });
  const prepare = vi.fn().mockReturnValue({ bind });
  return { prepare, bind, all };
}

describe('GET /api/health', () => {
  it('returns 200 ready with version and default self_hosted edition when all core tables exist', async () => {
    const db = createMockD1([...REQUIRED_HEALTH_TABLES]);
    const res = await GET(createMockContext({ db }));

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({
      ok: true,
      db: 'ready',
      version: '0.2.0',
      edition: 'self_hosted',
    });
    expect(db.prepare).toHaveBeenCalledTimes(1);
    expect(db.bind).toHaveBeenCalledWith(...REQUIRED_HEALTH_TABLES);
  });

  it('returns configured SUNLARK_EDITION when ready', async () => {
    const db = createMockD1([...REQUIRED_HEALTH_TABLES]);
    const res = await GET(createMockContext({ db, edition: 'cloud' }));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      db: 'ready',
      version: '0.2.0',
      edition: 'cloud',
    });
  });

  it('returns 503 not_ready when core tables are missing', async () => {
    const db = createMockD1(['organization', 'user']);
    const res = await GET(createMockContext({ db }));

    expect(res.status).toBe(503);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(await res.json()).toEqual({
      ok: false,
      db: 'not_ready',
    });
  });

  it('returns 503 not_ready without leaking internals when D1 throws', async () => {
    const all = vi.fn().mockRejectedValue(new Error('SQLITE_ERROR: secret_internal_path'));
    const bind = vi.fn().mockReturnValue({ all });
    const prepare = vi.fn().mockReturnValue({ bind });
    const res = await GET(createMockContext({ db: { prepare } }));

    expect(res.status).toBe(503);
    const body = await res.text();
    expect(body).not.toContain('SQLITE_ERROR');
    expect(body).not.toContain('secret_internal_path');
    expect(JSON.parse(body)).toEqual({
      ok: false,
      db: 'not_ready',
    });
  });

  it('returns 503 not_ready when DB binding is absent', async () => {
    const res = await GET(createMockContext({ db: undefined }));

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      ok: false,
      db: 'not_ready',
    });
  });
});
