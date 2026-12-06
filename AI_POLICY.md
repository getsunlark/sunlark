# AI & Contribution Policy

**AI is welcome here — and there are humans here.**

Sunlark builds open-source software for real childcare centers, teachers, and families. We welcome contributions authored with AI coding assistants (Claude, Codex, Copilot, Cursor, Gemini, etc.) as well as hand-written contributions, provided a thoughtful human stands behind every change.

---

## 1. Human-in-the-Loop Accountability

- **Understand every line you submit:** You are responsible for every line in your pull request—how it works, its edge cases, and its security and compliance impact. Do not submit code you cannot read, verify, and explain.
- **Explain changes in your own words:** Write PR descriptions and review replies yourself. Do not paste unedited LLM-generated responses into PR threads or issue comments.
  - **Non-native English speakers are warmly welcome:** If English is not your primary language, you are explicitly welcome to use AI translation! Please put the AI-translated English in a `>` blockquote alongside your original-language text so maintainers and community members can understand you accurately.
- **Zero uninvited autonomous bot PRs:** Automated/unattended bot pull requests (drive-by refactor bots, unsolicited dependency/typo bots, or unreviewed agent loops) will be closed without review.
- **Discuss major changes first:** Before coding large architectural changes, new database tables, or cross-cutting refactors, open a GitHub issue to align on the design.

---

## 2. Conditional AI Disclosure

In your PR description, keep disclosure lightweight and practical:

- If AI materially assisted with implementation or you touched compliance rules, briefly note the tool used and the scope (for example: *"Assisted by Claude Code for unit test scaffolding; ratios manually verified against OAC"*).
- No rigid percentage guesses, line-count estimates, or PR-count caps are required.

---

## 3. Childcare Statutory Accuracy Rule

Childcare licensing ratios, group sizes, emergency drills, immunization windows, and background checks directly affect child safety and center licensing.

- **Zero unverified AI-generated rules:** Never submit AI-hallucinated or memory-recalled state licensing numbers, statute citations, or form names.
- **Primary `.gov` sources required:** Every state compliance pack PR **must** cite official `.gov` (or official state administrative code) `https://` URLs in `provenance.sourceUrls` inside `src/lib/compliance/packs/*.ts`, set `provenance.lastReviewedAt`, and default new community packs to `status: 'experimental'`.
- **Informational baseline, not legal advice:** All state compliance packs and readiness checks are provided as an **informational baseline, not legal advice**. Center directors must verify current requirements with their state licensing agency.

---

## 4. Licensing & Security

- By submitting a PR (with or without AI assistance), you confirm you have the right to contribute the code under Sunlark's **AGPL-3.0** license (see [CONTRIBUTING.md](./CONTRIBUTING.md)).
- Never paste real child, family, staff, or center PII—or live credentials—into prompts, PRs, screenshots, or test fixtures. Report security bugs privately via [SECURITY.md](./SECURITY.md).
