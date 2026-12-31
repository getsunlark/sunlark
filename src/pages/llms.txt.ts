import type { APIRoute } from 'astro';

export const GET: APIRoute = ({ url }) => {
  const origin = url.origin;
  const body = [
    '# Sunlark',
    '',
    '> Childcare operations and family app built specifically for independent licensed Ohio childcare centers and Type A & Type B Ohio home daycares.',
    '',
    '## Scope',
    '- Built for Ohio DCY & PFCC workflows: live OAC 5180:2-12 staff-to-child ratios (Infants 1:5, Toddlers 1:7, Preschool 1:12, School-Age 1:18), DCY 01234 enrollment fields, DCY 01299 incident reports, PFCC 0-hour copay waivers, KinderConnect CSV auditing, IRS Form 2441 receipts, and one-click Emergency Grab-and-Go Binders.',
    '- Not built for centers outside Ohio looking for another state’s licensing forms, or multi-state franchise chains.',
    '',
    '## Pricing (Flat Monthly, Zero Per-Child Fees)',
    '- **14-day free trial:** No credit card required upfront. Set up in about 5 minutes.',
    '- **Home Starter:** $29/month (up to 12 active enrolled children). Built for Type A & Type B Ohio home daycares and startup programs. Renews at $29/month after the 14-day trial; cancel anytime.',
    '- **Licensed Center Core:** $79/month or $790/year (save $158). Unlimited enrolled children and staff. Adds PFCC 0-hour copay waivers, KinderConnect CSV auditing, double-entry accounting ledger, online employment applications, staff CPR/BCI/FBI compliance alerts, multi-classroom ratio board, and unlimited kiosk tablets.',
    '- **Optional add-ons:** Dedicated SMS ($29/mo, Email Magic Link is always free), Encrypted Document Vault ($9/mo for 10 GB AES-256-GCM R2 storage), Online Tuition Autopay ($0/mo on Stripe Connect Standard with pass-through processing fees).',
    '',
    '## Compliance-Safe Guarantee',
    '- Your safety records are never locked and 12-month archive export (JSON/CSV) is always available. Even during a billing grace period or after cancellation, Front-Desk Kiosk Check-In/Out, Live Classroom Ratios, and the Emergency Grab-and-Go Binder stay active.',
    '- Centers own 100% of their family, attendance, photo, and accounting data. Sunlark never sells family data, never shows ads, and never uses children’s records or classroom photos to train AI models.',
    '',
    '## Key Pages',
    `- [Home](${origin}/): Overview, live OAC 5180:2-12 ratio preview, flat pricing, FAQ, and 14-day free trial signup.`,
    `- [Sunlark vs brightwheel](${origin}/vs/brightwheel): Flat $29/$79 public pricing and Ohio DCY/PFCC depth vs brightwheel quote-gated pricing.`,
    `- [Sunlark vs Procare](${origin}/vs/procare): Self-serve trial and flat public pricing vs Procare sales-gated quotes for Ohio centers.`,
    `- [Help & Video Guides](${origin}/docs): 8 plain-English narrated video guides for directors, teachers, and parents.`,
    `- [Privacy Policy](${origin}/privacy): Plain-English privacy terms, opt-in Media Waivers, AES-256-GCM vault encryption, and 12-month archive export.`,
    `- [Terms of Service](${origin}/terms): Plain-English terms, 14-day free trial, and Compliance-Safe Grace Period.`,
    '',
  ].join('\n');

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Cache-Control': 'public, max-age=3600',
    },
  });
};
