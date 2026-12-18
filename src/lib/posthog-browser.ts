import type { PostHog } from 'posthog-js';

export interface PostHogInitConfig {
  apiKey: string;
  apiHost?: string;
  distinctId: string;
  userEmail?: string;
  userName?: string;
  memberRole?: string;
  orgId?: string;
  orgName?: string;
  orgSlug?: string;
}

let posthogInstance: PostHog | null = null;
let initPromise: Promise<boolean> | null = null;

/**
 * Lazily initialize browser PostHog with strict childcare PII masking and org grouping.
 */
export async function initBrowserPostHog(config: PostHogInitConfig): Promise<boolean> {
  if (typeof window === 'undefined') {
    return false;
  }
  if (!config.apiKey.trim()) {
    if (import.meta.env.DEV) {
      console.error(
        'POSTHOG_KEY variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once POSTHOG_KEY is configured'
      );
    }
    return false;
  }
  if (posthogInstance) {
    return true;
  }
  if (initPromise) {
    return initPromise;
  }

  initPromise = (async () => {
    try {
      const mod = await import('posthog-js');
      const posthog = mod.default;
      const rawHost = config.apiHost?.trim() || 'https://us.i.posthog.com';
      const uiHost = rawHost.includes('eu.') ? 'https://eu.posthog.com' : 'https://us.posthog.com';

      posthog.init(config.apiKey.trim(), {
        api_host: rawHost,
        ui_host: uiHost,
        // Adds X-POSTHOG-DISTINCT-ID / X-POSTHOG-SESSION-ID to same-origin requests so server events join the same person.
        tracing_headers: [window.location.hostname],
        // Global handler: autocapture uncaught errors and unhandled promise rejections as $exception events.
        capture_exceptions: true,
        capture_pageview: true,
        capture_pageleave: true,
        autocapture: true,
        disable_surveys_automatic_display: true,
        session_recording: {
          maskAllInputs: false,
          maskInputOptions: {
            text: true,
            textarea: true,
            email: true,
            tel: true,
            url: true,
            password: true,
          },
          maskTextSelector: '[data-ph-mask]',
          blockClass: 'ph-no-capture',
          recordHeaders: false,
          recordBody: false,
        },
      });

      if (config.distinctId) {
        posthog.identify(config.distinctId, {
          ...(config.userEmail ? { email: config.userEmail } : {}),
          ...(config.userName ? { name: config.userName } : {}),
          ...(config.memberRole ? { role: config.memberRole } : {}),
        });
      }

      if (config.orgId) {
        posthog.group('organization', config.orgId, {
          ...(config.orgName ? { name: config.orgName } : {}),
          ...(config.orgSlug ? { slug: config.orgSlug } : {}),
        });
      }

      posthogInstance = posthog;
      return true;
    } catch {
      initPromise = null;
      return false;
    }
  })();

  return initPromise;
}

export function getBrowserSessionReplayUrl(projectId?: string, apiHost?: string): string | undefined {
  if (!posthogInstance || !projectId?.trim()) return undefined;
  try {
    const sessionId = posthogInstance.get_session_id?.();
    if (!sessionId) return undefined;
    const base = apiHost?.includes('eu.') ? 'https://eu.posthog.com' : 'https://us.posthog.com';
    return `${base}/project/${projectId.trim()}/replay/${sessionId}`;
  } catch {
    return undefined;
  }
}

interface PostHogConversationsClient {
  conversations?: {
    sendMessage?: (
      message: string,
      userTraits?: { name?: string; email?: string },
      newTicket?: boolean
    ) => Promise<unknown>;
  };
}

/**
 * Send a support message via PostHog Conversations with an explicit timeout
 * so ad-blockers or missing conversations scripts never block ticket submission.
 */
export async function sendBrowserSupportMessage(input: {
  message: string;
  userTraits: { name?: string; email?: string };
  newTicket?: boolean;
  timeoutMs?: number;
}): Promise<{ ok: boolean; reason?: string }> {
  if (!posthogInstance) {
    return { ok: false, reason: 'not_initialized' };
  }

  const client = posthogInstance as unknown as PostHogConversationsClient;
  const sendMessage = client.conversations?.sendMessage;
  if (typeof sendMessage !== 'function') {
    return { ok: false, reason: 'conversations_unavailable' };
  }

  const timeoutMs = input.timeoutMs ?? 5000;
  try {
    const result = await Promise.race([
      Promise.resolve(sendMessage(input.message, input.userTraits, input.newTicket ?? true)).then(() => ({
        ok: true as const,
      })),
      new Promise<{ ok: false; reason: string }>((resolve) =>
        setTimeout(() => resolve({ ok: false, reason: 'timeout' }), timeoutMs)
      ),
    ]);
    return result;
  } catch {
    return { ok: false, reason: 'send_failed' };
  }
}

/**
 * Clear the identified user on logout so the next person on this browser starts anonymous.
 * No-op when PostHog was never initialized on this page.
 */
export function resetBrowserPostHog(): void {
  if (!posthogInstance) return;
  try {
    posthogInstance.reset();
  } catch {
    // Non-fatal analytics hook
  }
}

export function captureSupportEvent(event: string, properties?: Record<string, unknown>): void {
  if (!posthogInstance) return;
  try {
    posthogInstance.capture(event, properties);
  } catch {
    // Non-fatal analytics hook
  }
}
