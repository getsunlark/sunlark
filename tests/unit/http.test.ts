import { describe, expect, it } from 'bun:test';
import { fetchWithTimeout } from '@/lib/http';

describe('fetchWithTimeout', () => {
  it('returns the upstream response cleanly when within the timeout', async () => {
    const fakeFetch = (async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch;

    const res = await fetchWithTimeout('https://example.test/ping', {}, 500, fakeFetch);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it('aborts and rejects when the upstream request exceeds timeoutMs', async () => {
    const hangingFetch = ((_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(init.signal?.reason ?? new Error('aborted'));
        });
      })) as unknown as typeof fetch;

    await expect(fetchWithTimeout('https://example.test/hang', {}, 25, hangingFetch)).rejects.toThrow(
      /timed out after 25ms/
    );
  });
});
