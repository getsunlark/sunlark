import { env as workerEnv } from 'cloudflare:workers';

export interface WorkerLocals {
  env?: Env;
  runtime?: {
    env?: Env;
  };
}

/**
 * Resolve Cloudflare Workers bindings consistently across Astro pages,
 * middleware, and API handlers in Astro 7 / @astrojs/cloudflare v14, while
 * permitting unit tests to inject mock bindings on `locals.env`.
 */
export function getWorkerEnv(locals?: WorkerLocals | null): Env {
  return locals?.env ?? locals?.runtime?.env ?? workerEnv;
}
