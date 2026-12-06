import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import {
  buildLogoR2Key,
  buildLogoResponseHeaders,
  isValidLogoOrgId,
} from '@/lib/logo';
import { getDocsBucket } from '@/lib/vault';

async function handleLogoRead(
  method: 'GET' | 'HEAD',
  orgId: string | undefined,
  env: unknown
): Promise<Response> {
  if (!isValidLogoOrgId(orgId)) {
    return new Response('Not Found', { status: 404 });
  }

  const bucket = getDocsBucket(env);
  if (!bucket) {
    return new Response('Not Found', { status: 404 });
  }

  const obj = await bucket.get(buildLogoR2Key(orgId));
  if (!obj) {
    return new Response('Not Found', { status: 404 });
  }

  if (method === 'HEAD') {
    await obj.body?.cancel?.().catch(() => {});
  }

  const headers = buildLogoResponseHeaders(obj.httpMetadata?.contentType);
  return new Response(method === 'HEAD' ? null : obj.body, {
    status: 200,
    headers,
  });
}

export const GET: APIRoute = async ({ params, locals }) => {
  return handleLogoRead('GET', params.orgId, getWorkerEnv(locals));
};

export const HEAD: APIRoute = async ({ params, locals }) => {
  return handleLogoRead('HEAD', params.orgId, getWorkerEnv(locals));
};
