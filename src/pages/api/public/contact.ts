import type { APIRoute } from 'astro';
import { z } from 'zod';
import { sendTransactionalEmail } from '@/lib/email';

const ContactSchema = z.object({
  name: z.string().trim().min(2, 'Please enter your name.').max(120),
  email: z.string().trim().email('Please enter a valid email address.').max(254),
  centerName: z.string().trim().max(160).optional().default(''),
  topic: z.enum([
    'Center Onboarding',
    'Technical Support',
    'Billing & Plans',
    'Self-Hosting & Open Source',
    'Privacy & Data',
    'General Inquiry',
  ]),
  message: z.string().trim().min(10, 'Please share a few more details (at least 10 characters).').max(4000),
  website: z.string().optional().default(''),
});

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export const POST: APIRoute = async ({ request, locals }) => {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return Response.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  const parsed = ContactSchema.safeParse(rawBody);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0]?.message || 'Please check the form fields and try again.';
    return Response.json({ error: firstIssue }, { status: 400 });
  }

  const data = parsed.data;

  // Quietly succeed for honeypot spam submissions
  if (data.website && data.website.trim().length > 0) {
    return Response.json({
      ok: true,
      delivered: false,
      message: 'Thank you. Your message has been received.',
    });
  }

  const envMap = locals.runtime.env as unknown as Record<string, string | undefined>;
  const supportEmail = envMap.SUPPORT_EMAIL?.trim() || envMap.EMAIL_FROM?.trim() || 'security@getsunlark.com';

  const subject = `[Sunlark Contact] ${data.topic} — ${data.name}`;
  const text = [
    `Topic: ${data.topic}`,
    `Name: ${data.name}`,
    `Email: ${data.email}`,
    data.centerName ? `Center: ${data.centerName}` : null,
    '',
    data.message,
  ]
    .filter((line): line is string => line !== null)
    .join('\n');

  const html = [
    `<p><strong>Topic:</strong> ${escapeHtml(data.topic)}</p>`,
    `<p><strong>Name:</strong> ${escapeHtml(data.name)}</p>`,
    `<p><strong>Email:</strong> ${escapeHtml(data.email)}</p>`,
    data.centerName ? `<p><strong>Center:</strong> ${escapeHtml(data.centerName)}</p>` : '',
    '<hr />',
    `<p style="white-space: pre-wrap;">${escapeHtml(data.message)}</p>`,
  ].join('');

  const result = await sendTransactionalEmail(locals.runtime.env, {
    to: supportEmail,
    replyTo: data.email,
    subject,
    html,
    text,
    fromName: 'Sunlark Website Contact',
  });

  return Response.json({
    ok: true,
    delivered: result.sent,
    message: 'Thanks for reaching out. Our team has received your message and will reply by email.',
  });
};
