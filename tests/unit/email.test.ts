import { describe, expect, it, mock } from 'bun:test';
import { sendTransactionalEmail } from '@/lib/email';

describe('Transactional email helper (Cloudflare Email Service primary)', () => {
  it('sends via native Cloudflare EMAIL binding with Sunlark defaults and replyTo', async () => {
    const sendMock = mock().mockResolvedValue({ messageId: 'cf-msg-123' });
    const env = {
      EMAIL: { send: sendMock },
      EMAIL_FROM: 'notices@getsunlark.com',
      EMAIL_FROM_NAME: 'Sunlark',
    } as unknown as Env;

    const result = await sendTransactionalEmail(env, {
      to: 'parent@example.com',
      replyTo: 'director@center.example.com',
      subject: 'Sign in to Sunlark',
      html: '<p>Tap to sign in.</p>',
      text: 'Tap to sign in.',
    });

    expect(result).toEqual({
      sent: true,
      provider: 'cloudflare',
      messageId: 'cf-msg-123',
    });
    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(sendMock).toHaveBeenCalledWith({
      to: 'parent@example.com',
      from: { email: 'notices@getsunlark.com', name: 'Sunlark' },
      replyTo: 'director@center.example.com',
      subject: 'Sign in to Sunlark',
      html: '<p>Tap to sign in.</p>',
      text: 'Tap to sign in.',
    });
  });

  it('prefers Cloudflare EMAIL binding even when RESEND_API_KEY is present and surfaces error codes cleanly', async () => {
    const cfError = Object.assign(new Error('Domain not verified'), { code: 'ERR_DOMAIN_NOT_VERIFIED' });
    const sendMock = mock().mockRejectedValue(cfError);
    const env = {
      EMAIL: { send: sendMock },
      RESEND_API_KEY: 're_unused_fallback',
    } as unknown as Env;

    const result = await sendTransactionalEmail(env, {
      to: 'parent@example.com',
      subject: 'Test',
      html: '<p>Hi</p>',
      text: 'Hi',
    });

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      sent: false,
      provider: 'cloudflare',
      skippedReason: 'ERR_DOMAIN_NOT_VERIFIED',
    });
  });

  it('returns clean skipped result when no email binding or fallback key is configured', async () => {
    const env = {} as Env;
    const result = await sendTransactionalEmail(env, {
      to: 'parent@example.com',
      subject: 'Test',
      html: '<p>Hi</p>',
      text: 'Hi',
    });

    expect(result).toEqual({
      sent: false,
      skippedReason: 'No email binding configured',
    });
  });
});
