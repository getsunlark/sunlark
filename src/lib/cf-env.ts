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
 * permitting unit tests to inject mock bindings on `locals.env` (or legacy
 * `locals.runtime.env`).
 */
export function getWorkerEnv(locals?: WorkerLocals | null): Env {
  if (locals?.env) {
    return locals.env;
  }
  if (workerEnv && Object.keys(workerEnv).length > 0) {
    return workerEnv;
  }
  try {
    const legacyEnv = locals?.runtime?.env;
    if (legacyEnv) {
      return legacyEnv;
    }
  } catch {
    // Astro 7 / @astrojs/cloudflare v14 defines a throwing getter on `locals.runtime.env`.
  }
  return workerEnv;
}
