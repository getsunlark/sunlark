import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendTransactionalEmail } from '@/lib/email';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Transactional email helper (Cloudflare Email Service primary)', () => {
  it('sends via native Cloudflare EMAIL binding with Sunlark defaults and replyTo', async () => {
    const sendMock = vi.fn().mockResolvedValue({ messageId: 'cf-msg-123' });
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

  it('surfaces Cloudflare EMAIL error codes cleanly when RESEND_API_KEY is unset', async () => {
    const cfError = Object.assign(new Error('Domain not verified'), { code: 'ERR_DOMAIN_NOT_VERIFIED' });
    const sendMock = vi.fn().mockRejectedValue(cfError);
    const env = {
      EMAIL: { send: sendMock },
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

  it('falls back to Resend when env.EMAIL.send() fails and RESEND_API_KEY is configured', async () => {
    const cfError = Object.assign(new Error('Sending not permitted on Free plan'), { code: 'ERR_PLAN_REQUIRED' });
    const sendMock = vi.fn().mockRejectedValue(cfError);
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ id: 're_msg_456' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const env = {
      EMAIL: { send: sendMock },
      RESEND_API_KEY: 're_test_fallback_key',
      EMAIL_FROM: 'notices@center.example.com',
      EMAIL_FROM_NAME: 'Little Oaks',
    } as unknown as Env;

    const result = await sendTransactionalEmail(env, {
      to: 'parent@example.com',
      replyTo: 'director@center.example.com',
      subject: 'Tuition Receipt',
      html: '<p>Thank you.</p>',
      text: 'Thank you.',
    });

    expect(sendMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://api.resend.com/emails',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer re_test_fallback_key',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: 'Little Oaks <notices@center.example.com>',
          to: ['parent@example.com'],
          reply_to: 'director@center.example.com',
          subject: 'Tuition Receipt',
          html: '<p>Thank you.</p>',
          text: 'Thank you.',
        }),
      })
    );
    expect(result).toEqual({
      sent: true,
      provider: 'resend',
      messageId: 're_msg_456',
    });
  });

  it('returns Resend HTTP error reason if both Cloudflare EMAIL and Resend fallback fail', async () => {
    const sendMock = vi.fn().mockRejectedValue(new Error('send failed'));
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response('upstream error', { status: 502 })
    );
    const env = {
      EMAIL: { send: sendMock },
      RESEND_API_KEY: 're_test_fallback_key',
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
      provider: 'resend',
      skippedReason: 'http_502',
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
