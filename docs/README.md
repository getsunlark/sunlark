# Sunlark — Stakeholder Documentation & Tutorial Library

Welcome to the complete operations manual for **Sunlark**. Choose your role below for step-by-step guides and video walkthroughs.

| Stakeholder Role | Written Guide | Tutorial Videos (`tutorials/`) |
| :--- | :--- | :--- |
| **Center Director / Administrator** | [director-guide.md](./director-guide.md) | `04-director-dashboard-enrollment.mp4`, `05-director-attendance-kinderconnect.mp4`, `06-director-billing-receipts-books.mp4`, `07-director-staff-compliance-kiosk.mp4` |
| **Employee / Teacher** | [employee-guide.md](./employee-guide.md) | `08-employee-staff-timeclock.mp4` |
| **Parent / Family** | [parent-guide.md](./parent-guide.md) | `01-parent-online-enrollment.mp4`, `02-front-desk-kiosk-checkin.mp4`, `03-parent-portal-pwa.mp4` |
| **Owner, CPA & State Licensing Inspector** | [owner-cpa-inspector-guide.md](./owner-cpa-inspector-guide.md) | `06-director-billing-receipts-books.mp4`, `07-director-staff-compliance-kiosk.mp4` |

## Platform Security Model at a Glance
* **Multi-Tenant Isolation:** Every daycare center operates in its own isolated organization (`organization_id`) with its own Chart of Accounts, tuition schedule, staff files, and paired tablets.
* **Parent & Admin Portal PWA (`/`):** Protected by Better Auth email/password sessions with role-based access (`owner`, `admin`, `staff`, `parent`). Parents can only view their own linked family and Form 2441 tax receipts.
* **Front Desk Kiosk PWA (`/kiosk/`):** Separate installable tablet app bound via a revocable one-time pairing code (`HttpOnly; SameSite=Strict` device token). It holds **no** admin session and can never access dashboards, billing, or books.

## Developer & Contributor Guides
* **[Adding a State Compliance Pack](./adding-a-state.md):** Three-step guide to authoring, registering, and testing new state licensing presets under `src/lib/compliance/`.
