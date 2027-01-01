import { sqliteTable, text, integer, uniqueIndex, index } from 'drizzle-orm/sqlite-core';

// ============================================================================
// 1. BETTER AUTH CORE + ORGANIZATION (MULTI-TENANT) TABLES
// ============================================================================

export const user = sqliteTable('user', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  email: text('email').notNull().unique(),
  emailVerified: integer('email_verified', { mode: 'boolean' }).notNull().default(false),
  phoneNumber: text('phone_number').unique(),
  phoneNumberVerified: integer('phone_number_verified', { mode: 'boolean' }).default(false),
  image: text('image'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

export const session = sqliteTable('session', {
  id: text('id').primaryKey(),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  token: text('token').notNull().unique(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  activeOrganizationId: text('active_organization_id'),
});

export const account = sqliteTable('account', {
  id: text('id').primaryKey(),
  accountId: text('account_id').notNull(),
  providerId: text('provider_id').notNull(),
  userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
  accessToken: text('access_token'),
  refreshToken: text('refresh_token'),
  idToken: text('id_token'),
  accessTokenExpiresAt: integer('access_token_expires_at', { mode: 'timestamp_ms' }),
  refreshTokenExpiresAt: integer('refresh_token_expires_at', { mode: 'timestamp_ms' }),
  scope: text('scope'),
  password: text('password'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }).notNull(),
});

export const verification = sqliteTable('verification', {
  id: text('id').primaryKey(),
  identifier: text('identifier').notNull(),
  value: text('value').notNull(),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }),
  updatedAt: integer('updated_at', { mode: 'timestamp_ms' }),
});

export const organization = sqliteTable('organization', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  slug: text('slug').notNull().unique(),
  logo: text('logo'),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  metadata: text('metadata'),
});

export const member = sqliteTable(
  'member',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('member'), // owner | admin | staff | parent
    createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  },
  (t) => [index('idx_member_org_user').on(t.organizationId, t.userId)]
);

export const invitation = sqliteTable('invitation', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  role: text('role'),
  status: text('status').notNull().default('pending'),
  expiresAt: integer('expires_at', { mode: 'timestamp_ms' }).notNull(),
  createdAt: integer('created_at', { mode: 'timestamp_ms' }).notNull(),
  inviterId: text('inviter_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
});

// ============================================================================
// 2. TENANT DAYCARE CONFIGURATION & ZERO-TRUST KIOSK DEVICES
// ============================================================================

export const tenantSettings = sqliteTable('tenant_settings', {
  organizationId: text('organization_id').primaryKey().references(() => organization.id, { onDelete: 'cascade' }),
  legalName: text('legal_name').notNull(),
  tagline: text('tagline').notNull().default('Licensed Childcare Operations'),
  licenseNumber: text('license_number').notNull().default(''),
  licensedCapacity: integer('licensed_capacity').notNull().default(49),
  stateCode: text('state_code').notNull().default('OH'),
  timezone: text('timezone').notNull().default('America/New_York'),
  compliancePreset: text('compliance_preset').notNull().default('ohio_dcy'),
  classroomRatiosJson: text('classroom_ratios_json'),
  address: text('address').notNull().default(''),
  phone: text('phone').notNull().default(''),
  email: text('email').notNull().default(''),
  administratorName: text('administrator_name').notNull().default(''),
  ownerName: text('owner_name').notNull().default(''),
  operatingHours: text('operating_hours').notNull().default('Monday–Saturday, 6:00 a.m.–12:00 midnight'),
  primaryColor: text('primary_color').notNull().default('#0F4C5C'),
  secondaryColor: text('secondary_color').notNull().default('#692b85'),
  accentColor: text('accent_color').notNull().default('#f5c543'),
  logoUrl: text('logo_url').notNull().default(''),
  infantWeeklyCents: integer('infant_weekly_cents').notNull().default(42500),
  toddlerWeeklyCents: integer('toddler_weekly_cents').notNull().default(37500),
  preschoolWeeklyCents: integer('preschool_weekly_cents').notNull().default(32500),
  schoolAgeWeeklyCents: integer('school_age_weekly_cents').notNull().default(27500),
  schoolAgeBreakWeeklyCents: integer('school_age_break_weekly_cents').notNull().default(30000),
  infantHourlyCents: integer('infant_hourly_cents').notNull().default(1600),
  toddlerHourlyCents: integer('toddler_hourly_cents').notNull().default(1600),
  preschoolHourlyCents: integer('preschool_hourly_cents').notNull().default(1300),
  schoolAgeHourlyCents: integer('school_age_hourly_cents').notNull().default(1100),
  weeklyIncludedHours: integer('weekly_included_hours').notNull().default(45),
  latePickupFeeCents: integer('late_pickup_fee_cents').notNull().default(5000),
  latePaymentFeeCents: integer('late_payment_fee_cents').notNull().default(5000),
  nsfFeeCents: integer('nsf_fee_cents').notNull().default(5000),
  lateStrikeMinutes: integer('late_strike_minutes').notNull().default(60),
  kioskRequireSignature: integer('kiosk_require_signature', { mode: 'boolean' }).notNull().default(false),
  kinderBridgeProviderId: text('kinder_bridge_provider_id'),
  kinderBridgeEnabled: integer('kinder_bridge_enabled', { mode: 'boolean' }).notNull().default(false),
  updatedAt: text('updated_at').notNull(),
});

export const kioskDevices = sqliteTable(
  'kiosk_devices',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    deviceName: text('device_name').notNull(),
    pairingCodeHash: text('pairing_code_hash'),
    pairingExpiresAt: text('pairing_expires_at'),
    tokenHash: text('token_hash'),
    pairedAt: text('paired_at'),
    lastSeenAt: text('last_seen_at'),
    isRevoked: integer('is_revoked', { mode: 'boolean' }).notNull().default(false),
    createdByUserId: text('created_by_user_id').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_kiosk_org').on(t.organizationId)]
);

// ============================================================================
// 3. MULTI-TENANT FAMILIES, SCHOLARS, AGREEMENTS & ATTENDANCE
// ============================================================================

export const families = sqliteTable(
  'families',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    linkedUserId: text('linked_user_id').references(() => user.id, { onDelete: 'set null' }),
    primaryGuardianName: text('primary_guardian_name').notNull(),
    primaryRelationship: text('primary_relationship').notNull().default('Mother'),
    primaryPhone: text('primary_phone').notNull(),
    cellPhone: text('cell_phone'),
    smsOptIn: integer('sms_opt_in', { mode: 'boolean' }).notNull().default(false),
    contactConfirmedAt: text('contact_confirmed_at'),
    primaryEmail: text('primary_email'),
    normalizedPhone: text('normalized_phone'),
    normalizedEmail: text('normalized_email'),
    secondaryGuardianName: text('secondary_guardian_name'),
    secondaryPhone: text('secondary_phone'),
    address: text('address'),
    paymentSource: text('payment_source', { enum: ['private_pay', 'pfcc'] }).notNull().default('private_pay'),
    billingFrequency: text('billing_frequency', { enum: ['weekly', 'hourly'] }).notNull().default('weekly'),
    pfccCaseNumber: text('pfcc_case_number'),
    pfccWeeklyCopayCents: integer('pfcc_weekly_copay_cents').notNull().default(0),
    stripeConnectCustomerId: text('stripe_connect_customer_id'),
    kioskPin: text('kiosk_pin').notNull(),
    status: text('status', { enum: ['pending', 'active', 'waitlist', 'inactive'] }).notNull().default('active'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_families_org').on(t.organizationId)]
);

export const children = sqliteTable(
  'children',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    familyId: text('family_id').notNull().references(() => families.id, { onDelete: 'cascade' }),
    fullLegalName: text('full_legal_name').notNull(),
    preferredName: text('preferred_name'),
    dob: text('dob').notNull(),
    ageGroup: text('age_group', { enum: ['infant', 'toddler', 'preschool', 'school_age'] }).notNull(),
    billingPlan: text('billing_plan', { enum: ['weekly', 'hourly'] }),
    customWeeklyCents: integer('custom_weekly_cents'),
    customHourlyCents: integer('custom_hourly_cents'),
    weeklyIncludedHours: integer('weekly_included_hours'),
    classroom: text('classroom').notNull(),
    startDate: text('start_date').notNull(),
    kinderConnectId: text('kinder_connect_id'),
    allergies: text('allergies'),
    chronicConditions: text('chronic_conditions'),
    hasHealthPlan: integer('has_health_plan', { mode: 'boolean' }).notNull().default(false),
    immunizationStatus: text('immunization_status', { enum: ['complete', 'pending_30d', 'exempt'] })
      .notNull()
      .default('pending_30d'),
    immunizationDueDate: text('immunization_due_date'),
    emergencyTransportAuthorized: integer('emergency_transport_authorized', { mode: 'boolean' }).notNull().default(true),
    emergencyTransportDeclinedAction: text('emergency_transport_declined_action'),
    eveningCareNeeded: integer('evening_care_needed', { mode: 'boolean' }).notNull().default(false),
    schoolName: text('school_name'),
    schoolGrade: text('school_grade'),
    enrollmentDetailsJson: text('enrollment_details_json'),
    annualReviewDate: text('annual_review_date'),
    late60MinStrikes: integer('late_60_min_strikes').notNull().default(0),
    photoConsentStatus: text('photo_consent_status', { enum: ['pending', 'granted', 'declined'] }).notNull().default('pending'),
    photoConsentSignedAt: text('photo_consent_signed_at'),
    photoConsentSignedBy: text('photo_consent_signed_by'),
    medicalStatementExpiresAt: text('medical_statement_expires_at'),
    hasHealthCarePlan01236: integer('has_health_care_plan_01236', { mode: 'boolean' }).notNull().default(false),
    sutqScreeningDueAt: text('sutq_screening_due_at'),
    status: text('status', { enum: ['pending_review', 'active', 'waitlist', 'disenrolled'] }).notNull().default('active'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_children_org').on(t.organizationId), index('idx_children_family').on(t.familyId)]
);

export const authorizedPickups = sqliteTable(
  'authorized_pickups',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    childId: text('child_id').notNull().references(() => children.id, { onDelete: 'cascade' }),
    fullName: text('full_name').notNull(),
    relationship: text('relationship').notNull(),
    phone: text('phone').notNull(),
    isEmergencyContact: integer('is_emergency_contact', { mode: 'boolean' }).notNull().default(false),
    isRestricted: integer('is_restricted', { mode: 'boolean' }).notNull().default(false),
    notes: text('notes'),
  },
  (t) => [index('idx_pickups_org_child').on(t.organizationId, t.childId)]
);

export const attendanceAgreements = sqliteTable(
  'attendance_agreements',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    childId: text('child_id').notNull().references(() => children.id, { onDelete: 'cascade' }),
    agreementType: text('agreement_type', { enum: ['initial', 'replacement'] }).notNull().default('initial'),
    effectiveDate: text('effective_date').notNull(),
    endDate: text('end_date'),
    weeklyScheduledHours: integer('weekly_scheduled_hours').notNull().default(45),
    scheduleJson: text('schedule_json').notNull(),
    parentSignedName: text('parent_signed_name'),
    parentSignedAt: text('parent_signed_at'),
    adminSignedName: text('admin_signed_name'),
    adminSignedAt: text('admin_signed_at'),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_agreements_org_child').on(t.organizationId, t.childId)]
);

export const attendanceLogs = sqliteTable(
  'attendance_logs',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    childId: text('child_id').notNull().references(() => children.id, { onDelete: 'cascade' }),
    serviceDate: text('service_date').notNull(),
    checkInAt: text('check_in_at'),
    checkOutAt: text('check_out_at'),
    dropOffBy: text('drop_off_by'),
    pickUpBy: text('pick_up_by'),
    checkInSignatureJson: text('check_in_signature_json'),
    checkInDeviceId: text('check_in_device_id'),
    checkOutSignatureJson: text('check_out_signature_json'),
    checkOutDeviceId: text('check_out_device_id'),
    source: text('source', { enum: ['kiosk', 'kinderconnect_csv', 'kinderbridge_api', 'manual'] }).notNull().default('kiosk'),
    scheduledLatestPickup: text('scheduled_latest_pickup'),
    lateMinutes: integer('late_minutes').notNull().default(0),
    lateFeeApplied: integer('late_fee_applied', { mode: 'boolean' }).notNull().default(false),
    late60MinStrike: integer('late_60_min_strike', { mode: 'boolean' }).notNull().default(false),
    absentType: text('absent_type', { enum: ['absent', 'pd_day'] }),
    notes: text('notes'),
    loggedBy: text('logged_by'),
    updatedBy: text('updated_by'),
    updatedAt: text('updated_at'),
  },
  (t) => [
    index('idx_att_org_date').on(t.organizationId, t.serviceDate),
    index('idx_att_org_child').on(t.organizationId, t.childId),
  ]
);

export const childIncidentLogs = sqliteTable(
  'child_incident_logs',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    childId: text('child_id').notNull().references(() => children.id, { onDelete: 'cascade' }),
    incidentDate: text('incident_date').notNull(),
    incidentType: text('incident_type', {
      enum: ['injury', 'illness', 'late_pickup_warning', 'disenrollment_notice', 'behavioral'],
    }).notNull(),
    description: text('description').notNull(),
    actionTaken: text('action_taken').notNull(),
    parentNotifiedAt: text('parent_notified_at'),
    reportedBy: text('reported_by').notNull(),
    dcyReportRequired: integer('dcy_report_required', { mode: 'boolean' }).notNull().default(false),
    evidenceR2Key: text('evidence_r2_key'),
    evidenceMime: text('evidence_mime'),
    evidenceSizeBytes: integer('evidence_size_bytes').notNull().default(0),
    evidencePolicyAcknowledged: integer('evidence_policy_acknowledged', { mode: 'boolean' }).notNull().default(false),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_incidents_org').on(t.organizationId)]
);

// Foundation for upcoming Parent SMS & per-child communication thread
export const childCommunications = sqliteTable(
  'child_communications',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    childId: text('child_id').notNull().references(() => children.id, { onDelete: 'cascade' }),
    channel: text('channel', { enum: ['note', 'sms', 'email', 'phone'] }).notNull().default('note'),
    direction: text('direction', { enum: ['outbound', 'inbound', 'internal'] }).notNull().default('internal'),
    body: text('body').notNull(),
    authorName: text('author_name').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_comm_org_child').on(t.organizationId, t.childId)]
);

// ============================================================================
// 4. STAFF, STATE COMPLIANCE LOGS & TIME TRACKING
// ============================================================================

export const employees = sqliteTable(
  'employees',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    linkedUserId: text('linked_user_id').references(() => user.id, { onDelete: 'set null' }),
    fullName: text('full_name').notNull(),
    role: text('role', {
      enum: ['administrator', 'lead_teacher', 'assistant', 'child_care_staff', 'substitute', 'kitchen', 'office'],
    }).notNull(),
    assignedClassroom: text('assigned_classroom').notNull(),
    phone: text('phone').notNull(),
    email: text('email'),
    hourlyRateCents: integer('hourly_rate_cents').notNull().default(1800),
    kioskPin: text('kiosk_pin').notNull(),
    oprId: text('opr_id'),
    dcyPreliminaryApproved: integer('dcy_preliminary_approved', { mode: 'boolean' }).notNull().default(false),
    dcyEligibleAlone: integer('dcy_eligible_alone', { mode: 'boolean' }).notNull().default(false),
    bciFbiStatus: text('bci_fbi_status', { enum: ['pending', 'cleared', 'expired'] }).notNull().default('pending'),
    bciFbiDate: text('bci_fbi_date'),
    tbVerified: integer('tb_verified', { mode: 'boolean' }).notNull().default(false),
    mmrTdapVerified: integer('mmr_tdap_verified', { mode: 'boolean' }).notNull().default(false),
    cprExpiresAt: text('cpr_expires_at'),
    eprpReviewedAt: text('eprp_reviewed_at'),
    handbookSignedAt: text('handbook_signed_at'),
    status: text('status', { enum: ['onboarding', 'active', 'inactive'] }).notNull().default('onboarding'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_employees_org').on(t.organizationId)]
);

export const staffComplianceLogs = sqliteTable(
  'staff_compliance_logs',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    employeeId: text('employee_id').notNull().references(() => employees.id, { onDelete: 'cascade' }),
    category: text('category', {
      enum: ['background_check', 'opr_verification', 'cpr_first_aid', 'tb_immunization', 'eprp_annual', 'handbook', 'training'],
    }).notNull(),
    status: text('status', { enum: ['verified', 'pending', 'expired', 'revoked'] }).notNull().default('verified'),
    effectiveDate: text('effective_date').notNull(),
    expiresAt: text('expires_at'),
    verifiedBy: text('verified_by').notNull(),
    notes: text('notes'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_compliance_org_emp').on(t.organizationId, t.employeeId)]
);

export const employeeTimeLogs = sqliteTable(
  'employee_time_logs',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    employeeId: text('employee_id').notNull().references(() => employees.id, { onDelete: 'cascade' }),
    shiftDate: text('shift_date').notNull(),
    clockInAt: text('clock_in_at').notNull(),
    clockOutAt: text('clock_out_at'),
    classroom: text('classroom').notNull(),
    handoffNotes: text('handoff_notes'),
    totalMinutes: integer('total_minutes').notNull().default(0),
    source: text('source', { enum: ['kiosk', 'manual'] }).notNull().default('kiosk'),
    loggedBy: text('logged_by'),
    updatedBy: text('updated_by'),
    updatedAt: text('updated_at'),
  },
  (t) => [index('idx_time_org_date').on(t.organizationId, t.shiftDate)]
);

// ============================================================================
// 5. BILLING, RECEIPTS & MULTI-TENANT DOUBLE-ENTRY GENERAL LEDGER
// ============================================================================

export const invoices = sqliteTable(
  'invoices',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    invoiceNumber: text('invoice_number').notNull(),
    familyId: text('family_id').notNull().references(() => families.id, { onDelete: 'cascade' }),
    periodStart: text('period_start').notNull(),
    periodEnd: text('period_end').notNull(),
    dueDate: text('due_date').notNull(),
    billingType: text('billing_type', {
      enum: ['private_weekly', 'private_hourly', 'pfcc_copay', 'pfcc_state', 'fee'],
    }).notNull(),
    subtotalCents: integer('subtotal_cents').notNull().default(0),
    feesCents: integer('fees_cents').notNull().default(0),
    creditsCents: integer('credits_cents').notNull().default(0),
    totalCents: integer('total_cents').notNull().default(0),
    paidCents: integer('paid_cents').notNull().default(0),
    status: text('status', { enum: ['draft', 'open', 'partial', 'paid', 'waived', 'void'] }).notNull().default('open'),
    stripeInvoiceId: text('stripe_invoice_id'),
    stripeInvoiceNumber: text('stripe_invoice_number'),
    stripeInvoiceStatus: text('stripe_invoice_status'),
    stripeHostedInvoiceUrl: text('stripe_hosted_invoice_url'),
    stripeInvoicePdf: text('stripe_invoice_pdf'),
    stripeSentAt: text('stripe_sent_at'),
    stripeSyncError: text('stripe_sync_error'),
    deliveryChannel: text('delivery_channel'),
    lastDeliveredAt: text('last_delivered_at'),
    lastEmailMessageId: text('last_email_message_id'),
    notes: text('notes'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('idx_invoices_org_num').on(t.organizationId, t.invoiceNumber),
    index('idx_invoices_org_fam').on(t.organizationId, t.familyId),
  ]
);

export const invoiceItems = sqliteTable('invoice_items', {
  id: text('id').primaryKey(),
  organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
  invoiceId: text('invoice_id').notNull().references(() => invoices.id, { onDelete: 'cascade' }),
  childId: text('child_id').references(() => children.id, { onDelete: 'set null' }),
  description: text('description').notNull(),
  quantity: integer('quantity').notNull().default(1),
  unitPriceCents: integer('unit_price_cents').notNull(),
  amountCents: integer('amount_cents').notNull(),
  accountCode: text('account_code').notNull().default('4000'),
});

export const payments = sqliteTable(
  'payments',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    receiptNumber: text('receipt_number').notNull(),
    invoiceId: text('invoice_id').notNull().references(() => invoices.id, { onDelete: 'cascade' }),
    familyId: text('family_id').notNull().references(() => families.id, { onDelete: 'cascade' }),
    amountCents: integer('amount_cents').notNull(),
    paymentMethod: text('payment_method', {
      enum: ['cash', 'check', 'card', 'ach', 'zelle', 'pfcc_state_eft'],
    }).notNull(),
    referenceNumber: text('reference_number'),
    receivedBy: text('received_by').notNull(),
    paidAt: text('paid_at').notNull(),
    notes: text('notes'),
  },
  (t) => [uniqueIndex('idx_payments_org_rcp').on(t.organizationId, t.receiptNumber)]
);

export const schoolBreakPeriods = sqliteTable(
  'school_break_periods',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    startDate: text('start_date').notNull(),
    endDate: text('end_date').notNull(),
    weeklyRateCents: integer('weekly_rate_cents'),
    notes: text('notes'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_school_breaks_org_dates').on(t.organizationId, t.startDate, t.endDate)]
);

export const ledgerAccounts = sqliteTable(
  'ledger_accounts',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    code: text('code').notNull(),
    name: text('name').notNull(),
    type: text('type', { enum: ['asset', 'liability', 'equity', 'revenue', 'expense'] }).notNull(),
    normalBalance: text('normal_balance', { enum: ['debit', 'credit'] }).notNull(),
  },
  (t) => [uniqueIndex('idx_ledger_org_code').on(t.organizationId, t.code)]
);

export const journalEntries = sqliteTable(
  'journal_entries',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    entryDate: text('entry_date').notNull(),
    memo: text('memo').notNull(),
    sourceType: text('source_type', { enum: ['invoice', 'payment', 'expense', 'adjustment'] }).notNull(),
    sourceId: text('source_id'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_je_org_date').on(t.organizationId, t.entryDate)]
);

export const journalLines = sqliteTable(
  'journal_lines',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    entryId: text('entry_id').notNull().references(() => journalEntries.id, { onDelete: 'cascade' }),
    accountCode: text('account_code').notNull(),
    debitCents: integer('debit_cents').notNull().default(0),
    creditCents: integer('credit_cents').notNull().default(0),
    description: text('description'),
  },
  (t) => [index('idx_jl_org_entry').on(t.organizationId, t.entryId)]
);

export const dailyCareLogs = sqliteTable(
  'daily_care_logs',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    childId: text('child_id').notNull().references(() => children.id, { onDelete: 'cascade' }),
    serviceDate: text('service_date').notNull(),
    loggedAt: text('logged_at').notNull(),
    category: text('category', {
      enum: ['meal_bottle', 'diaper_potty', 'nap', 'medication', 'activity_note', 'safe_sleep'],
    }).notNull(),
    summary: text('summary').notNull(),
    photoMime: text('photo_mime'),
    photoBase64: text('photo_base64'),
    photoR2Key: text('photo_r2_key'),
    photoSizeBytes: integer('photo_size_bytes').notNull().default(0),
    loggedBy: text('logged_by').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_care_org_date').on(t.organizationId, t.serviceDate)]
);

export const familyMembers = sqliteTable(
  'family_members',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    familyId: text('family_id').notNull().references(() => families.id, { onDelete: 'cascade' }),
    userId: text('user_id').references(() => user.id, { onDelete: 'set null' }),
    fullName: text('full_name').notNull(),
    relationship: text('relationship').notNull(),
    email: text('email'),
    phone: text('phone'),
    normalizedPhone: text('normalized_phone'),
    normalizedEmail: text('normalized_email'),
    accessLevel: text('access_level', { enum: ['co_parent', 'family_viewer'] }).notNull().default('family_viewer'),
    inviteToken: text('invite_token').notNull().unique(),
    status: text('status', { enum: ['pending', 'active', 'revoked'] }).notNull().default('pending'),
    invitedBy: text('invited_by').notNull(),
    createdAt: text('created_at').notNull(),
    acceptedAt: text('accepted_at'),
  },
  (t) => [
    index('idx_fm_org_family').on(t.organizationId, t.familyId),
    index('idx_fm_org_user').on(t.organizationId, t.userId),
  ]
);

export const magicLinkTokens = sqliteTable(
  'magic_link_tokens',
  {
    tokenHash: text('token_hash').primaryKey(),
    email: text('email').notNull(),
    expiresAt: text('expires_at').notNull(),
    consumedAt: text('consumed_at'),
    ipHash: text('ip_hash'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_magic_email_created').on(t.email, t.createdAt)]
);

// ============================================================================
// 6. SAAS BILLING, ENTITLEMENTS, USAGE LEDGER & STRIPE WEBHOOK IDEMPOTENCY
// ============================================================================

export const subscriptions = sqliteTable(
  'subscriptions',
  {
    organizationId: text('organization_id').primaryKey().references(() => organization.id, { onDelete: 'cascade' }),
    planKey: text('plan_key', { enum: ['starter_monthly', 'core_monthly', 'core_annual'] })
      .notNull()
      .default('core_monthly'),
    status: text('status', {
      enum: ['trialing', 'active', 'past_due', 'canceled', 'unpaid', 'incomplete'],
    })
      .notNull()
      .default('trialing'),
    stripeCustomerId: text('stripe_customer_id'),
    stripeSubscriptionId: text('stripe_subscription_id'),
    stripePriceId: text('stripe_price_id'),
    trialStartedAt: text('trial_started_at').notNull(),
    trialEndsAt: text('trial_ends_at').notNull(),
    currentPeriodStart: text('current_period_start'),
    currentPeriodEnd: text('current_period_end'),
    gracePeriodEndsAt: text('grace_period_ends_at'),
    cancelAtPeriodEnd: integer('cancel_at_period_end', { mode: 'boolean' }).notNull().default(false),
    lastStripeEventCreated: integer('last_stripe_event_created').notNull().default(0),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [
    index('idx_subscriptions_stripe_customer').on(t.stripeCustomerId),
    index('idx_subscriptions_stripe_sub').on(t.stripeSubscriptionId),
  ]
);

export const addonEntitlements = sqliteTable(
  'addon_entitlements',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    addonKey: text('addon_key', { enum: ['sms', 'vault', 'autopay'] }).notNull(),
    status: text('status', { enum: ['active', 'inactive', 'past_due', 'canceled'] })
      .notNull()
      .default('inactive'),
    stripeSubscriptionItemId: text('stripe_subscription_item_id'),
    stripePriceId: text('stripe_price_id'),
    quantity: integer('quantity').notNull().default(1),
    creditsRemaining: integer('credits_remaining').notNull().default(0),
    creditsMonthlyAllotment: integer('credits_monthly_allotment').notNull().default(0),
    quotaBytes: integer('quota_bytes').notNull().default(0),
    activatedAt: text('activated_at'),
    updatedAt: text('updated_at').notNull(),
  },
  (t) => [uniqueIndex('idx_addon_org_key').on(t.organizationId, t.addonKey)]
);

export const usageLedger = sqliteTable(
  'usage_ledger',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    metricKey: text('metric_key', { enum: ['sms_credit', 'storage_bytes', 'active_children'] }).notNull(),
    delta: integer('delta').notNull(),
    balanceAfter: integer('balance_after').notNull().default(0),
    referenceType: text('reference_type'),
    referenceId: text('reference_id'),
    metadataJson: text('metadata_json'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_usage_org_metric_created').on(t.organizationId, t.metricKey, t.createdAt)]
);

export const stripeEvents = sqliteTable(
  'stripe_events',
  {
    eventId: text('event_id').primaryKey(),
    eventType: text('event_type').notNull(),
    eventCreated: integer('event_created').notNull(),
    organizationId: text('organization_id'),
    status: text('status', { enum: ['processed', 'ignored_stale', 'failed'] })
      .notNull()
      .default('processed'),
    processedAt: text('processed_at').notNull(),
  },
  (t) => [index('idx_stripe_events_org').on(t.organizationId, t.eventCreated)]
);

// ============================================================================
// 7. OHIO COMPLIANCE SAFETY DRILLS, 2-WAY FAMILY MESSAGING & CARE REACTIONS
// ============================================================================

export const safetyDrills = sqliteTable(
  'safety_drills',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    drillType: text('drill_type', { enum: ['fire', 'tornado', 'lockdown'] }).notNull(),
    drillDate: text('drill_date').notNull(),
    drillTime: text('drill_time').notNull(),
    childrenCount: integer('children_count').notNull().default(0),
    staffCount: integer('staff_count').notNull().default(0),
    durationSeconds: integer('duration_seconds'),
    conductedBy: text('conducted_by').notNull(),
    notes: text('notes'),
    evidenceR2Key: text('evidence_r2_key'),
    evidenceMime: text('evidence_mime'),
    evidenceSizeBytes: integer('evidence_size_bytes').notNull().default(0),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_safety_drills_org_date').on(t.organizationId, t.drillDate)]
);

export const familyMessages = sqliteTable(
  'family_messages',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    familyId: text('family_id').notNull().references(() => families.id, { onDelete: 'cascade' }),
    childId: text('child_id').references(() => children.id, { onDelete: 'set null' }),
    senderRole: text('sender_role', { enum: ['parent', 'staff', 'director'] }).notNull(),
    senderName: text('sender_name').notNull(),
    body: text('body').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (t) => [index('idx_family_messages_org_fam').on(t.organizationId, t.familyId, t.createdAt)]
);

export const careLogReactions = sqliteTable(
  'care_log_reactions',
  {
    id: text('id').primaryKey(),
    organizationId: text('organization_id').notNull().references(() => organization.id, { onDelete: 'cascade' }),
    careLogId: text('care_log_id').notNull().references(() => dailyCareLogs.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull().references(() => user.id, { onDelete: 'cascade' }),
    userName: text('user_name').notNull(),
    reaction: text('reaction').notNull().default('heart'),
    createdAt: text('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('idx_care_reactions_log_user').on(t.careLogId, t.userId),
    index('idx_care_reactions_org_log').on(t.organizationId, t.careLogId),
  ]
);

export * from './vault-schema';
export * from './hiring-schema';
export * from './enrollment-esign-schema';
