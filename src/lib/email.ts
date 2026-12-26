/**
 * Transactional Email Helper (Cloudflare Email Service primary + optional Resend fallback)
 *
 * - Primary: Native Cloudflare Email Service (`send_email` binding `EMAIL`), verified on
 *   `getsunlark.com` (zero external API keys).
 * - Optional fallback: If `env.EMAIL` is absent OR `env.EMAIL.send()` fails (for example,
 *   on Cloudflare Free plan or before a sending domain is verified) and `RESEND_API_KEY`
 *   is configured, falls back to the Resend REST API.
 * - Replies route to the center's human inbox (via `replyTo`).
 */
import { fetchWithTimeout } from '@/lib/http';

export interface TransactionalEmailInput {
  to: string;
  replyTo?: string;
  subject: string;
  html: string;
  text: string;
  fromName?: string;
}

export async function sendTransactionalEmail(
  env: Env,
  input: TransactionalEmailInput
): Promise<{ sent: boolean; provider?: 'resend' | 'cloudflare'; messageId?: string; skippedReason?: string }> {
  const envMap = env as unknown as Record<string, string | undefined>;
  const fromEmail = envMap.EMAIL_FROM || 'notices@getsunlark.com';
  const fromName = input.fromName || envMap.EMAIL_FROM_NAME || 'Sunlark';

  const resendKey = envMap.RESEND_API_KEY;

  // 1. Primary: Native Cloudflare Email Service (`send_email` binding `EMAIL`)
  if (env.EMAIL && typeof env.EMAIL.send === 'function') {
    try {
      const res = await env.EMAIL.send({
        to: input.to,
        from: { email: fromEmail, name: fromName },
        ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        subject: input.subject,
        html: input.html,
        text: input.text,
      });
      return { sent: true, provider: 'cloudflare', messageId: res?.messageId };
    } catch (err) {
      const code = (err as { code?: string })?.code;
      console.warn('[Cloudflare Email Service] Send failed:', code ?? '', err);
      if (!resendKey) {
        return {
          sent: false,
          provider: 'cloudflare',
          skippedReason: code || (err instanceof Error ? err.message : 'send_failed'),
        };
      }
      console.warn('[Email Fallback] Falling back to Resend API.');
    }
  }

  // 2. Optional fallback: Resend REST API if `EMAIL` binding is unavailable or failed
  if (resendKey) {
    try {
      const res = await fetchWithTimeout(
        'https://api.resend.com/emails',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${resendKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: `${fromName} <${fromEmail}>`,
            to: [input.to],
            ...(input.replyTo ? { reply_to: input.replyTo } : {}),
            subject: input.subject,
            html: input.html,
            text: input.text,
          }),
        },
        15_000
      );
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        console.warn('[Resend Email] Send failed:', res.status, errText);
        return { sent: false, provider: 'resend', skippedReason: `http_${res.status}` };
      }
      const data = (await res.json().catch(() => ({}))) as { id?: string };
      return { sent: true, provider: 'resend', messageId: data.id };
    } catch (err) {
      console.warn('[Resend Email] Non-fatal error:', err);
      return { sent: false, provider: 'resend', skippedReason: err instanceof Error ? err.message : 'send_failed' };
    }
  }

  return { sent: false, skippedReason: 'No email binding configured' };
}
