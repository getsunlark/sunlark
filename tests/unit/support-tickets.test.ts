import { afterEach, describe, expect, it } from 'bun:test';
import { __setPostHogForTests, sendBrowserSupportMessage } from '@/lib/posthog-browser';
import {
  SupportTicketSchema,
  formatSupportMessage,
  isValidSessionReplayUrl,
  sanitizeSupportContext,
} from '@/lib/support-tickets';

describe('Support Tickets & PostHog Safeguards', () => {
  it('validates support ticket payloads cleanly', () => {
    const ok = SupportTicketSchema.safeParse({
      title: 'Drop-in hourly billing question',
      description: 'How do I set a custom hourly drop-in rate for pre-k?',
      severity: 'medium',
      currentPage: '/billing',
    });
    expect(ok.success).toBe(true);

    const tooShort = SupportTicketSchema.safeParse({
      title: 'Help',
      description: 'short',
    });
    expect(tooShort.success).toBe(false);
  });

  it('enforces exact PostHog session replay URL validation and blocks spoofing / CR-LF injection', () => {
    const validUs = 'https://us.posthog.com/project/123456/replay/123e4567-e89b-12d3-a456-426614174000';
    const validEu = 'https://eu.posthog.com/project/123456/replay/123e4567-e89b-12d3-a456-426614174000';

    expect(isValidSessionReplayUrl(validUs, '123456')).toBe(true);
    expect(isValidSessionReplayUrl(validEu, '123456')).toBe(true);
    expect(isValidSessionReplayUrl(validUs, '999999')).toBe(false);
    expect(isValidSessionReplayUrl(validUs, undefined)).toBe(false);
    expect(
      isValidSessionReplayUrl('https://evil.com/project/123456/replay/123e4567-e89b-12d3-a456-426614174000', '123456')
    ).toBe(false);
    expect(isValidSessionReplayUrl('https://us.posthog.com/project/123456/replay/not-a-uuid', '123456')).toBe(false);
    expect(isValidSessionReplayUrl(`${validUs}\r\nBcc: attacker@example.com`, '123456')).toBe(false);
  });

  it('sanitizes sensitive keys and JWTs out of support context', () => {
    const sanitized = sanitizeSupportContext({
      organizationName: 'Kingdom Kids',
      password: 'secret-value',
      apiKey: 'phc_12345',
      kioskPin: '1234',
      tokenValue: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.sig',
      jwtInsideSafeField: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjMifQ.sig',
      nested: {
        authHeader: 'Bearer abc',
        currentPage: '/billing',
      },
    });

    expect(sanitized.organizationName).toBe('Kingdom Kids');
    expect(sanitized.password).toBe('[REDACTED]');
    expect(sanitized.apiKey).toBe('[REDACTED]');
    expect(sanitized.kioskPin).toBe('[REDACTED]');
    expect(sanitized.tokenValue).toBe('[REDACTED]');
    expect(sanitized.jwtInsideSafeField).toBe('[REDACTED]');
    expect((sanitized.nested as Record<string, unknown>).authHeader).toBe('[REDACTED]');
    expect((sanitized.nested as Record<string, unknown>).currentPage).toBe('/billing');
  });

  it('formats markdown support tickets with optional replay link and recent errors', () => {
    const msg = formatSupportMessage({
      title: 'Need billing help',
      severity: 'high',
      orgName: 'Kingdom Kids',
      memberRole: 'owner',
      currentPage: '/billing',
      description: 'Extra hours line item did not match expectation.',
      sessionReplayUrl: 'https://us.posthog.com/project/123456/replay/123e4567-e89b-12d3-a456-426614174000',
      recentErrors: ['TypeError: sample'],
    });

    expect(msg).toContain('**Need billing help**');
    expect(msg).toContain('Severity: HIGH');
    expect(msg).toContain('Center: Kingdom Kids');
    expect(msg).toContain('Session Replay: https://us.posthog.com/project/123456/replay/');
    expect(msg).toContain('- TypeError: sample');
  });
});

class MockConversations {
  private _manager: { ticketId: string } | null;
  private _available: boolean;
  private _reason: string | null;

  constructor(opts: { available?: boolean; reason?: string | null; ticketId?: string | null } = {}) {
    this._available = opts.available ?? true;
    this._reason = opts.reason ?? null;
    this._manager = opts.ticketId === null ? null : { ticketId: opts.ticketId ?? 't_123' };
  }

  isAvailable(): boolean {
    return this._available;
  }

  getUnavailableReason(): string | null {
    return this._reason;
  }

  async sendMessage(): Promise<{ ticket_id: string } | null> {
    if (!this._manager) return null;
    return { ticket_id: this._manager.ticketId };
  }
}

describe('sendBrowserSupportMessage (PostHog Conversations receiver binding)', () => {
  afterEach(() => {
    __setPostHogForTests(null);
  });

  it('preserves `this` binding on conversations and returns ticketId on success', async () => {
    __setPostHogForTests({ conversations: new MockConversations({ ticketId: 't_123' }) });
    const res = await sendBrowserSupportMessage({
      message: 'Help message',
      userTraits: { name: 'Moneeke', email: 'moneeke@kingdomkids.academy' },
      newTicket: true,
    });
    expect(res).toEqual({ ok: true, ticketId: 't_123' });
  });

  it('returns no_ticket_returned when sendMessage resolves null', async () => {
    __setPostHogForTests({ conversations: new MockConversations({ ticketId: null }) });
    const res = await sendBrowserSupportMessage({
      message: 'Help message',
      userTraits: { email: 'moneeke@kingdomkids.academy' },
    });
    expect(res).toEqual({ ok: false, reason: 'no_ticket_returned' });
  });

  it('returns getUnavailableReason when conversations.isAvailable() is false', async () => {
    __setPostHogForTests({
      conversations: new MockConversations({ available: false, reason: 'disabled_in_project' }),
    });
    const res = await sendBrowserSupportMessage({
      message: 'Help message',
      userTraits: {},
    });
    expect(res).toEqual({ ok: false, reason: 'disabled_in_project' });
  });
});
