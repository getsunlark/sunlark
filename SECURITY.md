# Security Policy

Sunlark stores sensitive childcare operational records, emergency contacts, immunization statuses, custody/restricted-pickup notices, and family billing data. We take child-safety and data-isolation vulnerabilities seriously.

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, pull requests, or discussions.**

Instead, email **`security@getsunlark.com`** with:

- A clear description of the vulnerability and affected route, file, or component
- Step-by-step reproduction instructions or a minimal proof of concept
- Potential impact (for example: cross-tenant data access, kiosk privilege escalation, unauthenticated file read, XSS, or encryption flaw)

We aim to acknowledge reports within **48 hours** and provide an initial assessment and remediation timeline within **5 business days**.

## Security Architecture Highlights

- **Multi-Tenant Isolation:** Operational tables are strictly scoped by `organization_id` derived from the authenticated Better Auth session or paired kiosk device record.
- **Zero-Trust Front-Desk Kiosk (`/kiosk/`):** Paired via a one-time 8-character code exchanged for an `HttpOnly; SameSite=Strict` SHA-256-backed device cookie (`kk_kiosk_device`). Kiosk sessions never hold Better Auth user sessions and are blocked from director dashboards, billing, and books.
- **Encrypted Document & Evidence Vault:** Sensitive files and compliance evidence photos stored in Cloudflare R2 (`DOCS_BUCKET`) are encrypted at rest with AES-256-GCM (`DOCUMENT_ENCRYPTION_KEY`) using random 12-byte IVs and magic-byte image validation.
- **Passwordless Parent Access:** Supports SMS OTP and SafeLinks-safe 2-step email magic links (`GET` confirmation page followed by single-use `POST` token consumption).

## Supported Versions

Security patches are applied directly to the `main` branch and deployed continuously to Managed Cloud (`https://getsunlark.com`). Self-hosters should track `main` or tagged releases and run `bun run db:migrate:remote` before deploying updates.
