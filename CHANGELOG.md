# Changelog

All notable changes to Sunlark will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [0.2.0] - 2026-12-06

### Added
- **Multistate Compliance Configuration Framework:** Declarative, Zod-validated state compliance packs (`src/lib/compliance/`) supporting Ohio (`ohio_dcy`), Pennsylvania (`pennsylvania_dhs`), Texas (`texas_hhsc`), and a configurable US baseline (`generic_us`).
- **Jurisdiction Selection During Onboarding:** New centers can choose their state compliance pack, 2-letter state code, and center timezone during signup setup (`/onboarding`).
- **Center Compliance & Custom Ratio Overrides in Settings:** Directors can switch state presets and customize per-classroom staff-to-child ratios and maximum group sizes directly in `/settings` (with one-click reset to state preset defaults).
- **Contributor State-Pack Guide:** Added [`docs/adding-a-state.md`](./docs/adding-a-state.md) documenting the 3-step workflow for contributing new state licensing packs.

### Changed
- **Dynamic Operations & Inspection Readiness:** Live classroom ratio boards, safety drill schedules, licensing citations, form badges, workforce registry/background-check labels, and subsidy portal links across `/dashboard`, `/attendance`, `/emergency-binder`, `/staff`, `/enrollment`, `/enroll/[slug]`, `/apply/[slug]`, and `/kiosk/` now resolve from the center's active compliance pack and custom overrides while keeping Ohio defaults unchanged.
- **State-Aware Subsidy & Quality Checks:** Ohio KinderConnect CSV tools and quality rating program checks (SUTQ, Keystone STARS, Texas Rising Star) automatically adapt or hide when not applicable to the selected state pack.
