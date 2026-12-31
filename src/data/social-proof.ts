export interface UsageAvatar {
  /** Path under public/, e.g. '/assets/proof/director-1.jpg' */
  src: string;
  /** Accessible description, e.g. 'Ohio center director' */
  alt: string;
}

export interface UsageProofData {
  enabled: boolean;
  /** Honest current count, e.g. 'Serving 4 Ohio family childcare homes and centers' */
  headline: string;
  /** Optional supporting line under the headline */
  sublabel?: string;
  /** 8–12 real signup avatars (with permission) */
  avatars: UsageAvatar[];
}

export interface TestimonialItem {
  /** One-line quote with a specific outcome, e.g. 'Passed our unannounced DCY visit with the binder printed in one click.' */
  quote: string;
  /** First name (or full name with permission) */
  authorName: string;
  /** Role or center type, e.g. 'Director, Licensed Center' or 'Type B Home Provider' */
  roleOrCenterType: string;
  /** City/state, e.g. 'Columbus, OH' */
  location: string;
  /** Optional short outcome pill */
  outcomeTag?: string;
  /** Optional permitted photo under public/assets/proof/ */
  avatarUrl?: string;
  avatarAlt?: string;
}

export interface FounderProfile {
  enabled: boolean;
  name: string;
  role: string;
  location: string;
  /** Path under public/, e.g. '/assets/founder.jpg' */
  photoUrl: string;
  photoAlt: string;
  /** One-paragraph story: why I built Sunlark for Ohio operators */
  story: string;
  /** LinkedIn or X profile URL */
  profileUrl: string;
  /** Link label, e.g. 'LinkedIn' or 'Follow on X' */
  profileLabel: string;
  /** Optional public contact email */
  contactEmail?: string;
}

export interface ThirdPartyProofItem {
  /** Platform or publication name, e.g. 'Capterra', 'G2', 'Product Hunt', or newsletter name */
  source: string;
  /** Concise verified claim, e.g. '5.0 rating from 4 Ohio centers' */
  summary: string;
  /** Date string, e.g. 'Jan 2027' */
  dateLabel: string;
  /** Optional external link to verify */
  href?: string;
}

/**
 * TODO(owner) — Audit D3.1 (Quick Win #2):
 * Add your true current number of Ohio centers or enrolled children plus 8–12 real
 * signup avatars (with permission) stored in `public/assets/proof/`.
 * Example headline: "Serving X Ohio family childcare homes and centers"
 * Flip `enabled` to `true` once populated. Nothing renders while `enabled` is `false`.
 */
export const USAGE_PROOF: UsageProofData = {
  enabled: false,
  headline: '',
  sublabel: '',
  avatars: [],
};

/**
 * TODO(owner) — Audit D3.2 (Quick Win #1):
 * Collect 3–6 one-line quotes from paying Ohio centers and Type A / Type B home providers
 * with first name, role or center type, and a specific outcome (e.g., "passed our
 * unannounced DCY visit with the binder printed in one click"). Add permitted photos
 * under `public/assets/proof/`. Nothing renders while this array is empty.
 */
export const TESTIMONIALS: TestimonialItem[] = [];

/**
 * TODO(owner) — Audit D3.3 (Quick Win #3):
 * Add your photo (e.g. `public/assets/founder.jpg`), name, one-paragraph "why I built
 * Sunlark for Ohio operators", and your LinkedIn or X profile URL. Repeat attribution
 * renders automatically in the homepage footer once `enabled` is `true`.
 */
export const FOUNDER_PROFILE: FounderProfile = {
  enabled: false,
  name: '',
  role: '',
  location: '',
  photoUrl: '',
  photoAlt: '',
  story: '',
  profileUrl: '',
  profileLabel: '',
  contactEmail: '',
};

/**
 * TODO(owner) — Audit D3.5 (Do This Quarter #1):
 * Populate once real outside validation lands: a Capterra or G2 listing with your first
 * handful of reviews, a Product Hunt badge, or a dated mention in an ECE newsletter or
 * subreddit thread you can link. Nothing renders while this array is empty.
 */
export const THIRD_PARTY_PROOF: ThirdPartyProofItem[] = [];
