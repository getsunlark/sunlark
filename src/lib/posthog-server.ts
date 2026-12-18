import { PostHog } from 'posthog-node';
import { getWorkerEnv, type WorkerLocals } from '@/lib/cf-env';

let posthogClient: PostHog | null = null;
let hasWarnedMissingToken = false;

/**
 * Get the PostHog server-side client (module singleton), or null when POSTHOG_KEY is unset.
 *
 * Workers requests are short-lived, so the client sends each event immediately.
 * After capturing, callers must `await posthog.flush().catch(() => {})` before returning the Response.
 */
export function getPostHogServer(locals?: WorkerLocals | null): PostHog | null {
  const env = getWorkerEnv(locals);
  const token = env.POSTHOG_KEY?.trim();
  if (!token) {
    if (!import.meta.env.PROD && !hasWarnedMissingToken) {
      hasWarnedMissingToken = true;
      console.warn(
        'POSTHOG_KEY variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once POSTHOG_KEY is configured'
      );
    }
    return null;
  }

  if (!posthogClient) {
    posthogClient = new PostHog(token, {
      host: env.POSTHOG_HOST?.trim() || 'https://us.i.posthog.com',
      flushAt: 1,
      flushInterval: 0,
      requestTimeout: 2000,
      fetchRetryCount: 0,
      enableExceptionAutocapture: true,
      // Native PostHog logs (posthog-node >= 5.65.0), sent to the same host with the same token.
      logs: { serviceName: 'sunlark-web' },
    });
  }
  return posthogClient;
}

/**
 * Dedicated PostHog log line. Only lines written through this helper are exported to PostHog Logs;
 * the app's existing console output is not. Attributes must carry ids and counts only, never
 * secrets, request bodies or personal data. Callers flush with their existing
 * `await posthog.flush().catch(() => {})` before returning the Response.
 */
export function logToPostHog(
  posthog: PostHog | null,
  level: 'info' | 'warn' | 'error',
  message: string,
  attributes?: Record<string, string | number | boolean>
): void {
  if (!posthog) return;
  try {
    posthog.logger[level](message, attributes);
  } catch {
    // Logging must never affect the request.
  }
}

/**
 * Run the rest of a request inside a PostHog context identified as the authenticated user.
 *
 * Everything captured while `next` runs (events and exceptions) inherits the stable user id as its
 * distinct id and the browser's session id (sent by posthog-js `tracing_headers`), so routes and
 * pages need no per-call identity. The user id comes from the verified session, never from the
 * client-controlled distinct id header. Falls through to plain `next()` when PostHog is unconfigured
 * or nobody is signed in.
 */
export async function runWithPostHogIdentity<T>(
  locals: WorkerLocals | null | undefined,
  request: Request,
  userId: string | null | undefined,
  next: () => Promise<T>
): Promise<T> {
  const posthog = userId ? getPostHogServer(locals) : null;
  if (!posthog || !userId) {
    return next();
  }
  const sessionId = request.headers.get('X-POSTHOG-SESSION-ID') || undefined;
  return posthog.withContext({ distinctId: userId, sessionId }, next);
}
