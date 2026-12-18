import { describe, expect, it } from 'bun:test';
import { getWorkerEnv, type WorkerLocals } from '@/lib/cf-env';

describe('getWorkerEnv (Astro 7 / Cloudflare Workers binding resolver)', () => {
  it('returns locals.env directly when injected', () => {
    const mockEnv = { TIMEZONE: 'America/New_York' } as unknown as Env;
    expect(getWorkerEnv({ env: mockEnv })).toBe(mockEnv);
  });

  it('does not throw when Astro 7 locals.runtime.env is a throwing getter', () => {
    const runtime = {};
    Object.defineProperty(runtime, 'env', {
      get() {
        throw new Error('Astro.locals.runtime.env has been removed in Astro v6.');
      },
    });
    const locals = { runtime } as unknown as WorkerLocals;

    expect(() => getWorkerEnv(locals)).not.toThrow();
    expect(getWorkerEnv(locals)).toEqual({} as Env);
  });

  it('supports legacy unit tests injecting locals.runtime.env as a plain object', () => {
    const mockEnv = { TIMEZONE: 'America/Chicago' } as unknown as Env;
    expect(getWorkerEnv({ runtime: { env: mockEnv } })).toBe(mockEnv);
  });
});
