import { getWorkerEnv } from '@/lib/cf-env';
import type { APIRoute } from 'astro';
import { createAuth } from '@/lib/auth';

const handler: APIRoute = async (context) => {
  const auth = createAuth(getWorkerEnv(context.locals), context.url.origin);
  return auth.handler(context.request);
};

export const GET = handler;
export const POST = handler;
