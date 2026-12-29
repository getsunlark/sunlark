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
  if (typeof window === 'undefined' || !config.apiKey.trim()) {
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

interface PostHogConversationsResponse {
  ticket_id?: string;
}

interface PostHogConversationsClient {
  conversations?: {
    isAvailable?: () => boolean;
    getUnavailableReason?: () => string | null;
    sendMessage?: (
      message: string,
      userTraits?: { name?: string; email?: string },
      newTicket?: boolean
    ) => Promise<PostHogConversationsResponse | null>;
  };
}

/**
 * Test-only hook to inject a mock PostHog instance cleanly.
 */
export function __setPostHogForTests(instance: unknown): void {
  posthogInstance = (instance as PostHog | null) ?? null;
  initPromise = null;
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
}): Promise<{ ok: boolean; ticketId?: string; reason?: string }> {
  if (!posthogInstance && initPromise) {
    await Promise.race([
      initPromise,
      new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 2500)),
    ]);
  }
  if (!posthogInstance) {
    return { ok: false, reason: 'not_initialized' };
  }

  const client = posthogInstance as unknown as PostHogConversationsClient;
  const conversations = client.conversations;
  if (!conversations || typeof conversations.sendMessage !== 'function') {
    return { ok: false, reason: 'conversations_unavailable' };
  }
  if (typeof conversations.isAvailable === 'function' && !conversations.isAvailable()) {
    return {
      ok: false,
      reason: conversations.getUnavailableReason?.() ?? 'conversations_unavailable',
    };
  }

  const timeoutMs = input.timeoutMs ?? 5000;
  try {
    const result = await Promise.race([
      Promise.resolve(conversations.sendMessage(input.message, input.userTraits, input.newTicket ?? true)).then(
        (res) => {
          if (res && typeof res === 'object' && typeof res.ticket_id === 'string' && res.ticket_id) {
            return { ok: true as const, ticketId: res.ticket_id };
          }
          return { ok: false as const, reason: 'no_ticket_returned' };
        }
      ),
      new Promise<{ ok: false; reason: string }>((resolve) =>
        setTimeout(() => resolve({ ok: false, reason: 'timeout' }), timeoutMs)
      ),
    ]);
    return result;
  } catch {
    return { ok: false, reason: 'send_failed' };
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
