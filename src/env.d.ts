/// <reference types="astro/client" />

type OrgRow = typeof import('@/db/schema').organization.$inferSelect;
type TenantSettingsRow = typeof import('@/db/schema').tenantSettings.$inferSelect;

interface Env {
  POSTHOG_KEY?: string;
  POSTHOG_HOST?: string;
  POSTHOG_PROJECT_ID?: string;
  SUPPORT_EMAIL?: string;
}

declare module 'cloudflare:workers' {
  export const env: Env;
}

declare namespace App {
  interface Locals {
    env?: Env;
    runtime?: { env?: Env };
    user: {
      id: string;
      name: string;
      email: string;
      image?: string | null;
    } | null;
    session: {
      id: string;
      userId: string;
      activeOrganizationId?: string | null;
    } | null;
    organization: OrgRow | null;
    memberRole: string | null;
    tenantSettings: TenantSettingsRow | null;
    memberships: Array<{ memberId: string; role: string; org: OrgRow }>;
  }
}
