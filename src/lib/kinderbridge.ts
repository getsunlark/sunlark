import Papa from 'papaparse';

/**
 * KinderConnect (Ohio CCTAP) CSV Import & KinderBridge API Adapter
 *
 * Day-1 Workflow (Zero Double-Entry):
 *   PFCC parents sign in/out on the free state-provided KinderSign tablet or KinderSmart QR.
 *   Admin exports weekly attendance from KinderConnect (ohiocctap.com) and drops the CSV here.
 *   This module normalizes the rows, matches scholars by KinderConnect ID or Full Name,
 *   checks against signed Attendance Days & Hours Agreements, and feeds PFCC copay rules.
 *
 * Future KinderBridge API Workflow:
 *   If KinderSystems grants certified KinderBridge API credentials to a Sunlark center,
 *   configure KINDERBRIDGE_API_URL + KINDERBRIDGE_PROVIDER_ID + KINDERBRIDGE_API_KEY via
 *   `wrangler secret put` and call `pushAttendanceToKinderBridge()`.
 */

export interface NormalizedKinderConnectRow {
  kinderConnectId: string;
  childName: string;
  serviceDate: string; // YYYY-MM-DD
  checkInTime: string | null; // HH:MM
  checkOutTime: string | null; // HH:MM
  absentType: 'absent' | 'pd_day' | null;
  sponsorName: string | null;
  rawRow: Record<string, string>;
}

function normalizeDate(val: string): string {
  const trimmed = val.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  // MM/DD/YYYY or M/D/YYYY
  const m = trimmed.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (m) {
    return `${m[3]}-${m[1].padStart(2, '0')}-${m[2].padStart(2, '0')}`;
  }
  return trimmed;
}

function normalizeTimeTo24h(val: string | undefined): string | null {
  if (!val) return null;
  const trimmed = val.trim().toLowerCase();
  if (!trimmed || trimmed === '-' || trimmed === 'n/a') return null;

  // Already HH:MM 24h
  if (/^\d{2}:\d{2}$/.test(trimmed)) return trimmed;

  // 12-hour format like "7:45 AM" or "6:15 p.m."
  const m = trimmed.match(/^(\d{1,2}):(\d{2})(?::\d{2})?\s*(a\.?m\.?|p\.?m\.?)$/);
  if (m) {
    let hour = Number(m[1]);
    const min = m[2];
    const isPm = m[3].startsWith('p');
    if (isPm && hour < 12) hour += 12;
    if (!isPm && hour === 12) hour = 0;
    return `${String(hour).padStart(2, '0')}:${min}`;
  }
  return null;
}

function pickField(row: Record<string, string>, candidates: string[]): string {
  const keys = Object.keys(row);
  for (const candidate of candidates) {
    const found = keys.find((k) => k.trim().toLowerCase().replace(/[^a-z0-9]/g, '') === candidate);
    if (found && row[found] !== undefined) return String(row[found]).trim();
  }
  return '';
}

export function parseKinderConnectCsv(csvText: string): {
  rows: NormalizedKinderConnectRow[];
  errors: string[];
} {
  const parsed = Papa.parse<Record<string, string>>(csvText.trim(), {
    header: true,
    skipEmptyLines: true,
  });

  const errors: string[] = parsed.errors.map((e) => `Row ${e.row ?? '?'}: ${e.message}`);
  const rows: NormalizedKinderConnectRow[] = [];

  for (const raw of parsed.data) {
    const kinderConnectId = pickField(raw, ['childid', 'kinderconnectid', 'caseid', 'participantid', 'id']);
    const firstName = pickField(raw, ['firstname', 'childfirstname']);
    const lastName = pickField(raw, ['lastname', 'childlastname']);
    const fullName =
      pickField(raw, ['childname', 'fullname', 'name', 'scholarname']) ||
      [firstName, lastName].filter(Boolean).join(' ');

    const rawDate = pickField(raw, ['servicedate', 'date', 'attendancedate']);
    const rawIn = pickField(raw, ['timein', 'checkin', 'intime', 'arrival', 'arrivaltime']);
    const rawOut = pickField(raw, ['timeout', 'checkout', 'outtime', 'departure', 'departuretime']);
    const rawStatus = pickField(raw, ['status', 'attendancetype', 'type', 'absent']).toLowerCase();
    const sponsorName = pickField(raw, ['sponsor', 'sponsorname', 'parent', 'guardian']) || null;

    if (!rawDate || (!fullName && !kinderConnectId)) {
      continue;
    }

    let absentType: 'absent' | 'pd_day' | null = null;
    if (rawStatus.includes('absent')) absentType = 'absent';
    else if (rawStatus.includes('pd') || rawStatus.includes('professional')) absentType = 'pd_day';

    rows.push({
      kinderConnectId,
      childName: fullName,
      serviceDate: normalizeDate(rawDate),
      checkInTime: absentType ? null : normalizeTimeTo24h(rawIn),
      checkOutTime: absentType ? null : normalizeTimeTo24h(rawOut),
      absentType,
      sponsorName,
      rawRow: raw,
    });
  }

  return { rows, errors };
}

export interface KinderBridgeConfig {
  apiUrl?: string;
  providerId?: string;
  apiKey?: string;
}

export function getKinderBridgeStatus(env: Partial<Record<string, string>>): {
  configured: boolean;
  mode: 'api_live' | 'csv_bridge';
  supportContact: string;
} {
  const configured = Boolean(env.KINDERBRIDGE_API_URL && env.KINDERBRIDGE_PROVIDER_ID && env.KINDERBRIDGE_API_KEY);
  return {
    configured,
    mode: configured ? 'api_live' : 'csv_bridge',
    supportContact: 'Ohio TAP Support: 1-833-866-1708 • SupportOH@kindersystems.com',
  };
}
