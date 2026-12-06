/// <reference types="astro/client" />

type Runtime = import('@astrojs/cloudflare').Runtime<Env>;
type OrgRow = typeof import('@/db/schema').organization.$inferSelect;
type TenantSettingsRow = typeof import('@/db/schema').tenantSettings.$inferSelect;

declare namespace App {
  interface Locals extends Runtime {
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
