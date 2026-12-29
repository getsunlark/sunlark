# Center Director / Administrator Operations Guide

**Primary User:** Center Administrator (e.g., Hannah Reed)  
**Portal URL:** `/` (sign in at `/login`)

---

## 1. Daily Command Dashboard (`/`)
Open the Dashboard each morning to monitor real-time safety and finances:
* **Live Capacity Bar:** Tracks signed-in scholars against your licensed capacity (e.g., `49`). The front-desk kiosk automatically blocks check-ins if capacity is reached.
* **Live Ohio Staff-to-Child Ratios (OAC 5180:2-12-18):** Shows scholars signed in vs. staff clocked in per classroom (`Infants 1:5`, `Toddlers 1:7`, `Preschool 1:12`, `School-Age 1:18`). Any classroom short on staff flashes **NEED STAFF**.
* **Pending Enrollment Banner:** Appears whenever a family submits an online application via `/enroll/[slug]`.
* **Compliance & Policy Alerts:** Automatically surfaces 30-day immunization deadlines, CPR/First Aid renewals expiring within 45 days, and 60+ minute late-pickup strikes.

---

## 2. Enrollment & Signed Attendance Agreements (`/enrollment`)
* **Public Online Intake (`/enroll/[slug]`):** Share this link on your website or Open House flyers. Submissions land in **Pending Online Enrollment Applications** for your review. Click **Approve & Activate Enrollment** to activate the family, assign their kiosk PIN, and countersign their schedule.
* **Direct Admin Enrollment:** Enroll walk-in families directly using the DCY 01234 form on `/enrollment`, capturing Private Pay vs. Ohio PFCC details (`Case #`, `KinderConnect ID`, weekly copayment), nonparent emergency contacts, allergies, and initial weekly attendance hours.
* **Immunization 30-Day Window:** Click **Mark Complete** on a scholar's badge once immunization records or lawful exemptions are verified on file.
* **Versioned Replacement Schedules:** Per policy, any schedule change requires a newly signed agreement. Expand **Issue Replacement Signed Attendance Agreement** on any scholar card to set the new effective date, times, and parent signature—this archives the prior agreement automatically.

---

## 3. Attendance, Ohio KinderConnect & DCY 01299 Incidents (`/attendance`)
* **Manager Scholar Hours Logging & Corrections (`#manual-attendance`):** Site managers (`owner`/`admin`) can check scholars in right now or log/edit/delete attendance hours when a parent forgets to use the front-desk kiosk or their PIN, with full audit tracking (`source = manual`, `Logged by` / `Edited by`). Entries immediately update live classroom ratios, late-pickup policy checks, and weekly/drop-in billing.
* **Minute-Level Register:** Displays every sign-in and sign-out from both the Front Desk Kiosk and Ohio KinderConnect, flagging late pickups (`$50` fee) and 60+ minute strikes (`1/2` = written warning, `2/2` = disenrollment review).
* **Ohio KinderConnect CSV Import (Zero Double-Entry):**
  1. PFCC voucher parents sign in/out on Ohio's free **KinderSign** tablet or **KinderSmart** QR.
  2. Export the weekly attendance CSV from [Ohio KinderConnect](https://www.ohiocctap.com/KinderConnect/NonActivityPages/Login.aspx?wsid=0).
  3. Upload or paste the CSV on `/attendance` and click **Import & Audit Attendance**. The ERP matches scholars by KinderConnect ID or Full Name, skips duplicates, audits late pickups against signed schedules, and feeds PFCC copay waiver logic.
* **DCY 01299 Incident & Warning Log:** Record injuries, illness separations, written late-pickup warnings, or disenrollment notices with parent notification timestamps and serious-incident DCY reporting flags.

---

## 4. Weekly Billing, Payments & Official Receipts (`/billing`)
* **School-Age Break & Summer Rates:** Set your default School-Age Break weekly rate (default `$300/wk` vs. `$275/wk` school-year) under **Settings → Weekly Tuition Rates**, then add named break date ranges (Summer, Winter, Spring) in **School-Age Break & Summer Calendar** on `/billing` (each break can optionally override the weekly rate).
* **One-Click Weekly Billing Run:** Select the Monday–Saturday period and due date, verify the live School-Age Rate preview, and click **Run Weekly Billing**:
  * **Private Pay:** Bills your center's configured weekly tuition (`$425 / $375 / $325 / $275` default) plus any unbilled `$50` late-pickup fees. When **3 or more weekdays (Mon–Fri)** of the billing period fall inside a scheduled break, School-Age scholars automatically switch to the break rate (or use the **School-Age Rate** dropdown to force Break or Regular for that run).
  * **Ohio PFCC:** Bills the county-assigned weekly copayment and **automatically waives the weekly copayment** on weeks with 0 attendance hours (only absent/PD days) per **Ohio OAC 5180:6-1-09**. Never balance-bills the private-vs-state gap.
  * Automatically posts balanced double-entry journal entries (`Debit AR / Credit Revenue`).
* **Recording Payments & Issuing Receipts:** Select an open invoice, enter amount & method (`Zelle`, `Cash`, `Check`, `Card`, `ACH`, `Ohio PFCC State EFT`), and click **Log Payment & Generate Receipt**. Click **Print PDF ↗** to open the official letterhead receipt (`/receipts/[id]`) with IRS Form 2441 details.

---

## 5. Staff Onboarding, State Compliance & Timeclock (`/staff`)
* **Onboard Staff:** Add new hires with role, classroom, hourly rate, 4-digit Kiosk PIN, OPR ID, and clearances. **Safety Guard:** Employees without **State Preliminary Approval** checked are blocked from clocking in on the front-desk tablet.
* **Manager Staff Hours Logging & Corrections (`#timeclock`):** Site managers (`owner`/`admin`) can log completed shifts, clock staff in/out directly from the web portal (including staff who need help with the front-desk kiosk tablet), filter by employee or active shifts, and edit or delete entries with full audit tracking (`source = manual`, `Logged by` / `Edited by`). All manager entries update live classroom ratios immediately and appear with audit columns in the Payroll Hours CSV.
* **Immutable State Compliance Log:** Record BCI/FBI checks, OPR verifications, CPR/First Aid renewals, TB/MMR/Tdap verifications, Annual EPRP reviews, and Handbook acknowledgments. Every entry records who verified it, effective date, expiration date, and notes.
* **Exports:**
  * **↓ State Inspection Compliance CSV** (`/api/staff/export-compliance`) — ready for Ohio DCY licensing visits.
  * **↓ Export Payroll Hours CSV** (`/api/staff/export-payroll`) — shift hours, hourly rate, and estimated gross wages for payroll processing.

---

## 6. Clean Double-Entry Books (`/books`)
* View live **Assets & Receivables**, **Revenue Breakdown** (Private Pay vs. PFCC State vs. PFCC Copay vs. Fees), **Expenses**, and **Net Operating Income**.
* The header badge continuously verifies `SUM(Debits) === SUM(Credits)`.
* Log business expenses (Meals/Nutrition, Payroll, Classroom Supplies, Rent/Utilities, Licensing/Insurance) directly into the General Ledger (`DR 5XXX / CR 1000 Cash`).
* Click **↓ Export CPA / QuickBooks CSV** (`/api/books/export`) for your accountant or tax preparer.

---

## 7. Center Settings, Kiosk Tablets & Portal Accounts (`/settings`)
* **Pair a Front Desk Tablet:** Enter a tablet name (e.g., *Front Lobby iPad*) and click **Generate Pairing Code**. Type the 1-time 8-character code on the tablet at `/kiosk/` within 15 minutes. Revoke any tablet with one click if lost or replaced.
* **Provision Parent Portal & Staff Accounts:** Create logins under **Portal Users**, choose `Parent (Portal Only)`, and link the user to their family record so they can install the Parent Portal PWA on their phone.
* **Configure Center Profile & Tuition Rates:** Update license #, licensed capacity, address, weekly tuition rates, late-pickup fee, strike threshold, and KinderBridge Provider ID anytime.
