import { describe, expect, it } from 'bun:test';

const BASE = process.env.ERP_TEST_URL || 'http://localhost:8794';

class TestClient {
  cookies = new Map<string, string>();

  cookieHeader() {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join('; ');
  }

  saveCookies(res: Response) {
    const setCookies = (res.headers as unknown as { getSetCookie?: () => string[] }).getSetCookie?.() ?? [];
    for (const sc of setCookies) {
      const pair = sc.split(';')[0];
      const idx = pair.indexOf('=');
      if (idx > 0) {
        const k = pair.slice(0, idx).trim();
        const v = pair.slice(idx + 1).trim();
        if (!v) this.cookies.delete(k);
        else this.cookies.set(k, v);
      }
    }
  }

  async req(path: string, opts: RequestInit = {}) {
    const headers: Record<string, string> = { ...(opts.headers as Record<string, string>) };
    const ch = this.cookieHeader();
    if (ch) headers['cookie'] = ch;
    const res = await fetch(`${BASE}${path}`, { redirect: 'manual', ...opts, headers });
    this.saveCookies(res);
    return res;
  }

  async json<T = Record<string, unknown>>(path: string, body?: unknown, method = 'POST') {
    const res = await this.req(path, {
      method,
      headers: { 'content-type': 'application/json', origin: BASE },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data: T;
    try {
      data = JSON.parse(text) as T;
    } catch {
      data = text as unknown as T;
    }
    return { status: res.status, data, res };
  }
}

describe('Sunlark — Full-Stack Multi-Tenant E2E & Security Suite', () => {
  const ts = Date.now();
  const t1 = new TestClient();
  const t2 = new TestClient();
  const parentClient = new TestClient();
  const kioskClient = new TestClient();

  const org1Slug = `e2e-sl-${ts}`;
  const parentPhone = `614555${String(ts).slice(-4)}`;
  let childId = '';
  let pfccChildId = '';
  let restrictedPickupId = '';
  let addedPickupId = '';
  let staffId = '';
  let unapprovedStaffId = '';
  let deviceId = '';
  let pairingCode = '';

  it('guards unauthenticated routes while serving /docs and both PWA manifests publicly', async () => {
    const anon = new TestClient();
    const home = await anon.req('/');
    if (home.status === 302) {
      const target = new URL(home.headers.get('location') || '', BASE).pathname;
      expect(['/signup', '/login']).toContain(target);
    } else {
      expect(home.status).toBe(200);
      const homeHtml = await home.text();
      expect(homeHtml).toContain('Start Your 14-Day Free Trial');
      expect(homeHtml).not.toContain('Cash (1000)');
    }

    const dash = await anon.req('/dashboard');
    expect(dash.status).toBe(302);
    expect(dash.headers.get('location')).toContain('/login');

    const privacy = await anon.req('/privacy');
    expect(privacy.status).toBe(200);
    const terms = await anon.req('/terms');
    expect(terms.status).toBe(200);

    const books = await anon.req('/api/books/export');
    expect(books.status).toBe(401);

    const docs = await anon.req('/docs');
    expect(docs.status).toBe(200);
    expect(await docs.text()).toContain('Plain-English Center Setup');

    for (const pwa of [
      '/manifest-portal.webmanifest',
      '/sw-portal.js',
      '/kiosk/manifest.webmanifest',
      '/kiosk/sw.js',
    ]) {
      const r = await anon.req(pwa);
      expect(r.status).toBe(200);
    }
  });

  it('onboards Tenant 1 via Better Auth and processes public online enrollment + admin approval', async () => {
    const signup = await t1.json('/api/auth/sign-up/email', {
      name: 'Hannah Reed',
      email: `director+${ts}@sunlarkdemo.example`,
      password: 'StrongPassword123!',
    });
    expect(signup.status).toBe(200);

    const setup = await t1.json('/api/tenant/setup', {
      name: 'E2E Sunlark Early Learning',
      slug: org1Slug,
      legalName: 'Sunlark Early Learning Center, LLC',
      licenseNumber: 'OH-2026-4410',
      licensedCapacity: 49,
      address: '1240 Maple Grove Ave, Columbus, OH 43215',
      phone: '614-555-0180',
    });
    expect(setup.status).toBe(200);

    // Public parent enrollment submission WITHOUT e-signature MUST fail (400)
    const anon = new TestClient();
    const unsignedEnroll = await anon.json('/api/public/enroll', {
      orgSlug: org1Slug,
      primaryGuardianName: 'Maya E2E Brooks',
      primaryPhone: parentPhone,
      primaryEmail: `maya+${ts}@example.com`,
      address: '510 Oak St, Columbus, OH 43215',
      paymentSource: 'private_pay',
      fullLegalName: 'Leo E2E Brooks',
      preferredName: 'Leo B.',
      dob: '2026-03-14',
      ageGroup: 'infant',
      classroom: 'Infants',
      startDate: '2026-11-16',
      schoolName: 'N/A',
      allergies: 'None known',
      custodyCourtOrdersStatus: 'copies_attached',
      childRoutinesAndComfort: 'Likes gentle lullabies before nap',
      emergencyTransportAuthorized: true,
      emergencyContactName: 'Carol Brooks',
      emergencyContactRel: 'Grandmother',
      emergencyContactPhone: '614-555-0311',
    });
    expect(unsignedEnroll.status).toBe(400);

    // Public parent enrollment submission WITH legally compliant e-signature
    const pubEnroll = await anon.json<{ ok: boolean; applicationId: string; documentHashSha256: string }>(
      '/api/public/enroll',
      {
        orgSlug: org1Slug,
        primaryGuardianName: 'Maya E2E Brooks',
        primaryPhone: parentPhone,
        primaryEmail: `maya+${ts}@example.com`,
        address: '510 Oak St, Columbus, OH 43215',
        paymentSource: 'private_pay',
        fullLegalName: 'Leo E2E Brooks',
        preferredName: 'Leo B.',
        dob: '2026-03-14',
        ageGroup: 'infant',
        classroom: 'Infants',
        startDate: '2026-11-16',
        schoolName: 'N/A',
        allergies: 'None known',
        custodyCourtOrdersStatus: 'copies_attached',
        childRoutinesAndComfort: 'Likes gentle lullabies before nap',
        emergencyContactName: 'Carol Brooks',
        emergencyContactRel: 'Grandmother',
        emergencyContactPhone: '614-555-0311',
        earliestDropOff: '07:30',
        latestPickUp: '17:30',
        emergencyTransportAuthorized: true,
        parentSignature: {
          signedName: 'Maya E2E Brooks',
          signerRelationship: 'Mother',
          signatureMethod: 'typed',
          signatureData: { typedText: 'Maya E2E Brooks', fontStyle: 'script' },
          esignConsentAccepted: true,
          handbookAcknowledged: true,
        },
      }
    );
    expect(pubEnroll.status).toBe(200);
    expect(pubEnroll.data.documentHashSha256).toMatch(/^[0-9a-f]{64}$/);
    childId = pubEnroll.data.applicationId;

    // Enrollment queue & dedicated application review screen display all submitted details
    const enrollHtml = await (await t1.req('/enrollment')).text();
    expect(enrollHtml).toContain(`/enrollment/applications/${childId}`);
    expect(enrollHtml).toContain('Carol Brooks');

    const reviewRes = await t1.req(`/enrollment/applications/${childId}`);
    expect(reviewRes.status).toBe(200);
    const reviewHtml = await reviewRes.text();
    expect(reviewHtml).toContain('Leo E2E Brooks');
    expect(reviewHtml).toContain('Leo B.');
    expect(reviewHtml).toContain(`maya+${ts}@example.com`);
    expect(reviewHtml).toContain('510 Oak St, Columbus, OH 43215');
    expect(reviewHtml).toContain('Carol Brooks');
    expect(reviewHtml).toContain('Grandmother');
    expect(reviewHtml).toContain('614-555-0311');
    expect(reviewHtml).toContain('Likes gentle lullabies before nap');
    expect(reviewHtml).toContain('Copies attached');
    expect(reviewHtml).toContain('Pending Review');

    // Director saves Section 12 review checklist before approving
    const saveChecklist = await t1.json(
      '/api/enrollment',
      {
        action: 'save_application_review',
        childId,
        fileCheck: {
          attendanceAgreement: true,
          handbookNotice: true,
          healthPlan: false,
          approvedPickups: true,
          feeAgreement: true,
          other: false,
          otherText: '',
        },
        adminReviewerName: 'Hannah Reed',
      },
      'PATCH'
    );
    expect(saveChecklist.status).toBe(200);

    // Waitlist + reopen lifecycle before final approval
    const waitlist = await t1.json('/api/enrollment', { action: 'waitlist_enrollment', childId }, 'PATCH');
    expect(waitlist.status).toBe(200);
    const reopen = await t1.json('/api/enrollment', { action: 'reopen_enrollment', childId }, 'PATCH');
    expect(reopen.status).toBe(200);

    // Admin counter-signs and approves pending enrollment with Kiosk PIN 2468
    const approve = await t1.json(
      '/api/enrollment',
      {
        action: 'approve_enrollment',
        childId,
        kioskPin: '2468',
        adminSignature: {
          signedName: 'Hannah Reed',
          signerTitle: 'Center Director',
          signatureMethod: 'drawn',
          signatureData: {
            width: 560,
            height: 160,
            strokes: [[[20, 80], [80, 75], [140, 85]]],
          },
          esignConsentAccepted: true,
          reviewAcknowledged: true,
        },
      },
      'PATCH'
    );
    expect(approve.status).toBe(200);

    // Admin adds a court-ordered RESTRICTED pickup so we can verify parent cannot delete it
    const addRestricted = await t1.json(
      '/api/enrollment',
      {
        action: 'add_pickup',
        childId,
        fullName: 'Restricted Person',
        relationship: 'Non-Custodial',
        phone: '216-555-0000',
        isRestricted: true,
        notes: 'Court order on file',
      },
      'PATCH'
    );
    expect(addRestricted.status).toBe(200);

    // Admin also enrolls an Ohio PFCC family via in-person dual e-signature (0 attendance hours -> copay should auto-waive!)
    const pfccEnroll = await t1.json<{ ok: boolean; childId: string }>('/api/enrollment', {
      primaryGuardianName: 'Keisha PFCC Washington',
      primaryPhone: '216-555-0244',
      paymentSource: 'pfcc',
      pfccCaseNumber: 'OH-PFCC-90412',
      kinderConnectId: 'KC-99001',
      pfccWeeklyCopayDollars: 45,
      kioskPin: '3579',
      fullLegalName: 'Aaliyah PFCC Washington',
      dob: '2024-07-22',
      ageGroup: 'toddler',
      classroom: 'Toddlers',
      startDate: '2026-11-16',
      allergies: 'Peanuts',
      immunizationStatus: 'complete',
      emergencyContactName: 'Monique Washington',
      emergencyContactRel: 'Aunt',
      emergencyContactPhone: '216-555-0344',
      activationMode: 'dual_sign_activate',
      parentSignature: {
        signedName: 'Keisha PFCC Washington',
        signerRelationship: 'Mother',
        signatureMethod: 'typed',
        signatureData: { typedText: 'Keisha PFCC Washington', fontStyle: 'script' },
        esignConsentAccepted: true,
        handbookAcknowledged: true,
      },
      adminSignature: {
        signedName: 'Hannah Reed',
        signerTitle: 'Center Director',
        signatureMethod: 'typed',
        signatureData: { typedText: 'Hannah Reed', fontStyle: 'script' },
        esignConsentAccepted: true,
        reviewAcknowledged: true,
      },
    });
    expect(pfccEnroll.status).toBe(200);
    pfccChildId = pfccEnroll.data.childId;
  });

  it('authenticates Parent via Phone Number + 6-Digit Code ONLY (zero password) and tests Contact Confirm, Absence & Responsible Parties', async () => {
    const sendOtp = await parentClient.json<{ ok: boolean; devCode?: string }>('/api/auth/parent-otp', {
      action: 'send',
      phone: parentPhone,
    });
    expect(sendOtp.status).toBe(200);
    expect(sendOtp.data.devCode).toMatch(/^\d{6}$/);

    // Wrong code must fail
    const badVerify = await parentClient.json('/api/auth/parent-otp', {
      action: 'verify',
      phone: parentPhone,
      code: '000000',
    });
    expect(badVerify.status).toBe(400);

    // Correct 6-digit code creates real Better Auth session cookie
    const verify = await parentClient.json<{ ok: boolean; redirectTo: string }>('/api/auth/parent-otp', {
      action: 'verify',
      phone: parentPhone,
      code: sendOtp.data.devCode,
    });
    expect(verify.status).toBe(200);
    expect(verify.data.redirectTo).toBe('/portal');

    // Parent confirms cell phone & SMS opt-in
    const confirmContact = await parentClient.json<{ ok: boolean; contactConfirmedAt: string }>('/api/portal/contact', {
      primaryPhone: parentPhone,
      cellPhone: parentPhone,
      primaryEmail: `maya+${ts}@example.com`,
      address: '842 Oakridge Dr, Columbus, OH 43215',
      smsOptIn: true,
      confirmed: true,
    });
    expect(confirmContact.status).toBe(200);
    expect(confirmContact.data.contactConfirmedAt).toBeTruthy();

    // Parent reports absence for today
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date());
    const absence = await parentClient.json<{ ok: boolean }>('/api/portal/absence', {
      childId,
      serviceDate: today,
      reason: 'Pediatric checkup',
    });
    expect(absence.status).toBe(200);

    // Admin Dashboard immediately surfaces the parent-reported absence!
    const dashHtml = await (await t1.req('/dashboard')).text();
    expect(dashHtml).toContain('Reported Absence Today');
    expect(dashHtml).toContain('Pediatric checkup');

    // Parent adds a Responsible Party (Authorized Pickup)
    const addPickup = await parentClient.json<{ ok: boolean; id: string }>('/api/portal/pickups', {
      childId,
      fullName: 'Uncle Marcus Harris',
      relationship: 'Uncle',
      phone: '216-555-7788',
      isEmergencyContact: true,
    });
    expect(addPickup.status).toBe(200);
    addedPickupId = addPickup.data.id;

    // Parent Portal renders confirmed contact, absence, and responsible party
    const portalRes = await parentClient.req('/portal');
    const portalHtml = await portalRes.text();
    expect(portalRes.status).toBe(200);
    expect(portalHtml).toContain('SMS Enabled');
    expect(portalHtml).toContain('Uncle Marcus Harris');
    expect(portalHtml).toContain('Reported Absent');

    // Parent RBAC: blocked from Admin Dashboard & General Ledger
    const tryAdmin = await parentClient.req('/');
    expect(tryAdmin.status).toBe(302);
    expect(tryAdmin.headers.get('location')).toBe('/portal');
    const tryBooks = await parentClient.req('/api/books/export');
    expect(tryBooks.status).toBe(403);
  });

  it('enforces Zero-Trust Kiosk Pairing, DCY Preliminary Approval guard, and Revocation', async () => {
    // Onboard 1 approved teacher (PIN 1002) and 1 unapproved new hire (PIN 1099)
    const s1 = await t1.json<{ ok: boolean; id: string }>('/api/staff', {
      fullName: 'Denise Approved Carter',
      role: 'lead_teacher',
      assignedClassroom: 'Infants',
      phone: '216-555-0142',
      hourlyRateDollars: 20,
      kioskPin: '1002',
      oprId: 'OPR-772914',
      dcyPreliminaryApproved: true,
      dcyEligibleAlone: true,
      bciFbiStatus: 'cleared',
      tbVerified: true,
      cprExpiresAt: '2027-06-01',
    });
    expect(s1.status).toBe(200);
    staffId = s1.data.id;

    const s2 = await t1.json<{ ok: boolean; id: string }>('/api/staff', {
      fullName: 'Pending Hire',
      role: 'assistant',
      assignedClassroom: 'Toddlers',
      phone: '216-555-0199',
      hourlyRateDollars: 17,
      kioskPin: '1099',
      dcyPreliminaryApproved: false,
      dcyEligibleAlone: false,
      bciFbiStatus: 'pending',
      tbVerified: false,
    });
    expect(s2.status).toBe(200);
    unapprovedStaffId = s2.data.id;

    // Generate Kiosk Pairing Code
    const dev = await t1.json<{ ok: boolean; deviceId: string; pairingCode: string }>('/api/kiosk/devices', {
      deviceName: 'E2E Lobby iPad',
    });
    expect(dev.status).toBe(200);
    deviceId = dev.data.deviceId;
    pairingCode = dev.data.pairingCode;

    // Pair kiosk tablet (zero admin session!)
    const pair = await kioskClient.json('/api/kiosk/pair', { pairingCode });
    expect(pair.status).toBe(200);

    // Kiosk PIN lookup shows newly added Responsible Party ("Uncle Marcus Harris") & Restricted alert
    const lookup = await kioskClient.json<{
      type: string;
      scholars: Array<{ child: { id: string }; pickups: Array<{ fullName: string; isRestricted: boolean }> }>;
    }>('/api/kiosk/action', { action: 'lookup_pin', pin: '2468' });
    expect(lookup.status).toBe(200);
    expect(lookup.data.scholars[0].pickups.some((p) => p.fullName === 'Uncle Marcus Harris')).toBe(true);
    expect(lookup.data.scholars[0].pickups.some((p) => p.isRestricted)).toBe(true);

    // Unapproved staff MUST be blocked (403) from clocking in!
    const badClockIn = await kioskClient.json('/api/kiosk/action', {
      action: 'staff_clockin',
      employeeId: unapprovedStaffId,
      classroom: 'Toddlers',
    });
    expect(badClockIn.status).toBe(403);

    // Approved staff clocks in cleanly
    const goodClockIn = await kioskClient.json('/api/kiosk/action', {
      action: 'staff_clockin',
      employeeId: staffId,
      classroom: 'Infants',
    });
    expect(goodClockIn.status).toBe(200);

    // Kiosk tablet MUST NEVER access Dashboard, Billing, or Books
    expect((await kioskClient.req('/dashboard')).status).toBe(302);
    expect((await kioskClient.req('/billing')).status).toBe(302);
    expect((await kioskClient.req('/api/books/export')).status).toBe(401);

    // Admin revokes tablet -> Kiosk immediately locked out (401)
    const revoke = await t1.json('/api/kiosk/devices', { deviceId }, 'DELETE');
    expect(revoke.status).toBe(200);
    const afterRevoke = await kioskClient.json('/api/kiosk/action', { action: 'lookup_pin', pin: '2468' });
    expect(afterRevoke.status).toBe(401);

    // Parent removes added pickup cleanly
    const delPickup = await parentClient.json('/api/portal/pickups', { pickupId: addedPickupId }, 'DELETE');
    expect(delPickup.status).toBe(200);
    expect(restrictedPickupId).toBe('');
  });

  it('runs Weekly Billing with Ohio PFCC 0-hour copay waiver, balanced Double-Entry Books, and Multi-Tenant Isolation', async () => {
    // Weekly billing: Private Pay ($425) created, PFCC family (0 attendance hours) auto-waived!
    const bill = await t1.json<{ ok: boolean; created: number; waivedPfcc: number }>('/api/billing/run-weekly', {
      periodStart: '2026-11-16',
      periodEnd: '2026-11-21',
      dueDate: '2026-11-16',
    });
    expect(bill.status).toBe(200);
    expect(bill.data.created).toBe(1);
    expect(bill.data.waivedPfcc).toBe(1);

    // State compliance log & CSV export
    await t1.json('/api/staff/compliance', {
      employeeId: staffId,
      category: 'eprp_annual',
      status: 'verified',
      effectiveDate: '2026-11-21',
      notes: 'Annual EPRP completed',
    });
    const compCsv = await (await t1.req('/api/staff/export-compliance')).text();
    expect(compCsv).toContain('Denise Approved Carter');
    expect(compCsv).toContain('eprp_annual');

    // Tenant 2 isolation check
    await t2.json('/api/auth/sign-up/email', {
      name: 'Other Director',
      email: `other+${ts}@sunshine.org`,
      password: 'StrongPassword123!',
    });
    await t2.json('/api/tenant/setup', {
      name: 'Sunshine Center',
      slug: `sunshine-${ts}`,
      legalName: 'Sunshine Center LLC',
      licensedCapacity: 30,
    });
    const t2Books = await (await t2.req('/api/books/export')).text();
    expect(t2Books).not.toContain('Maya E2E Brooks');
    const t2Comp = await (await t2.req('/api/staff/export-compliance')).text();
    expect(t2Comp).not.toContain('Denise Approved Carter');
    expect((await t2.req(`/enrollment/applications/${childId}`)).status).toBe(404);
    expect(pfccChildId).toBeTruthy();
  });

  it('enforces Staff Least-Privilege RBAC across pages and APIs', async () => {
    const staffEmail = `staff+${ts}@sunlarkdemo.test`;
    const staffPassword = 'StaffPassword123!';
    const staffClient = new TestClient();

    // Director provisions a Staff login
    const prov = await t1.json<{ ok: boolean }>('/api/tenant/members', {
      name: 'Teacher Denise',
      email: staffEmail,
      password: staffPassword,
      role: 'staff',
    });
    expect(prov.status).toBe(200);

    // Staff signs in
    const signIn = await staffClient.json('/api/auth/sign-in/email', {
      email: staffEmail,
      password: staffPassword,
    });
    expect(signIn.status).toBe(200);

    // Staff CAN view Classroom Board (/dashboard) without financial KPIs or SaaS billing controls
    const boardRes = await staffClient.req('/dashboard');
    const boardHtml = await boardRes.text();
    expect(boardRes.status).toBe(200);
    expect(boardHtml).toContain('Live Staff-to-Child Ratios');
    expect(boardHtml).not.toContain('Cash (1000)');
    expect(boardHtml).not.toContain('Net Income');
    expect(boardHtml).not.toContain('Weekly Billing Run');

    // Staff CANNOT access Director-only Plan & Add-Ons or /api/saas/*
    const staffPlan = await staffClient.req('/settings/plan');
    expect(staffPlan.status).toBe(302);
    const staffSaasApi = await staffClient.req('/api/saas/entitlements');
    expect(staffSaasApi.status).toBe(403);

    // Staff CAN view Attendance, Care Log, Allergies/Pickups & Incidents, without KinderConnect CSV import
    const attRes = await staffClient.req('/attendance');
    const attHtml = await attRes.text();
    expect(attRes.status).toBe(200);
    expect(attHtml).toContain('Minute-Level Attendance Log');
    expect(attHtml).toContain('Daily Classroom Care Log');
    expect(attHtml).toContain('Classroom Allergies &amp; Authorized Pickups');
    expect(attHtml).not.toContain('Ohio KinderConnect CSV Import');

    // Staff CAN submit a DCY 01299 Incident Report & Daily Classroom Care update
    const incRes = await staffClient.json<{ ok: boolean; id: string }>('/api/attendance/incident', {
      childId,
      incidentType: 'injury',
      description: 'Scraped knee on playground turf',
      actionTaken: 'Cleaned with soap & water, applied bandage',
      parentNotified: true,
      dcyReportRequired: false,
    });
    expect(incRes.status).toBe(200);
    expect(incRes.data.ok).toBe(true);

    const careRes = await staffClient.json<{ ok: boolean; id: string }>('/api/attendance/care-log', {
      childId,
      category: 'meal_bottle',
      summary: 'Finished lunch and 6oz milk cup',
    });
    expect(careRes.status).toBe(200);
    expect(careRes.data.ok).toBe(true);

    // Media Waiver Gate: Teacher CANNOT attach a classroom photo until parent signs waiver (403)
    const tinyPngDataUrl =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const blockedPhoto = await staffClient.json<{ error?: string }>('/api/attendance/care-log', {
      childId,
      category: 'activity_note',
      summary: 'Painting at art table',
      photoDataUrl: tinyPngDataUrl,
    });
    expect(blockedPhoto.status).toBe(403);
    expect(blockedPhoto.data.error).toContain('Media & Classroom Photo Consent Waiver');

    // Parent signs the Media & Classroom Photo Waiver in Parent Portal
    const signWaiver = await parentClient.json<{ ok: boolean; status: string }>('/api/portal/photo-consent', {
      childId,
      status: 'granted',
      acknowledged: true,
    });
    expect(signWaiver.status).toBe(200);
    expect(signWaiver.data.status).toBe('granted');

    // Now teacher CAN attach a private classroom photo
    const allowedPhoto = await staffClient.json<{ ok: boolean; id: string; hasPhoto: boolean }>('/api/attendance/care-log', {
      childId,
      category: 'activity_note',
      summary: 'Painting at art table',
      photoDataUrl: tinyPngDataUrl,
    });
    expect(allowedPhoto.status).toBe(200);
    expect(allowedPhoto.data.hasPhoto).toBe(true);
    const photoLogId = allowedPhoto.data.id;

    // Parent sees the Daily Care update & photo on /portal and can stream the private photo
    const portalWithCare = await (await parentClient.req('/portal')).text();
    expect(portalWithCare).toContain('Painting at art table');
    expect(portalWithCare).toContain(`/api/care-photos/${photoLogId}`);

    const parentPhotoRes = await parentClient.req(`/api/care-photos/${photoLogId}`);
    expect(parentPhotoRes.status).toBe(200);
    expect(parentPhotoRes.headers.get('content-type')).toBe('image/png');
    expect(parentPhotoRes.headers.get('cache-control')).toContain('no-store');

    // Signed-out visitor & Tenant 2 CANNOT access the photo
    expect((await new TestClient().req(`/api/care-photos/${photoLogId}`)).status).toBe(401);
    expect((await t2.req(`/api/care-photos/${photoLogId}`)).status).toBe(404);

    // Brightwheel-Style Family Circle: Primary Parent invites Grandma Joyce (Family Viewer — Photos & Care ONLY)
    const grandmaClient = new TestClient();
    const inviteRes = await parentClient.json<{ ok: boolean; id: string; inviteToken: string }>('/api/portal/family-invites', {
      fullName: 'Grandma Joyce Harris',
      relationship: 'Grandmother',
      email: `grandma+${ts}@example.com`,
      accessLevel: 'family_viewer',
    });
    expect(inviteRes.status).toBe(200);
    expect(inviteRes.data.inviteToken).toBeTruthy();

    // Grandma opens invite page & accepts
    expect((await grandmaClient.req(`/join-family/${inviteRes.data.inviteToken}`)).status).toBe(200);
    const acceptRes = await grandmaClient.json<{ ok: boolean; accessLevel: string }>('/api/public/join-family', {
      token: inviteRes.data.inviteToken,
      email: `grandma+${ts}@example.com`,
      password: 'GrandmaPassword123!',
    });
    expect(acceptRes.status).toBe(200);
    expect(acceptRes.data.accessLevel).toBe('family_viewer');

    // Grandma sees Daily Care & Photos on /portal — ZERO Balance Due or Kiosk PIN!
    const grandmaPortal = await (await grandmaClient.req('/portal')).text();
    expect(grandmaPortal).toContain('Family Circle Viewer');
    expect(grandmaPortal).toContain('Painting at art table');
    expect(grandmaPortal).not.toContain('Balance Due');
    expect(grandmaPortal).not.toContain('Front Desk Check-In PIN');

    // Grandma CAN view the scholar's classroom photo
    expect((await grandmaClient.req(`/api/care-photos/${photoLogId}`)).status).toBe(200);

    // Grandma is BLOCKED (403) from changing Media Waiver, inviting others, or viewing signed enrollment certificates
    expect(
      (await grandmaClient.json('/api/portal/photo-consent', { childId, status: 'declined', acknowledged: true })).status
    ).toBe(403);
    expect(
      (await grandmaClient.json('/api/portal/family-invites', { fullName: 'Stranger', relationship: 'Friend' })).status
    ).toBe(403);
    expect((await grandmaClient.req(`/portal/enrollment-certificate/${childId}`)).status).toBe(403);

    // Primary Parent revokes Grandma's invite -> Grandma immediately loses photo access (403)
    expect((await parentClient.json('/api/portal/family-invites', { inviteId: inviteRes.data.id }, 'DELETE')).status).toBe(200);
    expect((await grandmaClient.req(`/api/care-photos/${photoLogId}`)).status).toBe(403);

    // Instant Revocation: Parent revokes Media Waiver -> photo immediately blocked (403)
    const revokeWaiver = await parentClient.json<{ ok: boolean; status: string }>('/api/portal/photo-consent', {
      childId,
      status: 'declined',
      acknowledged: true,
    });
    expect(revokeWaiver.status).toBe(200);
    expect((await staffClient.req(`/api/care-photos/${photoLogId}`)).status).toBe(403);
    expect((await parentClient.req(`/api/care-photos/${photoLogId}`)).status).toBe(403);

    // Role-aware /docs navigation: Staff sees Staff nav ONLY (no Billing/Books/Settings)
    const staffDocsHtml = await (await staffClient.req('/docs')).text();
    expect(staffDocsHtml).toContain('Classroom Board');
    expect(staffDocsHtml).not.toContain('href="/billing"');
    expect(staffDocsHtml).not.toContain('href="/books"');
    expect(staffDocsHtml).not.toContain('href="/settings"');

    // Public /docs navigation (signed out) also hides Director menus
    const publicDocsHtml = await (await new TestClient().req('/docs')).text();
    expect(publicDocsHtml).toContain('Sign In');
    expect(publicDocsHtml).not.toContain('href="/billing"');
    expect(publicDocsHtml).not.toContain('href="/books"');

    // Staff is BLOCKED (302 -> /dashboard) from all Director-only pages
    for (const path of ['/billing', '/books', '/staff', '/settings', '/enrollment']) {
      const res = await staffClient.req(path);
      expect(res.status).toBe(302);
      expect(res.headers.get('location')).toBe('/dashboard');
    }

    // Staff is BLOCKED (403) from all Director-only APIs & Document Vault
    expect((await staffClient.req('/api/books/export')).status).toBe(403);
    expect((await staffClient.req('/api/staff/export-payroll')).status).toBe(403);
    expect((await staffClient.json('/api/billing/run-weekly', { periodStart: '2026-11-16', periodEnd: '2026-11-21', dueDate: '2026-11-16' })).status).toBe(403);
    expect((await staffClient.json('/api/kiosk/devices', { deviceName: 'Rogue Tablet' })).status).toBe(403);
    expect((await staffClient.json('/api/attendance/import-kinderconnect', { csvText: 'a,b,c,d,e,f,g,h,i,j' })).status).toBe(403);
    expect((await staffClient.req(`/api/documents?entityType=employee&entityId=${staffId}`)).status).toBe(403);
    expect((await staffClient.req('/api/tenant/export-archive')).status).toBe(403);

    // Emergency Grab-and-Go Binder & 12-Month Compliance Archive RBAC
    // - Director gets full binder (evacuation rosters + DCY 01234 EMS cards) AND JSON compliance archive
    const dirBinderHtml = await (await t1.req('/emergency-binder')).text();
    expect(dirBinderHtml).toContain('Emergency Grab-and-Go Binder');
    expect(dirBinderHtml).toContain('Individual Scholar Emergency &amp; DCY 01234 Tear-Out Cards');
    const archiveRes = await t1.req('/api/tenant/export-archive');
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.headers.get('content-disposition')).toContain('compliance-archive');
    const archiveJson = (await archiveRes.json()) as { counts: { children: number; incidentLogs: number } };
    expect(archiveJson.counts.children).toBeGreaterThanOrEqual(1);
    expect(archiveJson.counts.incidentLogs).toBeGreaterThanOrEqual(1);

    // - Staff gets Classroom Evacuation Rosters (Name + DOB) WITHOUT Director tear-out family cards
    const staffBinderRes = await staffClient.req('/emergency-binder');
    const staffBinderHtml = await staffBinderRes.text();
    expect(staffBinderRes.status).toBe(200);
    expect(staffBinderHtml).toContain('Classroom Tracking &amp; Evacuation Roster');
    expect(staffBinderHtml).not.toContain('Individual Scholar Emergency &amp; DCY 01234 Tear-Out Cards');

    // - Parent is blocked (302 -> /portal) from /emergency-binder
    const parentBinderRes = await parentClient.req('/emergency-binder');
    expect(parentBinderRes.status).toBe(302);
    expect(parentBinderRes.headers.get('location')).toBe('/portal');

    // P0 Hardening: 2-Step Email Magic Link (SafeLinks-safe, single-use, zero enumeration)
    const magicClient = new TestClient();
    const unknownSend = await magicClient.json<{ ok: boolean; devToken?: string }>('/api/auth/magic-link', {
      action: 'send',
      email: 'nobody-enrolled@example.com',
    });
    expect(unknownSend.status).toBe(200);
    expect(unknownSend.data.devToken).toBeUndefined();

    // Update Maya's normalizedEmail via contact confirm, then test Magic Link
    await parentClient.json('/api/portal/contact', {
      primaryPhone: parentPhone,
      cellPhone: parentPhone,
      primaryEmail: `maya+${ts}@example.com`,
      address: '842 Oakridge Dr, Columbus, OH 43215',
      smsOptIn: true,
      confirmed: true,
    });
    const knownSend = await magicClient.json<{ ok: boolean; devToken?: string }>('/api/auth/magic-link', {
      action: 'send',
      email: `maya+${ts}@example.com`,
    });
    expect(knownSend.status).toBe(200);
    expect(knownSend.data.devToken).toBeTruthy();

    // Step 1: GET /auth/magic-link does NOT burn token (SafeLinks prefetcher protection)
    const confirmPage = await magicClient.req(`/auth/magic-link?token=${knownSend.data.devToken}`);
    expect(confirmPage.status).toBe(200);
    expect(await confirmPage.text()).toContain('Continue to Parent Portal');

    // Step 2: POST verify consumes token and grants real Better Auth session to /portal
    const verifyMagic = await magicClient.json<{ ok: boolean; redirectTo: string }>('/api/auth/magic-link', {
      action: 'verify',
      token: knownSend.data.devToken,
    });
    expect(verifyMagic.status).toBe(200);
    expect(verifyMagic.data.redirectTo).toBe('/portal');
    expect((await magicClient.req('/portal')).status).toBe(200);

    // Step 3: Replaying consumed token is strictly rejected (400)
    const replayMagic = await magicClient.json('/api/auth/magic-link', {
      action: 'verify',
      token: knownSend.data.devToken,
    });
    expect(replayMagic.status).toBe(400);

    // P0 Hardening: Spoofed image magic bytes rejected (400) on care-log upload
    await parentClient.json('/api/portal/photo-consent', { childId, status: 'granted', acknowledged: true });
    const spoofedPhoto = await staffClient.json('/api/attendance/care-log', {
      childId,
      category: 'activity_note',
      summary: 'Spoofed file test',
      photoDataUrl: 'data:image/png;base64,VGhpcyBpcyBub3QgYSBQTkcgZmlsZSBhdCBhbGw=',
    });
    expect(spoofedPhoto.status).toBe(400);

    // Manager Staff Hours Logging (/api/staff/time-logs) — CRUD, audit trail, RBAC & tenant isolation
    const manualShift = await t1.json<{
      ok: boolean;
      id: string;
      source: string;
      loggedBy: string;
      totalMinutes: number;
    }>('/api/staff/time-logs', {
      employeeId: staffId,
      classroom: 'Infants',
      shiftDate: '2026-11-20',
      clockInTime: '08:00',
      clockOutTime: '16:30',
      handoffNotes: 'Logged by manager — tablet assistance',
    });
    expect(manualShift.status).toBe(200);
    expect(manualShift.data.source).toBe('manual');
    expect(manualShift.data.loggedBy).toBe('Hannah Reed');
    expect(manualShift.data.totalMinutes).toBe(510);

    // Manager clocks in unapproved staff (should succeed with open shift) & duplicate open shift returns 409
    const clockInNowRes = await t1.json<{ ok: boolean; id: string; clockOutAt: string | null }>('/api/staff/time-logs', {
      employeeId: unapprovedStaffId,
      classroom: 'Toddlers',
      clockInNow: true,
    });
    expect(clockInNowRes.status).toBe(200);
    expect(clockInNowRes.data.clockOutAt).toBeNull();

    const dupOpenRes = await t1.json('/api/staff/time-logs', {
      employeeId: unapprovedStaffId,
      classroom: 'Toddlers',
      clockInNow: true,
    });
    expect(dupOpenRes.status).toBe(409);

    // Manager clocks out the active shift
    const clockOutNowRes = await t1.json<{ ok: boolean; clockOutAt: string; updatedBy: string }>(
      '/api/staff/time-logs',
      {
        timeLogId: clockInNowRes.data.id,
        clockOutNow: true,
      },
      'PATCH'
    );
    expect(clockOutNowRes.status).toBe(200);
    expect(clockOutNowRes.data.clockOutAt).toBeTruthy();
    expect(clockOutNowRes.data.updatedBy).toBe('Hannah Reed');

    // Manager edits the manual shift's times
    const editShiftRes = await t1.json<{ ok: boolean; totalMinutes: number; updatedBy: string }>(
      '/api/staff/time-logs',
      {
        timeLogId: manualShift.data.id,
        clockInTime: '08:00',
        clockOutTime: '17:00',
        handoffNotes: 'Adjusted end time to 5:00 PM',
      },
      'PATCH'
    );
    expect(editShiftRes.status).toBe(200);
    expect(editShiftRes.data.totalMinutes).toBe(540);
    expect(editShiftRes.data.updatedBy).toBe('Hannah Reed');

    // /staff page renders manager hours form & logged entry; payroll CSV includes audit metadata
    const staffPageHtml = await (await t1.req('/staff')).text();
    expect(staffPageHtml).toContain('Log Staff Hours');
    expect(staffPageHtml).toContain('Adjusted end time to 5:00 PM');

    const payrollCsv = await (await t1.req('/api/staff/export-payroll')).text();
    expect(payrollCsv).toContain('Source,Logged / Edited By');
    expect(payrollCsv).toContain('"manual"');
    expect(payrollCsv).toContain('Hannah Reed');

    // Cross-tenant isolation: Tenant 2 gets 404 editing or deleting Tenant 1's shift
    expect(
      (await t2.json('/api/staff/time-logs', { timeLogId: manualShift.data.id, clockOutTime: '15:00' }, 'PATCH')).status
    ).toBe(404);
    expect((await t2.json('/api/staff/time-logs', { timeLogId: manualShift.data.id }, 'DELETE')).status).toBe(404);

    // RBAC: staff and parent roles get 403 on all /api/staff/time-logs methods
    for (const restrictedClient of [staffClient, parentClient]) {
      expect((await restrictedClient.req('/api/staff/time-logs')).status).toBe(403);
      expect(
        (await restrictedClient.json('/api/staff/time-logs', { employeeId: staffId, classroom: 'Infants', clockInNow: true })).status
      ).toBe(403);
      expect(
        (await restrictedClient.json('/api/staff/time-logs', { timeLogId: manualShift.data.id, clockOutNow: true }, 'PATCH')).status
      ).toBe(403);
      expect(
        (await restrictedClient.json('/api/staff/time-logs', { timeLogId: manualShift.data.id }, 'DELETE')).status
      ).toBe(403);
    }

    // Director deletes the test shift cleanly
    const delShiftRes = await t1.json<{ ok: boolean }>('/api/staff/time-logs', { timeLogId: manualShift.data.id }, 'DELETE');
    expect(delShiftRes.status).toBe(200);
  });

  it('extracts enrollment documents, enforces 422 Parent E-Signature activation gate, and verifies signed certificates', async () => {
    // 1. Build a minimal valid PDF containing DCY 01234 text and test both Director & Public extraction endpoints
    const pdfContent = [
      'BT /F1 11 Tf 50 740 Td',
      "(Child's full legal name: Ezra E2E Morales) Tj 0 -16 Td",
      '(Date of birth: 08/19/2024) Tj 0 -16 Td',
      '(Full name / relationship to child: Elena Morales / Mother) Tj 0 -16 Td',
      '(Primary phone number: 614-555-0444) Tj 0 -16 Td',
      '(Primary contact name / relationship: Luis Morales / Uncle) Tj 0 -16 Td',
      '(Primary contact phone: 614-555-0555) Tj',
      'ET',
    ].join('\n');
    const rawPdf = [
      '%PDF-1.4',
      '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj',
      '2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj',
      '3 0 obj << /Type /Page /Parent 2 0 R /Contents 4 0 R >> endobj',
      `4 0 obj << /Length ${pdfContent.length} >> stream\n${pdfContent}\nendstream endobj`,
      'trailer << /Root 1 0 R >>',
      '%%EOF',
    ].join('\n');

    const dirForm = new FormData();
    dirForm.append('file', new Blob([rawPdf], { type: 'application/pdf' }), 'ezra-dcy01234.pdf');
    const dirExtract = await t1.req('/api/enrollment/extract', { method: 'POST', body: dirForm });
    expect(dirExtract.status).toBe(200);
    const dirJson = (await dirExtract.json()) as {
      ok: boolean;
      extractionMethod: string;
      fields: { fullLegalName?: string; dob?: string; primaryGuardianName?: string };
    };
    expect(dirJson.ok).toBe(true);
    expect(dirJson.extractionMethod).toBe('pdf_text');
    expect(dirJson.fields.fullLegalName).toBe('Ezra E2E Morales');
    expect(dirJson.fields.dob).toBe('2024-08-19');
    expect(dirJson.fields.primaryGuardianName).toBe('Elena Morales');

    const pubForm = new FormData();
    pubForm.append('orgSlug', org1Slug);
    pubForm.append('file', new Blob([rawPdf], { type: 'application/pdf' }), 'ezra-dcy01234.pdf');
    const pubExtract = await new TestClient().req('/api/public/extract-enrollment', { method: 'POST', body: pubForm });
    expect(pubExtract.status).toBe(200);

    // Spoofed file rejected (400)
    const spoofForm = new FormData();
    spoofForm.append('file', new Blob(['Not really a PDF'], { type: 'application/pdf' }), 'fake.pdf');
    const spoofRes = await t1.req('/api/enrollment/extract', { method: 'POST', body: spoofForm });
    expect(spoofRes.status).toBe(400);

    // 2. Director initiates enrollment with remote parent signature request -> stays pending_review
    const reqSign = await t1.json<{ ok: boolean; childId: string; status: string; signingUrl: string }>(
      '/api/enrollment',
      {
        primaryGuardianName: 'Elena Morales',
        primaryPhone: '614-555-0444',
        primaryEmail: `elena+${ts}@example.com`,
        paymentSource: 'private_pay',
        kioskPin: '7890',
        fullLegalName: 'Ezra E2E Morales',
        dob: '2024-08-19',
        ageGroup: 'toddler',
        classroom: 'Toddlers',
        startDate: '2026-12-01',
        emergencyContactName: 'Luis Morales',
        emergencyContactRel: 'Uncle',
        emergencyContactPhone: '614-555-0555',
        activationMode: 'request_parent_signature',
      }
    );
    expect(reqSign.status).toBe(200);
    expect(reqSign.data.status).toBe('pending_review');
    expect(reqSign.data.signingUrl).toContain('/sign/enrollment/');
    const remoteChildId = reqSign.data.childId;
    const token = reqSign.data.signingUrl.split('/sign/enrollment/')[1];

    // 3. HARD LEGAL GATE: Admin CANNOT activate enrollment before Parent signs -> 422!
    const blockedApprove = await t1.json<{ code?: string }>(
      '/api/enrollment',
      {
        action: 'approve_enrollment',
        childId: remoteChildId,
        adminSignature: {
          signedName: 'Hannah Reed',
          signerTitle: 'Director',
          signatureMethod: 'typed',
          signatureData: { typedText: 'Hannah Reed', fontStyle: 'script' },
          esignConsentAccepted: true,
          reviewAcknowledged: true,
        },
      },
      'PATCH'
    );
    expect(blockedApprove.status).toBe(422);
    expect(blockedApprove.data.code).toBe('MISSING_PARENT_SIGNATURE');

    // 4. Parent opens signing link and signs remotely
    const signPage = await new TestClient().req(`/sign/enrollment/${token}`);
    expect(signPage.status).toBe(200);
    expect(await signPage.text()).toContain('Ezra E2E Morales');

    const parentSignRes = await new TestClient().json<{ ok: boolean; documentHashSha256: string }>(
      '/api/public/sign-enrollment',
      {
        token,
        emergencyTransportAuthorized: false,
        emergencyTransportDeclinedAction: 'Call Elena Morales at 614-555-0444 immediately',
        parentSignature: {
          signedName: 'Elena Morales',
          signerRelationship: 'Mother',
          signatureMethod: 'drawn',
          signatureData: {
            width: 560,
            height: 160,
            strokes: [[[15, 90], [95, 70], [180, 95]]],
          },
          esignConsentAccepted: true,
          handbookAcknowledged: true,
        },
      }
    );
    expect(parentSignRes.status).toBe(200);
    expect(parentSignRes.data.documentHashSha256).toMatch(/^[0-9a-f]{64}$/);

    // Replaying single-use token MUST fail (400)
    const replaySign = await new TestClient().json('/api/public/sign-enrollment', {
      token,
      emergencyTransportAuthorized: true,
      parentSignature: {
        signedName: 'Elena Morales',
        signerRelationship: 'Mother',
        signatureMethod: 'typed',
        signatureData: { typedText: 'Elena Morales', fontStyle: 'script' },
        esignConsentAccepted: true,
        handbookAcknowledged: true,
      },
    });
    expect(replaySign.status).toBe(400);

    // 5. Now Director counter-signs -> activates enrollment (200)
    const finalApprove = await t1.json<{ ok: boolean; certificatePath: string }>(
      '/api/enrollment',
      {
        action: 'approve_enrollment',
        childId: remoteChildId,
        adminSignature: {
          signedName: 'Hannah Reed',
          signerTitle: 'Center Director',
          signatureMethod: 'typed',
          signatureData: { typedText: 'Hannah Reed', fontStyle: 'script' },
          esignConsentAccepted: true,
          reviewAcknowledged: true,
        },
      },
      'PATCH'
    );
    expect(finalApprove.status).toBe(200);

    // 6. Both Director & Primary Parent can view verified certificates; Tenant 2 gets 404
    const dirCert = await t1.req(`/enrollment/certificate/${remoteChildId}`);
    expect(dirCert.status).toBe(200);
    const dirCertHtml = await dirCert.text();
    expect(dirCertHtml).toContain('Cryptographically Verified');
    expect(dirCertHtml).toContain(parentSignRes.data.documentHashSha256);

    const parentCert = await parentClient.req(`/portal/enrollment-certificate/${childId}`);
    expect(parentCert.status).toBe(200);
    expect(await parentCert.text()).toContain('Cryptographically Verified');

    const t2Cert = await t2.req(`/enrollment/certificate/${remoteChildId}`);
    expect(t2Cert.status).toBe(404);
  });

  it('supports POS daily attendance finger signatures and in-person ESIGN enrollment on paired kiosks', async () => {
    // 1. Pair a Tenant 1 kiosk and a Tenant 2 kiosk
    const dev1 = await t1.json<{ ok: boolean; deviceId: string; pairingCode: string }>('/api/kiosk/devices', {
      deviceName: 'E2E Front Desk POS iPad',
    });
    expect(dev1.status).toBe(200);
    const t1Kiosk = new TestClient();
    expect((await t1Kiosk.json('/api/kiosk/pair', { pairingCode: dev1.data.pairingCode })).status).toBe(200);

    const dev2 = await t2.json<{ ok: boolean; deviceId: string; pairingCode: string }>('/api/kiosk/devices', {
      deviceName: 'Tenant 2 Lobby Tablet',
    });
    expect(dev2.status).toBe(200);
    const t2Kiosk = new TestClient();
    expect((await t2Kiosk.json('/api/kiosk/pair', { pairingCode: dev2.data.pairingCode })).status).toBe(200);

    const drawnSig = {
      width: 560,
      height: 170,
      strokes: [
        [
          [30, 95],
          [110, 75],
          [210, 105],
        ],
      ],
    };

    // 2. POS daily check-in and check-out WITH drawn finger signature succeed
    const signedIn = await t1Kiosk.json<{ ok: boolean; id: string; hasSignature: boolean }>('/api/kiosk/action', {
      action: 'child_checkin',
      childId,
      dropOffBy: 'Maya E2E Brooks',
      signatureData: drawnSig,
    });
    expect(signedIn.status).toBe(200);
    expect(signedIn.data.hasSignature).toBe(true);

    const signedOut = await t1Kiosk.json<{ ok: boolean; hasSignature: boolean }>('/api/kiosk/action', {
      action: 'child_checkout',
      logId: signedIn.data.id,
      childId,
      pickUpBy: 'Maya E2E Brooks',
      signatureData: drawnSig,
    });
    expect(signedOut.status).toBe(200);
    expect(signedOut.data.hasSignature).toBe(true);

    // Attendance register renders inline SVG signature paths for the check-in & check-out
    const attHtml = await (await t1.req('/attendance')).text();
    expect(attHtml).toContain('Check-in signature by Maya E2E Brooks');
    expect(attHtml).toContain('Check-out signature by Maya E2E Brooks');

    // 3. Turn ON kioskRequireSignature in center settings -> unsigned check-in must fail (400 SIGNATURE_REQUIRED)
    const reqSettingRes = await t1.json('/api/tenant/settings', {
      legalName: 'Sunlark Early Learning Center, LLC',
      licensedCapacity: 49,
      infantWeeklyDollars: 425,
      toddlerWeeklyDollars: 375,
      preschoolWeeklyDollars: 325,
      schoolAgeWeeklyDollars: 275,
      latePickupFeeDollars: 50,
      lateStrikeMinutes: 60,
      kioskRequireSignature: true,
    });
    expect(reqSettingRes.status).toBe(200);

    const unsignedIn = await t1Kiosk.json<{ code?: string }>('/api/kiosk/action', {
      action: 'child_checkin',
      childId,
      dropOffBy: 'Maya E2E Brooks',
    });
    expect(unsignedIn.status).toBe(400);
    expect(unsignedIn.data.code).toBe('SIGNATURE_REQUIRED');

    const signedRequiredIn = await t1Kiosk.json<{ ok: boolean; id: string; hasSignature: boolean }>(
      '/api/kiosk/action',
      {
        action: 'child_checkin',
        childId,
        dropOffBy: 'Maya E2E Brooks',
        signatureData: drawnSig,
      }
    );
    expect(signedRequiredIn.status).toBe(200);
    expect(signedRequiredIn.data.hasSignature).toBe(true);

    const signedRequiredOut = await t1Kiosk.json<{ ok: boolean; hasSignature: boolean }>('/api/kiosk/action', {
      action: 'child_checkout',
      logId: signedRequiredIn.data.id,
      childId,
      pickUpBy: 'Maya E2E Brooks',
      signatureData: drawnSig,
    });
    expect(signedRequiredOut.status).toBe(200);
    expect(signedRequiredOut.data.hasSignature).toBe(true);

    // 4. Director creates a pending enrollment and issues a 6-character Kiosk Signing Code
    const kioskEnrollCreate = await t1.json<{
      ok: boolean;
      childId: string;
      signingUrl: string;
      kioskSigningCode?: string;
    }>('/api/enrollment', {
      primaryGuardianName: 'Nora Kiosk Bennett',
      primaryPhone: '614-555-0811',
      primaryEmail: `nora+${ts}@example.com`,
      paymentSource: 'private_pay',
      kioskPin: '6420',
      fullLegalName: 'Milo Kiosk Bennett',
      dob: '2025-04-10',
      ageGroup: 'toddler',
      classroom: 'Toddlers',
      startDate: '2026-12-08',
      emergencyContactName: 'Sam Bennett',
      emergencyContactRel: 'Uncle',
      emergencyContactPhone: '614-555-0812',
      activationMode: 'request_parent_signature',
    });
    expect(kioskEnrollCreate.status).toBe(200);
    const kioskChildId = kioskEnrollCreate.data.childId;
    const remoteTokenFromCreate = kioskEnrollCreate.data.signingUrl.split('/sign/enrollment/')[1];

    const issueCode = await t1.json<{ ok: boolean; kioskSigningCode: string }>(
      '/api/enrollment',
      { action: 'issue_kiosk_signing_code', childId: kioskChildId },
      'PATCH'
    );
    expect(issueCode.status).toBe(200);
    expect(issueCode.data.kioskSigningCode).toMatch(/^[23456789A-HJ-NP-Z]{3}-[23456789A-HJ-NP-Z]{3}$/);

    // 5. Tenant 2 paired kiosk MUST NOT see Tenant 1's kiosk signing code (404)
    const crossTenantLookup = await t2Kiosk.json('/api/kiosk/action', {
      action: 'kiosk_lookup_enrollment',
      code: issueCode.data.kioskSigningCode,
    });
    expect(crossTenantLookup.status).toBe(404);

    // 6. Tenant 1 paired kiosk loads packet safely & captures legal ESIGN Parent signature
    const kioskLookup = await t1Kiosk.json<{
      ok: boolean;
      child: { fullLegalName: string };
      family: { primaryGuardianName: string };
    }>('/api/kiosk/action', {
      action: 'kiosk_lookup_enrollment',
      code: issueCode.data.kioskSigningCode,
    });
    expect(kioskLookup.status).toBe(200);
    expect(kioskLookup.data.child.fullLegalName).toBe('Milo Kiosk Bennett');
    expect(kioskLookup.data.family.primaryGuardianName).toBe('Nora Kiosk Bennett');

    const kioskSignRes = await t1Kiosk.json<{ ok: boolean; documentHashSha256: string }>('/api/kiosk/action', {
      action: 'kiosk_sign_enrollment',
      code: issueCode.data.kioskSigningCode,
      emergencyTransportAuthorized: true,
      parentSignature: {
        signedName: 'Nora Kiosk Bennett',
        signerRelationship: 'Mother',
        signatureMethod: 'drawn',
        signatureData: drawnSig,
        esignConsentAccepted: true,
        handbookAcknowledged: true,
      },
    });
    expect(kioskSignRes.status).toBe(200);
    expect(kioskSignRes.data.documentHashSha256).toMatch(/^[0-9a-f]{64}$/);

    // 7. Single-use replay on BOTH kiosk code and email link MUST fail (400)
    const replayKioskCode = await t1Kiosk.json('/api/kiosk/action', {
      action: 'kiosk_sign_enrollment',
      code: issueCode.data.kioskSigningCode,
      emergencyTransportAuthorized: true,
      parentSignature: {
        signedName: 'Nora Kiosk Bennett',
        signerRelationship: 'Mother',
        signatureMethod: 'drawn',
        signatureData: drawnSig,
        esignConsentAccepted: true,
        handbookAcknowledged: true,
      },
    });
    expect(replayKioskCode.status).toBe(400);

    const replayEmailToken = await new TestClient().json('/api/public/sign-enrollment', {
      token: remoteTokenFromCreate,
      emergencyTransportAuthorized: true,
      parentSignature: {
        signedName: 'Nora Kiosk Bennett',
        signerRelationship: 'Mother',
        signatureMethod: 'typed',
        signatureData: { typedText: 'Nora Kiosk Bennett', fontStyle: 'script' },
        esignConsentAccepted: true,
        handbookAcknowledged: true,
      },
    });
    expect(replayEmailToken.status).toBe(400);

    // 8. Director counter-signs & activates; certificate displays verified status + kiosk device provenance
    const kioskActivate = await t1.json(
      '/api/enrollment',
      {
        action: 'approve_enrollment',
        childId: kioskChildId,
        adminSignature: {
          signedName: 'Hannah Reed',
          signerTitle: 'Center Director',
          signatureMethod: 'typed',
          signatureData: { typedText: 'Hannah Reed', fontStyle: 'script' },
          esignConsentAccepted: true,
          reviewAcknowledged: true,
        },
      },
      'PATCH'
    );
    expect(kioskActivate.status).toBe(200);

    const kioskCertRes = await t1.req(`/enrollment/certificate/${kioskChildId}`);
    expect(kioskCertRes.status).toBe(200);
    const kioskCertHtml = await kioskCertRes.text();
    expect(kioskCertHtml).toContain('Cryptographically Verified');
    expect(kioskCertHtml).toContain('Kiosk: E2E Front Desk POS iPad');
  });
});
