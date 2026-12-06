# Owner, CPA & State Licensing Inspector Guide

---

## 1. For Center Owners (Single & Multi-Location)
* **Multi-Tenant Location Switching:** If you own multiple centers, click **+ Add Another Center Location** in `/settings` (or `/onboarding`) and switch between centers anytime using the organization selector in the top header. Every center has completely isolated books, staff, and families.
* **Real-Time Financial Health:** View live Cash (`1000`), Accounts Receivable split (`1100` Private Pay, `1110` PFCC State, `1120` PFCC Copay), Revenue breakdown (`4000`–`4040`), Expenses (`5000`–`5400`), and Net Operating Income on `/books`.

---

## 2. For CPAs & Bookkeepers
* **True Double-Entry Ledger:** Every invoice, payment, and expense posts balanced double-entry journal lines (`SUM(debits) === SUM(credits)` enforced in code before committing to D1).
* **1-Click General Ledger Export:** Download `/api/books/export` from `/books` to receive a clean CSV containing Date, Source, Account Code, Account Name, Account Type, Debit, Credit, Memo, and Line Description—ready for QuickBooks, Xero, or tax preparation.
* **1-Click Payroll Hours Export:** Download `/api/staff/export-payroll` from `/staff` for shift dates, clock-in/out timestamps, total hours, hourly rates, and gross wage estimates.

---

## 3. For Ohio DCY Licensing Inspectors
During an unannounced or scheduled state inspection, the Center Administrator can immediately present:
* **Live Capacity & Ratio Verification (`/`)**: Real-time headcount against licensed capacity and Ohio OAC 5180:2-12-18 classroom ratios.
* **Immutable Staff Compliance Audit Packet (`/api/staff/export-compliance`)**: Timestamped CSV of every employee's OPR ID, BCI/FBI clearance, DCY preliminary & eligible-alone determinations, TB/MMR/Tdap verifications, CPR/First Aid expirations, annual EPRP reviews, and verifying administrator.
* **Child Files & Attendance Agreements (`/enrollment`, `/attendance`)**: DCY 01234 records, immunization 30-day tracking, versioned signed Child Attendance Days & Hours Agreements, minute-level arrival/departure logs, and DCY 01299 incident reports.
