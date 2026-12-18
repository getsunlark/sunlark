import { z } from 'zod';

export const SupportSeveritySchema = z.enum(['low', 'medium', 'high', 'critical']);
export type SupportSeverity = z.infer<typeof SupportSeveritySchema>;

export const SupportTicketSchema = z.object({
  title: z.string().trim().min(1, 'Subject is required').max(200),
  description: z.string().trim().min(10, 'Please include at least 10 characters').max(2000),
  severity: SupportSeveritySchema.default('medium'),
  currentPage: z.string().trim().max(300).optional(),
  pageUrl: z.string().trim().max(1000).optional(),
  sessionReplayUrl: z.string().trim().max(500).optional(),
  recentErrors: z.array(z.string().max(300)).max(5).optional(),
});

export type SupportTicketInput = z.infer<typeof SupportTicketSchema>;

const SENSITIVE_KEY_PATTERN = /password|secret|token|key|auth|credit_card|ssn|bank|account|cookie|pin/i;
const JWT_PATTERN = /^eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;

/**
 * Validate a PostHog session replay URL against an explicit numeric project ID.
 * Rejects spoofed domains, wrong projects, non-UUID IDs, and CR/LF injection.
 */
export function isValidSessionReplayUrl(value: unknown, projectId: string | undefined): value is string {
  if (typeof value !== 'string' || !value) return false;
  if (/[\r\n]/.test(value)) return false;
  const trimmedProject = projectId?.trim();
  if (!trimmedProject || !/^\d+$/.test(trimmedProject)) return false;
  const pattern = new RegExp(
    `^https://(us|eu)\\.posthog\\.com/project/${trimmedProject}/replay/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`,
    'i'
  );
  return pattern.test(value.trim());
}

function sanitizeValue(value: unknown, depth: number): unknown {
  if (depth > 4) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    if (JWT_PATTERN.test(value.trim())) return '[REDACTED]';
    return value.length > 500 ? `${value.slice(0, 500)}…` : value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    return sanitizeSupportContext(value as Record<string, unknown>, depth + 1);
  }
  return String(value);
}

/**
 * Redact sensitive keys and JWT-shaped strings before storing or emailing support metadata.
 */
export function sanitizeSupportContext(context: Record<string, unknown>, depth = 0): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(context)) {
    if (SENSITIVE_KEY_PATTERN.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = sanitizeValue(v, depth);
    }
  }
  return out;
}

export function formatSupportMessage(input: {
  title: string;
  severity: string;
  description: string;
  currentPage?: string;
  pageUrl?: string;
  orgName?: string;
  memberRole?: string;
  sessionReplayUrl?: string;
  recentErrors?: string[];
}): string {
  const lines = [
    `**${input.title}**`,
    `Severity: ${input.severity.toUpperCase()}`,
    input.orgName ? `Center: ${input.orgName}` : null,
    input.memberRole ? `Role: ${input.memberRole}` : null,
    input.currentPage ? `Page: ${input.currentPage}` : null,
    input.pageUrl ? `URL: ${input.pageUrl}` : null,
    '',
    input.description.trim(),
  ].filter((part): part is string => part !== null);

  if (input.sessionReplayUrl) {
    lines.push('', `Session Replay: ${input.sessionReplayUrl}`);
  }

  if (input.recentErrors && input.recentErrors.length > 0) {
    lines.push('', 'Recent Browser Errors:', ...input.recentErrors.slice(0, 5).map((e) => `- ${e}`));
  }

  return lines.join('\n');
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
