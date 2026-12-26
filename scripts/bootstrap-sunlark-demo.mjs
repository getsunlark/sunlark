/**
 * Generic Sunlark Demo Bootstrap Script
 * Creates REAL Better Auth accounts, a generic "Sunlark Early Learning" tenant,
 * sample Private Pay + Ohio PFCC families, staff with state compliance logs,
 * daily care logs, safety drills, weekly billing, a paid Form 2441 receipt,
 * and a Kiosk pairing code against a running local server.
 */

import fs from 'node:fs';
import path from 'node:path';

const BASE = process.env.ERP_URL || 'http://localhost:8795';
const MANIFEST_PATH = process.env.DEMO_MANIFEST || '';

function localIsoDate(offsetDays = 0) {
  const now = new Date();
  now.setDate(now.getDate() + offsetDays);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const m = parts.find((p) => p.type === 'month')?.value ?? '12';
  const d = parts.find((p) => p.type === 'day')?.value ?? '06';
  return `${y}-${m}-${d}`;
}

class Client {
  constructor() {
    this.cookies = new Map();
  }
  cookieHeader() {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }
  saveCookies(res) {
    for (const sc of res.headers.getSetCookie?.() ?? []) {
      const pair = sc.split(';')[0];
      const idx = pair.indexOf('=');
      if (idx > 0) this.cookies.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim());
    }
  }
  async json(urlPath, body, method = 'POST') {
    const headers = { 'content-type': 'application/json', origin: BASE };
    const ch = this.cookieHeader();
    if (ch) headers['cookie'] = ch;
    const res = await fetch(`${BASE}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    this.saveCookies(res);
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data };
  }
  async html(urlPath) {
    const headers = {};
    const ch = this.cookieHeader();
    if (ch) headers['cookie'] = ch;
    const res = await fetch(`${BASE}${urlPath}`, { headers });
    this.saveCookies(res);
    return await res.text();
  }
}

async function main() {
  const admin = new Client();

  const adminEmail = 'hannah@sunlarkdemo.example';
  const adminPassword = 'SunlarkDemo2026!';
  const parentEmail = 'maya.brooks@example.com';
  const parentPassword = 'ParentDemo2026!';
  const staffEmail = 'clara@sunlarkdemo.example';
  const staffPassword = 'StaffDemo2026!';

  const today = localIsoDate(0);
  const weekStart = localIsoDate(-5);
  const weekEnd = localIsoDate(0);

  // 1. Sign up or sign in Demo Director
  let r = await admin.json('/api/auth/sign-up/email', {
    name: 'Hannah Reed',
    email: adminEmail,
    password: adminPassword,
  });
  if (r.status !== 200) {
    r = await admin.json('/api/auth/sign-in/email', { email: adminEmail, password: adminPassword });
  }
  if (r.status !== 200) {
    throw new Error(`Could not authenticate admin against ${BASE}: ${JSON.stringify(r.data)}`);
  }

  // 2. Setup Sunlark Early Learning organization
  const setup = await admin.json('/api/tenant/setup', {
    name: 'Sunlark Early Learning',
    slug: 'sunlark-demo',
    legalName: 'Sunlark Early Learning Center, LLC',
    licenseNumber: 'OH-2026-4410',
    licensedCapacity: 48,
    address: '1240 Maple Grove Ave, Columbus, OH 43215',
    phone: '614-555-0180',
    email: 'hello@sunlarkdemo.example',
    administratorName: 'Hannah Reed',
    ownerName: 'Hannah Reed',
    operatingHours: 'Mon–Fri, 6:30 a.m.–6:30 p.m.',
  });

  // Ensure crisp Sunlark tagline and rates via settings API
  await admin.json('/api/tenant/settings', {
    legalName: 'Sunlark Early Learning Center, LLC',
    tagline: 'Warm Daily Care · Inspection-Ready',
    licenseNumber: 'OH-2026-4410',
    licensedCapacity: 48,
    address: '1240 Maple Grove Ave, Columbus, OH 43215',
    phone: '614-555-0180',
    email: 'hello@sunlarkdemo.example',
    administratorName: 'Hannah Reed',
    ownerName: 'Hannah Reed',
    operatingHours: 'Mon–Fri, 6:30 a.m.–6:30 p.m.',
    infantWeeklyDollars: 395,
    toddlerWeeklyDollars: 350,
    preschoolWeeklyDollars: 310,
    schoolAgeWeeklyDollars: 245,
    latePickupFeeDollars: 50,
    lateStrikeMinutes: 60,
  });

  let familyId = null;
  let childId1 = null;
  let childId2 = null;
  let receiptId = null;

  if (setup.status === 200) {
    const demoSignatures = (guardianName, signerRelationship = 'Parent / Guardian') => ({
      activationMode: 'dual_sign_activate',
      parentSignature: {
        signedName: guardianName,
        signerRelationship,
        signatureMethod: 'typed',
        signatureData: { typedText: guardianName, fontStyle: 'script' },
        esignConsentAccepted: true,
        handbookAcknowledged: true,
      },
      adminSignature: {
        signedName: 'Hannah Reed',
        signerTitle: 'Center Director / Administrator',
        signatureMethod: 'typed',
        signatureData: { typedText: 'Hannah Reed', fontStyle: 'script' },
        esignConsentAccepted: true,
        reviewAcknowledged: true,
      },
      fileChecklist: {
        attendanceAgreement: true,
        handbookNotice: true,
        healthPlanIfNeeded: true,
        approvedPickupsVerified: true,
        feeAgreement: true,
      },
    });

    // 3. Enroll 2 Generic Families (1 Private Pay + 1 Ohio PFCC)
    const fam1 = await admin.json('/api/enrollment', {
      primaryGuardianName: 'Maya Brooks',
      primaryPhone: '614-555-0122',
      primaryEmail: parentEmail,
      address: '842 Oakridge Dr, Columbus, OH 43215',
      paymentSource: 'private_pay',
      kioskPin: '2468',
      fullLegalName: 'Leo Brooks',
      dob: '2026-03-10',
      ageGroup: 'infant',
      classroom: 'Infants',
      startDate: weekStart,
      allergies: 'None known',
      immunizationStatus: 'complete',
      emergencyContactName: 'Carol Brooks',
      emergencyContactRel: 'Grandmother',
      emergencyContactPhone: '614-555-0191',
      earliestDropOff: '07:30',
      latestPickUp: '17:30',
      ...demoSignatures('Maya Brooks', 'Mother'),
    });
    if (fam1.status !== 200) {
      throw new Error(`Demo enrollment fam1 failed (${fam1.status}): ${JSON.stringify(fam1.data)}`);
    }
    familyId = fam1.data?.familyId ?? null;
    childId1 = fam1.data?.childId ?? null;

    const fam2 = await admin.json('/api/enrollment', {
      primaryGuardianName: 'David Kim',
      primaryPhone: '614-555-0144',
      primaryEmail: 'david.kim@example.com',
      address: '519 Linden Ave, Columbus, OH 43215',
      paymentSource: 'pfcc',
      pfccCaseNumber: 'OH-PFCC-44108',
      kinderConnectId: 'KC-881204',
      pfccWeeklyCopayDollars: 45,
      kioskPin: '3579',
      fullLegalName: 'Mia Kim',
      dob: '2024-06-18',
      ageGroup: 'toddler',
      classroom: 'Toddlers',
      startDate: weekStart,
      allergies: 'Peanuts (EpiPen on file)',
      hasHealthPlan: true,
      immunizationStatus: 'pending_30d',
      eveningCareNeeded: false,
      emergencyContactName: 'Grace Kim',
      emergencyContactRel: 'Aunt',
      emergencyContactPhone: '614-555-0194',
      earliestDropOff: '08:00',
      latestPickUp: '17:00',
      saturdayCare: false,
      ...demoSignatures('David Kim', 'Father'),
    });
    if (fam2.status !== 200) {
      throw new Error(`Demo enrollment fam2 failed (${fam2.status}): ${JSON.stringify(fam2.data)}`);
    }
    childId2 = fam2.data?.childId ?? null;

    // Seed a third enrolled family for rich Preschool numbers
    const fam3 = await admin.json('/api/enrollment', {
      primaryGuardianName: 'Rachel Foster',
      primaryPhone: '614-555-0166',
      primaryEmail: 'rachel.foster@example.com',
      address: '304 Elmwood Blvd, Columbus, OH 43215',
      paymentSource: 'private_pay',
      kioskPin: '4680',
      fullLegalName: 'Nora Foster',
      dob: '2022-09-12',
      ageGroup: 'preschool',
      classroom: 'Preschool',
      startDate: weekStart,
      allergies: 'None known',
      immunizationStatus: 'complete',
      emergencyContactName: 'Mark Foster',
      emergencyContactRel: 'Father',
      emergencyContactPhone: '614-555-0167',
      earliestDropOff: '08:00',
      latestPickUp: '17:30',
      ...demoSignatures('Rachel Foster', 'Mother'),
    });
    if (fam3.status !== 200) {
      throw new Error(`Demo enrollment fam3 failed (${fam3.status}): ${JSON.stringify(fam3.data)}`);
    }

    // 4. Onboard Staff + State Compliance Logs
    const staff1 = await admin.json('/api/staff', {
      fullName: 'Clara Perez',
      role: 'lead_teacher',
      assignedClassroom: 'Infants',
      phone: '614-555-0131',
      email: staffEmail,
      hourlyRateDollars: 21,
      kioskPin: '1002',
      oprId: 'OPR-410288',
      dcyPreliminaryApproved: true,
      dcyEligibleAlone: true,
      bciFbiStatus: 'cleared',
      tbVerified: true,
      cprExpiresAt: '2027-08-01',
    });

    if (staff1.data?.id) {
      await admin.json('/api/staff/compliance', {
        employeeId: staff1.data.id,
        category: 'cpr_first_aid',
        status: 'verified',
        effectiveDate: weekStart,
        expiresAt: '2027-08-01',
        notes: 'Pediatric CPR & First Aid card verified',
      });
    }

    await admin.json('/api/staff', {
      fullName: 'Owen Clark',
      role: 'lead_teacher',
      assignedClassroom: 'Toddlers',
      phone: '614-555-0132',
      hourlyRateDollars: 20,
      kioskPin: '1003',
      oprId: 'OPR-410315',
      dcyPreliminaryApproved: true,
      dcyEligibleAlone: true,
      bciFbiStatus: 'cleared',
      tbVerified: true,
      cprExpiresAt: '2027-05-15',
    });

    // 5. Link Parent Portal & Staff accounts
    if (familyId) {
      await admin.json('/api/tenant/members', {
        name: 'Maya Brooks',
        email: parentEmail,
        password: parentPassword,
        role: 'parent',
        familyId,
      });
    }

    await admin.json('/api/tenant/members', {
      name: 'Clara Perez',
      email: staffEmail,
      password: staffPassword,
      role: 'staff',
    });

    // 6. Seed Today at School Care Logs & Recent Safety Drill
    if (childId1) {
      await admin.json('/api/attendance/care-log', {
        childId: childId1,
        serviceDate: today,
        category: 'meal_bottle',
        summary: 'Finished 6 oz warm bottle and smiled after tummy time.',
      });
      await admin.json('/api/attendance/care-log', {
        childId: childId1,
        serviceDate: today,
        category: 'nap',
        summary: 'Slept peacefully for 1 hr 15 min — safe sleep crib check logged.',
      });
    }

    await admin.json('/api/attendance/drills', {
      drillType: 'fire',
      drillDate: weekStart,
      drillTime: '10:15',
      childrenCount: 14,
      staffCount: 4,
      durationSeconds: 112,
      conductedBy: 'Hannah Reed',
      notes: 'Monthly fire evacuation completed smoothly under two minutes.',
    });

    // 7. Run Weekly Billing, Record Paid Tuition Payment for Form 2441 Receipt & Log Expense
    await admin.json('/api/billing/run-weekly', {
      periodStart: weekStart,
      periodEnd: weekEnd,
      dueDate: weekStart,
    });

    const billingHtml = await admin.html('/billing');
    const optMatch = billingHtml.match(
      /<option value="([^"]+)" data-bal="([^"]+)">[^<]*Maya Brooks/
    );
    if (optMatch) {
      const payRes = await admin.json('/api/billing/payment', {
        invoiceId: optMatch[1],
        amountDollars: Number.parseFloat(optMatch[2]) || 395,
        paymentMethod: 'ach',
        referenceNumber: 'ACH-2026-4410',
        receivedBy: 'Hannah Reed',
        notes: 'Weekly tuition paid online',
      });
      receiptId = payRes.data?.paymentId ?? null;
    }

    await admin.json('/api/books/expense', {
      entryDate: weekStart,
      accountCode: '5100',
      amountDollars: 215.0,
      memo: 'Weekly fresh fruit, milk & classroom art supplies',
    });
  }

  // Fallback receipt discovery from /billing HTML if re-running idempotently
  if (!receiptId) {
    const billingHtml = await admin.html('/billing');
    const rcpMatch = billingHtml.match(/href="\/receipts\/([^"]+)"/);
    receiptId = rcpMatch ? rcpMatch[1] : null;
  }

  // 8. Generate a fresh 15-min Kiosk Tablet Pairing Code
  const dev = await admin.json('/api/kiosk/devices', { deviceName: 'Front Desk iPad' });
  const pairingCode = dev.data?.pairingCode || '';

  const manifest = {
    baseUrl: BASE,
    orgName: 'Sunlark Early Learning',
    slug: 'sunlark-demo',
    adminEmail,
    adminPassword,
    parentEmail,
    parentPassword,
    staffEmail,
    staffPassword,
    pairingCode,
    familyId,
    childId1,
    childId2,
    receiptId,
    today,
  };

  if (MANIFEST_PATH) {
    fs.mkdirSync(path.dirname(MANIFEST_PATH), { recursive: true });
    fs.writeFileSync(MANIFEST_PATH, JSON.stringify(manifest, null, 2));
  }

  console.log('\n======================================================');
  console.log(' SUNLARK EARLY LEARNING — GENERIC DEMO CREDENTIALS');
  console.log('======================================================');
  console.log(` App URL:              ${BASE}`);
  console.log(` Public Enrollment:    ${BASE}/enroll/sunlark-demo`);
  console.log(` Front Desk Kiosk PWA: ${BASE}/kiosk/`);
  console.log('------------------------------------------------------');
  console.log(` ADMIN LOGIN:          ${adminEmail}  /  ${adminPassword}`);
  console.log(` PARENT PORTAL LOGIN:  ${parentEmail}  /  ${parentPassword}`);
  console.log(` STAFF LOGIN:          ${staffEmail}  /  ${staffPassword}`);
  console.log('------------------------------------------------------');
  console.log(` KIOSK PAIRING CODE:   ${pairingCode}`);
  console.log(' KIOSK FAMILY PINs:    2468 (Maya Brooks - Private) | 3579 (David Kim - PFCC)');
  console.log(' KIOSK STAFF PINs:     1002 (Clara Perez) | 1003 (Owen Clark)');
  console.log(` RECEIPT ID:           ${receiptId || '(none)'}`);
  console.log('======================================================\n');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
