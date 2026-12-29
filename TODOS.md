# Deferred SaaS Roadmap (`TODOS.md`)

Collected by `/autoplan` (CEO, Design, and Eng reviews).

- [ ] **Additional State Compliance Packs (CA, FL, NY):** Expand beyond the built-in OH, PA, TX, and Generic US packs with state-verified ratio tables, licensing forms, and subsidy exports.
- [ ] **Native iOS & Android Parent Portal Wrapper (Capacitor / Expo):** Ship native App Store / Play Store app with native push notifications once 15–20 paying centers fund developer maintenance.
- [ ] **D1 Database-per-Tenant Sharding:** Migrate from shared D1 + `ScopedDb` to isolated D1 database per childcare center when scaling past 15–20 active centers.
- [ ] **Partner / CPA / Licensing Consultant Referral Portal:** Add read-only CPA accountant seat and recurring referral tracking for Ohio licensing consultants.
- [ ] **Direct Ohio KinderBridge API Push:** Enable automated attendance push once DCY approves vendor API credentials (CSV bridge remains live).
- [ ] **Direct-to-R2 Presigned Uploads:** Replace Worker-buffered document encryption for files >10 MiB if centers request large video/scan uploads.

## Deferred Tier 2 OSS Governance Triggers

Enable these heavier governance controls only when real contributor volume crosses their trigger thresholds (keeps Tier 1 lean until needed):

- [ ] **`VOUCHED.td` Contributor Vouching:** Enable once spam/low-effort PR volume reaches **>= 5 spam PRs/mo**.
- [ ] **`.agents/evals/` Deterministic Agent Evals:** Add agent skill regression evals once **>= 2 broken external AI-assisted PRs or state packs** occur.
- [ ] **`.github/CODEOWNERS`:** Add path-based code ownership once there are **>= 2 active human maintainers**.
- [ ] **GitHub Discussions + `blank_issues_enabled: false` + `actions/labeler`:** Enable Discussions (Q&A / state requests), tighten blank issues, and add auto-labeling once issue/PR volume reaches **>= 10/mo**.
