import { z } from 'zod';
import {
  detectAndValidateDocumentBytes,
  extractDocxText,
  extractPdfContent,
} from './document-parser';
import { fetchWithTimeout } from './http';
import type { WeeklyScheduleMap } from './rules';

export type FieldConfidence = 'high' | 'medium' | 'low';

export interface ExtractedPickup {
  fullName: string;
  relationship: string;
  phone: string;
}

export const ExtractedPickupSchema = z.object({
  fullName: z.string().min(1),
  relationship: z.string().default('Authorized Pickup'),
  phone: z.string().default(''),
});

export const ExtractedEnrollmentFieldsSchema = z.object({
  fullLegalName: z.string().optional(),
  preferredName: z.string().optional(),
  dob: z.string().optional(),
  startDate: z.string().optional(),
  ageGroup: z.enum(['infant', 'toddler', 'preschool', 'school_age']).optional(),
  schoolName: z.string().optional(),
  schoolGrade: z.string().optional(),
  address: z.string().optional(),
  childStreetAddress: z.string().optional(),
  childCityStateZip: z.string().optional(),

  primaryGuardianName: z.string().optional(),
  primaryRelationship: z.string().optional(),
  primaryPhone: z.string().optional(),
  cellPhone: z.string().optional(),
  primaryEmail: z.string().optional(),
  guardianWorkSchoolName: z.string().optional(),
  guardianWorkSchoolPhone: z.string().optional(),

  secondaryGuardianName: z.string().optional(),
  secondaryRelationship: z.string().optional(),
  secondaryPhone: z.string().optional(),
  secondaryEmail: z.string().optional(),

  emergencyContactName: z.string().optional(),
  emergencyContactRel: z.string().optional(),
  emergencyContactPhone: z.string().optional(),
  emergencyContactReleaseAllowed: z.boolean().optional(),

  secondaryEmergencyName: z.string().optional(),
  secondaryEmergencyRel: z.string().optional(),
  secondaryEmergencyPhone: z.string().optional(),

  additionalPickups: z.array(ExtractedPickupSchema).optional(),
  custodyOrderStatus: z.enum(['none_known', 'copies_attached', 'will_provide_before_care']).optional(),

  hasChronicCondition: z.boolean().optional(),
  allergies: z.string().optional(),
  chronicConditions: z.string().optional(),
  medicationExpected: z.enum(['yes', 'no', 'unsure']).optional(),

  childRoutines: z.string().optional(),
  accommodations: z.string().optional(),
  individualizedServices: z.boolean().optional(),
  serviceProviderDetails: z.string().optional(),

  earliestDropOff: z.string().optional(),
  latestPickUp: z.string().optional(),
  saturdayCare: z.boolean().optional(),
  weeklySchedule: z
    .record(
      z.string(),
      z.object({
        attending: z.boolean(),
        earliest: z.string(),
        latest: z.string(),
      })
    )
    .optional(),

  paymentSource: z.enum(['private_pay', 'pfcc']).optional(),
  pfccCaseNumber: z.string().optional(),
  kinderConnectId: z.string().optional(),
  eveningCareNeeded: z.boolean().optional(),

  emergencyTransportAuthorized: z.boolean().optional(),
  emergencyTransportDeclinedAction: z.string().optional(),
});

export type ExtractedEnrollmentFields = z.infer<typeof ExtractedEnrollmentFieldsSchema>;

export interface ExtractedEnrollmentResult {
  ok: true;
  status: 'extracted' | 'partial' | 'needs_manual_review';
  extractionMethod:
    | 'pdf_acroform'
    | 'pdf_text'
    | 'docx_xml'
    | 'plain_text'
    | 'ai_vision'
    | 'none_ocr_unconfigured';
  fileName: string;
  mimeType: string;
  pageCount: number;
  fields: ExtractedEnrollmentFields;
  confidence: Record<string, FieldConfidence>;
  warnings: string[];
  extractedFieldCount: number;
}

export interface ExtractionErrorResult {
  ok: false;
  error: string;
  statusCode: number;
}

// ============================================================================
// NORMALIZERS
// ============================================================================

const MONTHS: Record<string, number> = {
  jan: 1, january: 1,
  feb: 2, february: 2,
  mar: 3, march: 3,
  apr: 4, april: 4,
  may: 5,
  jun: 6, june: 6,
  jul: 7, july: 7,
  aug: 8, august: 8,
  sep: 9, sept: 9, september: 9,
  oct: 10, october: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
};

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function isValidYmd(y: number, m: number, d: number): boolean {
  if (y < 1920 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

export function normalizeDateToIso(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  if (!s) return undefined;

  // YYYY-MM-DD
  let m = /\b(19\d{2}|20\d{2})-(\d{1,2})-(\d{1,2})\b/.exec(s);
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (isValidYmd(y, mo, d)) return `${y}-${pad2(mo)}-${pad2(d)}`;
  }

  // MM/DD/YYYY or MM-DD-YYYY or M/D/YY
  m = /\b(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})\b/.exec(s);
  if (m) {
    const mo = Number(m[1]);
    const d = Number(m[2]);
    let y = Number(m[3]);
    if (m[3].length === 2) {
      y = y <= 40 ? 2000 + y : 1900 + y;
    }
    if (isValidYmd(y, mo, d)) return `${y}-${pad2(mo)}-${pad2(d)}`;
  }

  // Month D, YYYY
  m = /\b([A-Za-z]+)\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(19\d{2}|20\d{2})\b/.exec(s);
  if (m) {
    const mo = MONTHS[m[1].toLowerCase()];
    const d = Number(m[2]);
    const y = Number(m[3]);
    if (mo && isValidYmd(y, mo, d)) return `${y}-${pad2(mo)}-${pad2(d)}`;
  }

  return undefined;
}

export function normalizeTimeTo24h(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  if (!s) return undefined;

  const m = /\b(\d{1,2}):(\d{2})\s*(a\.?m\.?|p\.?m\.?|am|pm|a|p)?\b/i.exec(s);
  if (m) {
    let h = Number(m[1]);
    const min = Number(m[2]);
    const meridiem = (m[3] || '').replace(/\./g, '').toLowerCase();
    if (min < 0 || min > 59 || h > 23) return undefined;
    if (meridiem.startsWith('p')) {
      if (h < 12) h += 12;
    } else if (meridiem.startsWith('a')) {
      if (h === 12) h = 0;
    }
    return `${pad2(h)}:${pad2(min)}`;
  }

  // Hour only with am/pm like "7 am" or "5pm"
  const hm = /\b(\d{1,2})\s*(a\.?m\.?|p\.?m\.?|am|pm)\b/i.exec(s);
  if (hm) {
    let h = Number(hm[1]);
    const meridiem = hm[2].replace(/\./g, '').toLowerCase();
    if (h < 1 || h > 12) return undefined;
    if (meridiem.startsWith('p') && h < 12) h += 12;
    if (meridiem.startsWith('a') && h === 12) h = 0;
    return `${pad2(h)}:00`;
  }

  return undefined;
}

export function extractUsPhone(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const m = /(?:\+?1[-.\s]?)?\(?(\d{3})\)?[-.\s]*(\d{3})[-.\s]*(\d{4})/.exec(raw);
  if (!m) return undefined;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

export function splitNameAndRelationship(
  raw: string | null | undefined,
  defaultRelationship = ''
): { name: string; relationship: string } {
  if (!raw) return { name: '', relationship: defaultRelationship };
  const cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return { name: '', relationship: defaultRelationship };

  // "Maya Brooks / Mother" or "Maya Brooks | Mother"
  const slashMatch = /^(.+?)\s*[\/|]\s*(.+)$/.exec(cleaned);
  if (slashMatch) {
    return {
      name: slashMatch[1].trim(),
      relationship: slashMatch[2].trim() || defaultRelationship,
    };
  }

  // "Carol Brooks (Grandmother)"
  const parenMatch = /^(.+?)\s*\(([^)]+)\)\s*$/.exec(cleaned);
  if (parenMatch) {
    return {
      name: parenMatch[1].trim(),
      relationship: parenMatch[2].trim() || defaultRelationship,
    };
  }

  // "Carol Brooks - Grandmother"
  const dashMatch = /^(.+?)\s+[-–—]\s+([A-Za-z][A-Za-z\s/]{1,30})$/.exec(cleaned);
  if (dashMatch) {
    return {
      name: dashMatch[1].trim(),
      relationship: dashMatch[2].trim() || defaultRelationship,
    };
  }

  return { name: cleaned, relationship: defaultRelationship };
}

export function inferAgeGroupFromDob(
  dobIso: string | null | undefined,
  refDateIso?: string
): 'infant' | 'toddler' | 'preschool' | 'school_age' | undefined {
  if (!dobIso || !/^\d{4}-\d{2}-\d{2}$/.test(dobIso)) return undefined;
  const dobMs = Date.parse(`${dobIso}T00:00:00Z`);
  const refMs = refDateIso && /^\d{4}-\d{2}-\d{2}$/.test(refDateIso)
    ? Date.parse(`${refDateIso}T00:00:00Z`)
    : Date.now();
  if (!Number.isFinite(dobMs) || !Number.isFinite(refMs) || dobMs > refMs) return undefined;

  const ageMonths = (refMs - dobMs) / (1000 * 60 * 60 * 24 * 30.4375);
  if (ageMonths < 18) return 'infant';
  if (ageMonths < 36) return 'toddler';
  if (ageMonths < 60) return 'preschool';
  return 'school_age';
}

// ============================================================================
// ACROFORM FIELD MAPPER
// ============================================================================

function normalizeKey(k: string): string {
  return k.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function isCheckedValue(v: string | undefined): boolean {
  if (!v) return false;
  const norm = v.trim().toLowerCase();
  return norm === 'yes' || norm === 'on' || norm === 'true' || norm === '1' || norm === 'checked' || norm === 'x';
}

export function parseEnrollmentFromAcroForm(formFields: Record<string, string>): {
  fields: ExtractedEnrollmentFields;
  confidence: Record<string, FieldConfidence>;
} {
  const fields: ExtractedEnrollmentFields = {};
  const confidence: Record<string, FieldConfidence> = {};

  const entries = Object.entries(formFields).map(([k, v]) => ({
    rawKey: k,
    normKey: normalizeKey(k),
    val: v.trim(),
  }));

  const findVal = (patterns: RegExp[]): string | undefined => {
    for (const pat of patterns) {
      const hit = entries.find((e) => pat.test(e.normKey) && e.val.length > 0);
      if (hit) return hit.val;
    }
    return undefined;
  };

  const setField = <K extends keyof ExtractedEnrollmentFields>(
    key: K,
    val: ExtractedEnrollmentFields[K],
    conf: FieldConfidence = 'high'
  ) => {
    if (val !== undefined && val !== '') {
      fields[key] = val;
      confidence[key as string] = conf;
    }
  };

  setField('fullLegalName', findVal([/child.*full.*name/, /fulllegalname/, /childname/, /scholarname/]));
  setField('preferredName', findVal([/preferredname/, /nickname/]));
  setField('dob', normalizeDateToIso(findVal([/dateofbirth/, /childdob/, /^dob$/])));
  setField('startDate', normalizeDateToIso(findVal([/firstday/, /startdate/, /enrollmentdate/])));
  setField('schoolName', findVal([/schoolname/]));
  setField('schoolGrade', findVal([/schoolgrade/, /^grade$/]));

  const street = findVal([/child.*street/, /streetaddress/, /^address$/]);
  const cityZip = findVal([/citystatezip/, /cityzip/]);
  if (street) setField('childStreetAddress', street);
  if (cityZip) setField('childCityStateZip', cityZip);
  if (street && cityZip) setField('address', `${street}, ${cityZip}`);
  else if (street) setField('address', street);

  // Program requested
  const progRaw = findVal([/programrequested/, /agegroup/, /classroom/]);
  if (progRaw) {
    const p = progRaw.toLowerCase();
    if (p.includes('infant')) setField('ageGroup', 'infant');
    else if (p.includes('toddler')) setField('ageGroup', 'toddler');
    else if (p.includes('preschool') || p.includes('pre-k') || p.includes('prek')) setField('ageGroup', 'preschool');
    else if (p.includes('school')) setField('ageGroup', 'school_age');
  } else {
    if (isCheckedValue(findVal([/programinfant/, /^infant$/]))) setField('ageGroup', 'infant');
    else if (isCheckedValue(findVal([/programtoddler/, /^toddler$/]))) setField('ageGroup', 'toddler');
    else if (isCheckedValue(findVal([/programpreschool/, /^preschool$/, /^prek$/]))) setField('ageGroup', 'preschool');
    else if (isCheckedValue(findVal([/programschoolage/, /^schoolage$/]))) setField('ageGroup', 'school_age');
  }

  // Guardian #1
  const g1Raw = findVal([/parent1name/, /guardian1name/, /primaryguardianname/, /parentguardian1/]);
  if (g1Raw) {
    const { name, relationship } = splitNameAndRelationship(g1Raw, 'Parent / Guardian');
    setField('primaryGuardianName', name);
    setField('primaryRelationship', relationship);
  }
  const g1Rel = findVal([/primaryrelationship/, /guardian1rel/, /parent1rel/]);
  if (g1Rel) setField('primaryRelationship', g1Rel);
  setField('primaryPhone', extractUsPhone(findVal([/primaryphone/, /parent1phone/, /guardian1phone/])));
  setField('cellPhone', extractUsPhone(findVal([/cellphone/, /mobilephone/])));
  const emailRaw = findVal([/primaryemail/, /parent1email/, /^email$/]);
  if (emailRaw && emailRaw.includes('@')) setField('primaryEmail', emailRaw.toLowerCase());

  // Guardian #2 (unless Not applicable checked)
  const g2Na = isCheckedValue(findVal([/parent2notapplicable/, /guardian2na/, /secondguardianna/]));
  if (!g2Na) {
    const g2Raw = findVal([/parent2name/, /guardian2name/, /secondaryguardianname/]);
    if (g2Raw) {
      const { name, relationship } = splitNameAndRelationship(g2Raw);
      setField('secondaryGuardianName', name);
      if (relationship) setField('secondaryRelationship', relationship);
    }
    setField('secondaryPhone', extractUsPhone(findVal([/secondaryphone/, /parent2phone/, /guardian2phone/])));
  }

  // Emergency Contact #1
  const ec1Raw = findVal([/emergencycontactname/, /primarycontactname/, /emergency1name/]);
  if (ec1Raw) {
    const { name, relationship } = splitNameAndRelationship(ec1Raw);
    setField('emergencyContactName', name);
    if (relationship) setField('emergencyContactRel', relationship);
  }
  const ec1Rel = findVal([/emergencycontactrel/, /emergency1rel/, /primarycontactrel/]);
  if (ec1Rel) setField('emergencyContactRel', ec1Rel);
  setField('emergencyContactPhone', extractUsPhone(findVal([/emergencycontactphone/, /emergency1phone/, /primarycontactphone/])));

  // Health
  setField('allergies', findVal([/allergies/, /medicalnotes/, /safetyneeds/]));
  setField('chronicConditions', findVal([/chroniccondition/, /diagnosis/]));

  // Schedule
  setField('earliestDropOff', normalizeTimeTo24h(findVal([/earliestdropoff/, /arrival/, /dropoff/])));
  setField('latestPickUp', normalizeTimeTo24h(findVal([/latestpickup/, /pickup/])));
  const satRaw = findVal([/saturdaycare/, /^saturday$/]);
  if (satRaw !== undefined) setField('saturdayCare', isCheckedValue(satRaw));

  // Payment
  const payRaw = findVal([/paymentsource/, /paymentplanning/]);
  if (payRaw) {
    if (/pfcc|voucher|subsidy|cctap/i.test(payRaw)) setField('paymentSource', 'pfcc');
    else if (/private/i.test(payRaw)) setField('paymentSource', 'private_pay');
  } else if (isCheckedValue(findVal([/ohiopfcc/, /pfcc/, /voucher/]))) {
    setField('paymentSource', 'pfcc');
  } else if (isCheckedValue(findVal([/privatepay/]))) {
    setField('paymentSource', 'private_pay');
  }
  setField('pfccCaseNumber', findVal([/pfcccasenumber/, /casenumber/]));
  setField('kinderConnectId', findVal([/kinderconnectid/, /kcid/]));

  const eveRaw = findVal([/eveningcare/]);
  if (eveRaw !== undefined) setField('eveningCareNeeded', isCheckedValue(eveRaw));

  // Emergency Transportation Authorization
  const transRaw = findVal([/emergencytransport/, /transportpermission/]);
  if (transRaw !== undefined) {
    if (/do\s*not|decline|no/i.test(transRaw)) setField('emergencyTransportAuthorized', false);
    else if (isCheckedValue(transRaw) || /give|yes|authorize/i.test(transRaw)) setField('emergencyTransportAuthorized', true);
  }
  if (isCheckedValue(findVal([/declinetransport/, /donotgivepermission/]))) {
    setField('emergencyTransportAuthorized', false);
  } else if (isCheckedValue(findVal([/granttransport/, /givepermission/]))) {
    setField('emergencyTransportAuthorized', true);
  }
  setField('emergencyTransportDeclinedAction', findVal([/declinedaction/, /alternativeaction/]));

  return { fields, confidence };
}

// ============================================================================
// SECTION-AWARE TEXT PARSER (DCY 01234 + GENERAL CHILDCARE FORMS)
// ============================================================================

const CHECKED_MARKERS = /(?:\[x\]|\[✓\]|\[✔\]|☑|✓|✔|\(x\)|yes\s*\(x\))/i;

function isSectionHeader(line: string): number | null {
  const m = /^\s*(?:section\s*)?(1[0-3]|[1-9])\.\s+[A-Z]/i.exec(line);
  return m ? Number(m[1]) : null;
}

function splitSections(text: string): Map<number, string[]> {
  const map = new Map<number, string[]>();
  let current = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+/g, ' ').trim();
    if (!line) continue;
    const secNum = isSectionHeader(line);
    if (secNum !== null) {
      current = secNum;
      if (!map.has(current)) map.set(current, []);
      continue;
    }
    const list = map.get(current) ?? [];
    list.push(line);
    map.set(current, list);
  }
  return map;
}

function cleanFieldVal(raw: string): string {
  return raw
    .replace(/^[:\-–—\s]+/, '')
    .replace(/[_\s]+$/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function matchLabeledLine(lines: string[], labelRe: RegExp): string | undefined {
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = labelRe.exec(line);
    if (!m) continue;
    const remainder = cleanFieldVal(line.slice(m.index + m[0].length));
    if (remainder && !/^_+$/.test(remainder)) {
      return remainder;
    }
    // Check next line if this line was only the label
    const next = lines[i + 1];
    if (next && !/:/.test(next.slice(0, 35)) && !/^_+$/.test(next)) {
      return cleanFieldVal(next);
    }
  }
  return undefined;
}

const ANY_CHECKBOX_BEFORE_RE = /(?:\[\s*[x✓✔ ]?\s*\]|☑|☐|✓|✔|\([x ]\))\s*$/i;
const CHECKED_BEFORE_RE = /(?:\[\s*[x✓✔]\s*\]|☑|✓|✔|\(x\))\s*$/i;
const CHECKED_AFTER_RE = /^\s*(?::\s*)?(?:\[\s*[x✓✔]\s*\]|☑|✓|✔|\(x\)|yes\b)/i;

function detectCheckedChoice(line: string, choices: Array<{ pattern: RegExp; value: string }>): string | undefined {
  // Determine if the line uses prefix checkboxes (e.g. "[ ] Infant [x] Toddler")
  const usesPrefixBoxes = choices.some(({ pattern }) => {
    const m = pattern.exec(line);
    if (!m) return false;
    const before = line.slice(Math.max(0, m.index - 8), m.index);
    return ANY_CHECKBOX_BEFORE_RE.test(before);
  });

  for (const { pattern, value } of choices) {
    const m = pattern.exec(line);
    if (!m) continue;
    const before = line.slice(Math.max(0, m.index - 8), m.index);
    if (CHECKED_BEFORE_RE.test(before)) {
      return value;
    }
    if (!usesPrefixBoxes) {
      const after = line.slice(m.index + m[0].length, m.index + m[0].length + 12);
      if (CHECKED_AFTER_RE.test(after)) {
        return value;
      }
    }
  }
  return undefined;
}

function extractInlineOrNextValue(text: string, labelPattern: RegExp): string | undefined {
  const m = labelPattern.exec(text);
  if (!m) return undefined;
  const val = cleanFieldVal(m[1] ?? '');
  if (!val || /^_+$/.test(val)) return undefined;
  return val;
}

export function parseEnrollmentTextToFields(
  text: string,
  acroFormFields?: Record<string, string>
): {
  fields: ExtractedEnrollmentFields;
  confidence: Record<string, FieldConfidence>;
  warnings: string[];
} {
  const warnings: string[] = [];
  const acro = acroFormFields && Object.keys(acroFormFields).length > 0
    ? parseEnrollmentFromAcroForm(acroFormFields)
    : { fields: {} as ExtractedEnrollmentFields, confidence: {} as Record<string, FieldConfidence> };

  const fields: ExtractedEnrollmentFields = { ...acro.fields };
  const confidence: Record<string, FieldConfidence> = { ...acro.confidence };

  const setIfEmpty = <K extends keyof ExtractedEnrollmentFields>(
    key: K,
    val: ExtractedEnrollmentFields[K],
    conf: FieldConfidence = 'medium'
  ) => {
    if ((fields[key] === undefined || fields[key] === '') && val !== undefined && val !== '') {
      fields[key] = val;
      confidence[key as string] = conf;
    }
  };

  const sections = splitSections(text);
  const allLines = text.split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);

  // ---------------- SECTION 1: CHILD INFORMATION ----------------
  const sec1 = sections.get(1) ?? allLines;
  const sec1Joined = sec1.join('\n');

  const childNameRaw =
    matchLabeledLine(sec1, /Child['’]?s\s+full\s+legal\s+name\s*:?/i) ??
    matchLabeledLine(sec1, /Child['’]?s?\s+Full\s+Name\s*:?/i) ??
    matchLabeledLine(allLines, /Child['’]?s?\s+name\s*:?/i);
  if (childNameRaw) {
    // Strip trailing "Date of birth..." if two columns were on one line
    const splitCol = childNameRaw.split(/\s+Date\s+of\s+birth|\s+DOB\b/i)[0].trim();
    setIfEmpty('fullLegalName', splitCol, 'high');
  }

  const dobRaw =
    extractInlineOrNextValue(sec1Joined, /Date\s+of\s+birth(?:\s*\([^)]*\))?\s*[:\-]?\s*([^\n]+)/i) ??
    extractInlineOrNextValue(text, /\bDOB\s*[:\-]\s*([^\n]+)/i);
  setIfEmpty('dob', normalizeDateToIso(dobRaw), 'high');

  const startRaw =
    extractInlineOrNextValue(sec1Joined, /First\s+day\s+at\s+Academy(?:\s*\([^)]*\))?\s*[:\-]?\s*([^\n]+)/i) ??
    extractInlineOrNextValue(text, /(?:Requested\s+)?Start\s+Date\s*[:\-]?\s*([^\n]+)/i);
  setIfEmpty('startDate', normalizeDateToIso(startRaw), 'high');

  const prefRaw = matchLabeledLine(sec1, /Preferred\s+name(?:\s*\([^)]*\))?\s*:?/i);
  if (prefRaw && !/^(n\/a|none)$/i.test(prefRaw)) {
    setIfEmpty('preferredName', prefRaw, 'medium');
  }

  const streetRaw =
    matchLabeledLine(sec1, /Child['’]?s\s+home\s+street\s+address\s*:?/i) ??
    matchLabeledLine(sec1, /(?:Home|Street)\s+address\s*:?/i);
  const cityZipRaw = matchLabeledLine(sec1, /City\s*\/\s*State\s*\/\s*ZIP\s*:?/i);
  if (streetRaw) {
    const cleanStreet = streetRaw.split(/\s+City\s*\/\s*State/i)[0].trim();
    setIfEmpty('childStreetAddress', cleanStreet, 'high');
    if (cityZipRaw) setIfEmpty('childCityStateZip', cityZipRaw, 'high');
    const combinedAddr = cityZipRaw ? `${cleanStreet}, ${cityZipRaw}` : cleanStreet;
    setIfEmpty('address', combinedAddr, 'high');
  }

  for (const line of sec1) {
    if (/Program\s+requested/i.test(line)) {
      const checkedProg = detectCheckedChoice(line, [
        { pattern: /Infant/i, value: 'infant' },
        { pattern: /Toddler/i, value: 'toddler' },
        { pattern: /Preschool\s*(?:\/\s*Pre-?K)?/i, value: 'preschool' },
        { pattern: /School-?age/i, value: 'school_age' },
      ]);
      if (checkedProg) {
        setIfEmpty('ageGroup', checkedProg as ExtractedEnrollmentFields['ageGroup'], 'high');
      } else {
        const inlineProg = /Program\s+requested\s*[:\-]\s*([A-Za-z\s/-]+)/i.exec(line)?.[1];
        if (inlineProg) {
          if (/infant/i.test(inlineProg)) setIfEmpty('ageGroup', 'infant', 'medium');
          else if (/toddler/i.test(inlineProg)) setIfEmpty('ageGroup', 'toddler', 'medium');
          else if (/preschool|pre-?k/i.test(inlineProg)) setIfEmpty('ageGroup', 'preschool', 'medium');
          else if (/school/i.test(inlineProg)) setIfEmpty('ageGroup', 'school_age', 'medium');
        }
      }
    }
  }

  const schoolNameRaw = matchLabeledLine(sec1, /School\s+name(?:\s*\([^)]*\))?\s*:?/i);
  if (schoolNameRaw && !/^(n\/a|none)$/i.test(schoolNameRaw)) {
    setIfEmpty('schoolName', schoolNameRaw.split(/\s+School\s+grade/i)[0].trim(), 'medium');
  }
  const schoolGradeRaw = matchLabeledLine(sec1, /School\s+grade(?:\s*\([^)]*\))?\s*:?/i);
  if (schoolGradeRaw && !/^(n\/a|none)$/i.test(schoolGradeRaw)) {
    setIfEmpty('schoolGrade', schoolGradeRaw, 'medium');
  }

  // ---------------- SECTION 2: PARENT / GUARDIAN #1 ----------------
  const sec2 = sections.get(2) ?? allLines;
  const sec2Joined = sec2.join('\n');

  const g1NameRaw =
    matchLabeledLine(sec2, /Full\s+name\s*\/\s*relationship\s+to\s+child\s*:?/i) ??
    matchLabeledLine(sec2, /Parent\s*(?:\/\s*(?:Legal\s+)?Guardian)?\s*(?:#?1)?\s*(?:Full\s+)?Name\s*:?/i);
  if (g1NameRaw) {
    const clean = g1NameRaw.split(/\s+Primary\s+phone/i)[0].trim();
    const { name, relationship } = splitNameAndRelationship(clean, 'Mother');
    setIfEmpty('primaryGuardianName', name, 'high');
    if (relationship) setIfEmpty('primaryRelationship', relationship, 'medium');
  }

  const g1PhoneRaw = matchLabeledLine(sec2, /Primary\s+phone(?:\s+number)?\s*:?/i);
  setIfEmpty('primaryPhone', extractUsPhone(g1PhoneRaw) ?? extractUsPhone(sec2Joined), 'high');

  const g1CellRaw = matchLabeledLine(sec2, /Cell\s+phone(?:\s*\([^)]*\))?\s*:?/i);
  const g1Cell = extractUsPhone(g1CellRaw);
  if (g1Cell) setIfEmpty('cellPhone', g1Cell, 'high');

  const g1EmailRaw = matchLabeledLine(sec2, /Email(?:\s*\([^)]*\))?\s*:?/i);
  const emailMatch = (g1EmailRaw || sec2Joined).match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/);
  if (emailMatch) setIfEmpty('primaryEmail', emailMatch[0].toLowerCase(), 'high');

  const workNameRaw = matchLabeledLine(sec2, /Work\s*\/\s*school\s+name(?:\s*\([^)]*\))?\s*:?/i);
  if (workNameRaw) setIfEmpty('guardianWorkSchoolName', workNameRaw.split(/\s+Work\s*\/\s*school\s+phone/i)[0].trim(), 'low');
  const workPhoneRaw = matchLabeledLine(sec2, /Work\s*\/\s*school\s+phone(?:\s*\([^)]*\))?\s*:?/i);
  const workPhone = extractUsPhone(workPhoneRaw);
  if (workPhone) setIfEmpty('guardianWorkSchoolPhone', workPhone, 'low');

  // ---------------- SECTION 3: PARENT / GUARDIAN #2 ----------------
  const sec3 = sections.get(3) ?? [];
  const sec3Joined = sec3.join('\n');
  const sec3IsNa = /\[\s*[x✓✔]\s*\]\s*Not\s+applicable|☑\s*Not\s+applicable|Not\s+applicable\s*[:\-]?\s*(?:Yes|True|X|✓)/i.test(sec3Joined);
  if (sec3.length > 0 && !sec3IsNa) {
    const g2NameRaw = matchLabeledLine(sec3, /Full\s+name\s*\/\s*relationship\s+to\s+child\s*:?/i);
    if (g2NameRaw && !/^(n\/a|none|not\s+applicable)$/i.test(g2NameRaw)) {
      const clean = g2NameRaw.split(/\s+Primary\s+phone/i)[0].trim();
      const { name, relationship } = splitNameAndRelationship(clean);
      setIfEmpty('secondaryGuardianName', name, 'medium');
      if (relationship) setIfEmpty('secondaryRelationship', relationship, 'medium');
    }
    const g2Phone = extractUsPhone(matchLabeledLine(sec3, /Primary\s+phone(?:\s+number)?\s*:?/i));
    if (g2Phone) setIfEmpty('secondaryPhone', g2Phone, 'medium');
  }

  // ---------------- SECTION 4: EMERGENCY CONTACTS ----------------
  const sec4 = sections.get(4) ?? allLines;
  const ec1NameRaw =
    matchLabeledLine(sec4, /Primary\s+contact\s+name\s*\/\s*relationship\s*:?/i) ??
    matchLabeledLine(sec4, /Emergency\s+contact\s+(?:name)?\s*:?/i);
  if (ec1NameRaw) {
    const clean = ec1NameRaw.split(/\s+Primary\s+contact\s+phone/i)[0].trim();
    const { name, relationship } = splitNameAndRelationship(clean);
    setIfEmpty('emergencyContactName', name, 'high');
    if (relationship) setIfEmpty('emergencyContactRel', relationship, 'medium');
  }
  const ec1PhoneRaw =
    matchLabeledLine(sec4, /Primary\s+contact\s+phone\s*:?/i) ??
    matchLabeledLine(sec4, /Emergency\s+(?:contact\s+)?phone\s*:?/i);
  setIfEmpty('emergencyContactPhone', extractUsPhone(ec1PhoneRaw), 'high');

  const sec4Joined = sec4.join('\n');
  if (/Child\s+may\s+be\s+released\?\s*(?:\[\s*[x✓]\s*\]\s*Yes|Yes\b)/i.test(sec4Joined)) {
    setIfEmpty('emergencyContactReleaseAllowed', true, 'medium');
  } else if (/Child\s+may\s+be\s+released\?\s*(?:\[\s*[x✓]\s*\]\s*No|No\b)/i.test(sec4Joined)) {
    setIfEmpty('emergencyContactReleaseAllowed', false, 'medium');
  }

  const ec2NameRaw = matchLabeledLine(sec4, /Optional\s+contact\s+name\s*\/\s*relationship\s*:?/i);
  if (ec2NameRaw && !/^(n\/a|none)$/i.test(ec2NameRaw)) {
    const { name, relationship } = splitNameAndRelationship(ec2NameRaw.split(/\s+Optional\s+contact\s+phone/i)[0].trim());
    setIfEmpty('secondaryEmergencyName', name, 'medium');
    if (relationship) setIfEmpty('secondaryEmergencyRel', relationship, 'medium');
    const ec2Phone = extractUsPhone(matchLabeledLine(sec4, /Optional\s+contact\s+phone\s*:?/i));
    if (ec2Phone) setIfEmpty('secondaryEmergencyPhone', ec2Phone, 'medium');
  }

  // ---------------- SECTION 5: OTHER AUTHORIZED PICKUPS & CUSTODY ----------------
  const sec5 = sections.get(5) ?? [];
  if (sec5.length > 0) {
    const pickups: ExtractedPickup[] = [];
    for (const line of sec5) {
      if (/^(?:Full\s+name|Do\s+not\s+list|Relevant\s+custody)/i.test(line)) continue;
      // Pipe-delimited or multi-space table row containing a phone number
      const phone = extractUsPhone(line);
      if (!phone) continue;
      const parts = line.includes('|')
        ? line.split('|').map((p) => p.trim()).filter(Boolean)
        : line.replace(phone, '').trim().split(/\s{2,}/).map((p) => p.trim()).filter(Boolean);
      if (parts.length >= 2) {
        pickups.push({ fullName: parts[0], relationship: parts[1], phone });
      } else if (parts.length === 1) {
        const split = splitNameAndRelationship(parts[0], 'Authorized Pickup');
        if (split.name) pickups.push({ fullName: split.name, relationship: split.relationship, phone });
      }
    }
    if (pickups.length > 0 && !fields.additionalPickups) {
      fields.additionalPickups = pickups;
      confidence.additionalPickups = 'medium';
    }

    const sec5Joined = sec5.join(' ');
    const custodyChoice = detectCheckedChoice(sec5Joined, [
      { pattern: /None\s+known/i, value: 'none_known' },
      { pattern: /Copies\s+attached/i, value: 'copies_attached' },
      { pattern: /Will\s+provide\s+before\s+care/i, value: 'will_provide_before_care' },
    ]);
    if (custodyChoice) {
      setIfEmpty('custodyOrderStatus', custodyChoice as ExtractedEnrollmentFields['custodyOrderStatus'], 'high');
    }
  }

  // ---------------- SECTION 6: HEALTH & INDIVIDUALIZED CARE ----------------
  const sec6 = sections.get(6) ?? allLines;
  const sec6Joined = sec6.join('\n');
  for (const line of sec6) {
    if (/Chronic\s+condition\s+or\s+diagnosis/i.test(line)) {
      const choice = detectCheckedChoice(line, [
        { pattern: /\bYes\b/i, value: 'yes' },
        { pattern: /\bNo\b/i, value: 'no' },
      ]);
      if (choice) setIfEmpty('hasChronicCondition', choice === 'yes', 'high');
    }
    if (/Medication\s*\/\s*medical\s+food\s+administration/i.test(line)) {
      const medChoice = detectCheckedChoice(line, [
        { pattern: /\bYes\b/i, value: 'yes' },
        { pattern: /\bNo\b/i, value: 'no' },
        { pattern: /\bUnsure/i, value: 'unsure' },
      ]);
      if (medChoice) setIfEmpty('medicationExpected', medChoice as ExtractedEnrollmentFields['medicationExpected'], 'high');
    }
  }
  const allergiesRaw =
    matchLabeledLine(sec6, /Allergies,\s*foods\s*\/\s*activities\s+to\s+avoid[^:]*:?/i) ??
    matchLabeledLine(sec6, /Allergies[^:]*:?/i);
  if (allergiesRaw) setIfEmpty('allergies', allergiesRaw, 'high');
  if (!fields.chronicConditions && fields.hasChronicCondition && allergiesRaw) {
    // Capture if chronic condition noted in sec6
    const diagLine = matchLabeledLine(sec6, /Chronic\s+condition\s+details\s*:?/i);
    if (diagLine) setIfEmpty('chronicConditions', diagLine, 'medium');
  }
  void sec6Joined;

  // ---------------- SECTION 7: ROUTINES & ACCOMMODATIONS ----------------
  const sec7 = sections.get(7) ?? [];
  if (sec7.length > 0) {
    const routines = matchLabeledLine(sec7, /Child['’]?s\s+routines[^:]*:?/i);
    if (routines && !/^(n\/a|none)$/i.test(routines)) setIfEmpty('childRoutines', routines, 'medium');
    const accomm = matchLabeledLine(sec7, /Accommodations\s+that\s+may\s+help[^:]*:?/i);
    if (accomm && !/^(n\/a|none)$/i.test(accomm)) setIfEmpty('accommodations', accomm, 'medium');
    const servProvider = matchLabeledLine(sec7, /If\s+yes,\s*service\s+provider[^:]*:?/i);
    if (servProvider && !/^(n\/a|none)$/i.test(servProvider)) {
      setIfEmpty('serviceProviderDetails', servProvider, 'medium');
      setIfEmpty('individualizedServices', true, 'medium');
    }
  }

  // ---------------- SECTION 8: REQUESTED CARE DAYS AND HOURS ----------------
  const sec8 = sections.get(8) ?? allLines;
  const dayNames = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
  const dayMap: Partial<WeeklyScheduleMap> = {};
  const arrivals: string[] = [];
  const pickupsTimes: string[] = [];
  let satAttending: boolean | undefined;

  for (const line of sec8) {
    const dayMatch = /^\s*(Mon(?:day)?|Tue(?:sday)?|Wed(?:nesday)?|Thu(?:rsday)?|Fri(?:day)?|Sat(?:urday)?)\b/i.exec(line);
    if (!dayMatch) continue;
    const key = dayMatch[1].slice(0, 3).toLowerCase() as (typeof dayNames)[number];
    const times = [...line.matchAll(/\b\d{1,2}:\d{2}(?:\s*(?:a\.?m\.?|p\.?m\.?|am|pm))?/gi)]
      .map((m) => normalizeTimeTo24h(m[0]))
      .filter((t): t is string => Boolean(t));
    const explicitlyNo =
      /\[\s*[x✓✔]\s*\]\s*No\b|\bCare\s+needed\?\s*No\b|\bOff\b/i.test(line) &&
      !/\[\s*[x✓✔]\s*\]\s*Yes\b/i.test(line);
    const attending = !explicitlyNo && (times.length >= 2 || /\[\s*[x✓✔]\s*\]\s*Yes\b|\bYes\b/i.test(line));

    if (attending && times.length >= 2) {
      dayMap[key] = { attending: true, earliest: times[0], latest: times[1] };
      if (key !== 'sat') {
        arrivals.push(times[0]);
        pickupsTimes.push(times[1]);
      } else {
        satAttending = true;
      }
    } else if (explicitlyNo) {
      dayMap[key] = { attending: false, earliest: '', latest: '' };
      if (key === 'sat') satAttending = false;
    }
  }

  if (Object.keys(dayMap).length > 0 && !fields.weeklySchedule) {
    fields.weeklySchedule = dayMap as Record<string, { attending: boolean; earliest: string; latest: string }>;
    confidence.weeklySchedule = 'high';
  }
  if (arrivals.length > 0) setIfEmpty('earliestDropOff', [...arrivals].sort()[0], 'high');
  if (pickupsTimes.length > 0) setIfEmpty('latestPickUp', [...pickupsTimes].sort().reverse()[0], 'high');
  if (satAttending !== undefined) setIfEmpty('saturdayCare', satAttending, 'high');

  // Fallback general drop-off/pick-up lines if not tabular
  const dropLine = matchLabeledLine(allLines, /Earliest\s+(?:Drop-?Off|Arrival)\s*:?/i);
  const pickLine = matchLabeledLine(allLines, /Latest\s+(?:Pick-?Up|Departure)\s*:?/i);
  if (dropLine) setIfEmpty('earliestDropOff', normalizeTimeTo24h(dropLine), 'medium');
  if (pickLine) setIfEmpty('latestPickUp', normalizeTimeTo24h(pickLine), 'medium');

  // ---------------- SECTION 9: TUITION AND PAYMENT PLANNING ----------------
  const sec9 = sections.get(9) ?? allLines;
  const sec9Joined = sec9.join('\n');
  for (const line of sec9) {
    if (/Anticipated\s+payment\s+source|Payment\s+source/i.test(line)) {
      const payChoice = detectCheckedChoice(line, [
        { pattern: /Private\s+pay/i, value: 'private_pay' },
        { pattern: /Ohio\s+PFCC|PFCC|voucher|subsidy/i, value: 'pfcc' },
        { pattern: /Undecided/i, value: 'undecided' },
      ]);
      if (payChoice === 'private_pay' || payChoice === 'pfcc') {
        setIfEmpty('paymentSource', payChoice, 'high');
      } else if (payChoice === 'undecided') {
        warnings.push('Payment source was marked Undecided on the form — please confirm Private Pay vs PFCC before activation.');
      }
    }
    if (/evening\s+care(?:\s*\([^)]*\))?/i.test(line)) {
      const eveChoice = detectCheckedChoice(line, [
        { pattern: /\bYes\b/i, value: 'yes' },
        { pattern: /\bNo\b/i, value: 'no' },
      ]);
      if (eveChoice) setIfEmpty('eveningCareNeeded', eveChoice === 'yes', 'high');
    }
  }
  const caseMatch = /(?:PFCC|Subsidy)\s+Case\s*#?\s*[:\-]?\s*([A-Z0-9-]{3,30})/i.exec(sec9Joined);
  if (caseMatch) setIfEmpty('pfccCaseNumber', caseMatch[1], 'medium');
  const kcMatch = /KinderConnect\s*(?:ID|#)?\s*[:\-]?\s*([A-Z0-9-]{3,30})/i.exec(sec9Joined);
  if (kcMatch) setIfEmpty('kinderConnectId', kcMatch[1], 'medium');

  // ---------------- SECTION 10: EMERGENCY TRANSPORTATION AUTHORIZATION ----------------
  const sec10 = sections.get(10) ?? allLines;
  const sec10Joined = sec10.join('\n');
  for (const line of sec10) {
    if (/I\s+give\s+permission\s+to\s+secure\s+emergency\s+transportation/i.test(line) && CHECKED_MARKERS.test(line)) {
      setIfEmpty('emergencyTransportAuthorized', true, 'high');
    }
    if (/I\s+do\s+not\s+give\s+permission\s+to\s+secure\s+emergency\s+transportation/i.test(line) && CHECKED_MARKERS.test(line)) {
      setIfEmpty('emergencyTransportAuthorized', false, 'high');
    }
  }
  if (fields.emergencyTransportAuthorized === false) {
    const declinedAction = matchLabeledLine(
      sec10,
      /If\s+permission\s+is\s+not\s+given[^:]*:?/i
    );
    if (declinedAction && !/^Staff\s+will\s+call\s+911/i.test(declinedAction)) {
      setIfEmpty('emergencyTransportDeclinedAction', declinedAction, 'medium');
    }
    warnings.push('Parent declined emergency transportation authorization — verify alternative emergency action instructions.');
  }
  void sec10Joined;

  // ---------------- POST-PROCESSING & WARNINGS ----------------
  if (!fields.ageGroup && fields.dob) {
    const inferred = inferAgeGroupFromDob(fields.dob, fields.startDate);
    if (inferred) {
      fields.ageGroup = inferred;
      confidence.ageGroup = 'low';
      warnings.push(`Classroom/Program was not checked — inferred "${inferred}" from Date of Birth (${fields.dob}). Please confirm.`);
    }
  }

  if (!fields.fullLegalName) warnings.push('Child legal name could not be extracted automatically.');
  if (!fields.dob) warnings.push('Child date of birth could not be extracted automatically.');
  if (!fields.primaryGuardianName) warnings.push('Primary parent/guardian name could not be extracted automatically.');
  if (!fields.primaryPhone) warnings.push('Primary parent/guardian phone number could not be extracted automatically.');
  if (!fields.emergencyContactName || !fields.emergencyContactPhone) {
    warnings.push('Nonparent emergency contact name or phone is missing — DCY requires at least one nonparent emergency contact.');
  }

  return { fields, confidence, warnings };
}

// ============================================================================
// OPTIONAL MULTIMODAL VISION AI ADAPTER (SCANNED IMAGES / IMAGE-ONLY PDFs)
// ============================================================================

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let bin = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(i + chunkSize, bytes.length)));
  }
  return btoa(bin);
}

const VISION_EXTRACTION_PROMPT = `Extract all filled childcare enrollment form fields from this document image into strict JSON matching these keys (omit missing/blank fields):
{
  "fullLegalName": string, "preferredName": string, "dob": "YYYY-MM-DD", "startDate": "YYYY-MM-DD",
  "ageGroup": "infant"|"toddler"|"preschool"|"school_age", "schoolName": string, "schoolGrade": string, "address": string,
  "primaryGuardianName": string, "primaryRelationship": string, "primaryPhone": string, "cellPhone": string, "primaryEmail": string,
  "secondaryGuardianName": string, "secondaryRelationship": string, "secondaryPhone": string,
  "emergencyContactName": string, "emergencyContactRel": string, "emergencyContactPhone": string,
  "custodyOrderStatus": "none_known"|"copies_attached"|"will_provide_before_care",
  "allergies": string, "chronicConditions": string, "medicationExpected": "yes"|"no"|"unsure",
  "earliestDropOff": "HH:MM", "latestPickUp": "HH:MM", "saturdayCare": boolean,
  "paymentSource": "private_pay"|"pfcc", "pfccCaseNumber": string, "kinderConnectId": string, "eveningCareNeeded": boolean,
  "emergencyTransportAuthorized": boolean, "emergencyTransportDeclinedAction": string
}
Return JSON only with no markdown fences.`;

export async function extractWithVisionAi(
  bytes: Uint8Array,
  mimeType: string,
  env: unknown
): Promise<ExtractedEnrollmentFields | null> {
  if (!env || typeof env !== 'object') return null;
  const envRec = env as Record<string, unknown>;

  const provider =
    (typeof envRec.EXTRACTION_AI_PROVIDER === 'string' && envRec.EXTRACTION_AI_PROVIDER.toLowerCase()) ||
    (typeof envRec.GEMINI_API_KEY === 'string' && 'gemini') ||
    (typeof envRec.OPENAI_API_KEY === 'string' && 'openai') ||
    (typeof envRec.ANTHROPIC_API_KEY === 'string' && 'anthropic') ||
    '';

  const apiKey =
    (typeof envRec.EXTRACTION_AI_API_KEY === 'string' && envRec.EXTRACTION_AI_API_KEY) ||
    (typeof envRec.GEMINI_API_KEY === 'string' && envRec.GEMINI_API_KEY) ||
    (typeof envRec.OPENAI_API_KEY === 'string' && envRec.OPENAI_API_KEY) ||
    (typeof envRec.ANTHROPIC_API_KEY === 'string' && envRec.ANTHROPIC_API_KEY) ||
    '';

  if (!apiKey && (!envRec.AI || typeof (envRec.AI as { run?: unknown }).run !== 'function')) {
    return null;
  }

  let rawJsonText = '';
  const b64 = bytesToBase64(bytes);

  try {
    if (provider === 'gemini' && apiKey) {
      const model =
        (typeof envRec.EXTRACTION_AI_MODEL === 'string' && envRec.EXTRACTION_AI_MODEL) ||
        'gemini-2.5-flash';
      const res = await fetchWithTimeout(
        `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [
              {
                parts: [
                  { text: VISION_EXTRACTION_PROMPT },
                  { inline_data: { mime_type: mimeType, data: b64 } },
                ],
              },
            ],
            generationConfig: { responseMimeType: 'application/json', temperature: 0 },
          }),
        },
        20_000
      );
      if (!res.ok) return null;
      const data = (await res.json()) as {
        candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
      };
      rawJsonText = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    } else if (provider === 'openai' && apiKey) {
      const model =
        (typeof envRec.EXTRACTION_AI_MODEL === 'string' && envRec.EXTRACTION_AI_MODEL) ||
        'gpt-4o-mini';
      const res = await fetchWithTimeout(
        'https://api.openai.com/v1/chat/completions',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            temperature: 0,
            response_format: { type: 'json_object' },
            messages: [
              {
                role: 'user',
                content: [
                  { type: 'text', text: VISION_EXTRACTION_PROMPT },
                  { type: 'image_url', image_url: { url: `data:${mimeType};base64,${b64}` } },
                ],
              },
            ],
          }),
        },
        20_000
      );
      if (!res.ok) return null;
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      rawJsonText = data.choices?.[0]?.message?.content || '';
    } else if (provider === 'anthropic' && apiKey) {
      const model =
        (typeof envRec.EXTRACTION_AI_MODEL === 'string' && envRec.EXTRACTION_AI_MODEL) ||
        'claude-3-5-sonnet-latest';
      const res = await fetchWithTimeout(
        'https://api.anthropic.com/v1/messages',
        {
          method: 'POST',
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            model,
            max_tokens: 1500,
            messages: [
              {
                role: 'user',
                content: [
                  {
                    type: 'image',
                    source: { type: 'base64', media_type: mimeType, data: b64 },
                  },
                  { type: 'text', text: VISION_EXTRACTION_PROMPT },
                ],
              },
            ],
          }),
        },
        20_000
      );
      if (!res.ok) return null;
      const data = (await res.json()) as { content?: Array<{ text?: string }> };
      rawJsonText = data.content?.[0]?.text || '';
    } else if (envRec.AI && typeof (envRec.AI as { run?: unknown }).run === 'function') {
      const ai = envRec.AI as { run: (model: string, input: unknown) => Promise<{ response?: string }> };
      const out = await ai.run('@cf/meta/llama-3.2-11b-vision-instruct', {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: VISION_EXTRACTION_PROMPT },
              { type: 'image_url', image_url: { url: `data:${mimeType};base64,${b64}` } },
            ],
          },
        ],
      });
      rawJsonText = out?.response || '';
    }

    if (!rawJsonText) return null;
    const stripped = rawJsonText.replace(/^```(?:json)?/i, '').replace(/```$/i, '').trim();
    const parsedJson = JSON.parse(stripped);
    const validated = ExtractedEnrollmentFieldsSchema.safeParse(parsedJson);
    if (!validated.success) return null;

    const f = validated.data;
    if (f.dob) f.dob = normalizeDateToIso(f.dob);
    if (f.startDate) f.startDate = normalizeDateToIso(f.startDate);
    if (f.primaryPhone) f.primaryPhone = extractUsPhone(f.primaryPhone) ?? f.primaryPhone;
    if (f.cellPhone) f.cellPhone = extractUsPhone(f.cellPhone) ?? f.cellPhone;
    if (f.emergencyContactPhone) {
      f.emergencyContactPhone = extractUsPhone(f.emergencyContactPhone) ?? f.emergencyContactPhone;
    }
    if (f.earliestDropOff) f.earliestDropOff = normalizeTimeTo24h(f.earliestDropOff) ?? f.earliestDropOff;
    if (f.latestPickUp) f.latestPickUp = normalizeTimeTo24h(f.latestPickUp) ?? f.latestPickUp;
    return f;
  } catch {
    return null;
  }
}

// ============================================================================
// TOP-LEVEL ORCHESTRATOR
// ============================================================================

function countExtractedFields(fields: ExtractedEnrollmentFields): number {
  let count = 0;
  for (const [, val] of Object.entries(fields)) {
    if (val === undefined || val === null || val === '') continue;
    if (Array.isArray(val) && val.length === 0) continue;
    count++;
  }
  return count;
}

export async function extractEnrollmentDocument(input: {
  bytes: Uint8Array;
  mimeType: string;
  fileName: string;
  env?: unknown;
  allowVisionAi?: boolean;
}): Promise<ExtractedEnrollmentResult | ExtractionErrorResult> {
  const detection = detectAndValidateDocumentBytes(input.bytes, input.mimeType, input.fileName);
  if (!detection.ok) {
    return { ok: false, error: detection.error, statusCode: 400 };
  }

  if (detection.kind === 'pdf') {
    const pdf = await extractPdfContent(input.bytes);
    const hasAcro = Object.keys(pdf.formFields).length > 0;
    if (pdf.hasExtractableText) {
      const parsed = parseEnrollmentTextToFields(pdf.text, pdf.formFields);
      const count = countExtractedFields(parsed.fields);
      return {
        ok: true,
        status: count >= 5 ? 'extracted' : count > 0 ? 'partial' : 'needs_manual_review',
        extractionMethod: hasAcro ? 'pdf_acroform' : 'pdf_text',
        fileName: input.fileName,
        mimeType: detection.mimeType,
        pageCount: pdf.pageCount,
        fields: parsed.fields,
        confidence: parsed.confidence,
        warnings: parsed.warnings,
        extractedFieldCount: count,
      };
    }

    // Image-only scanned PDF: attempt optional Vision AI if enabled on plan & configured
    if (input.allowVisionAi === false) {
      return {
        ok: true,
        status: 'needs_manual_review',
        extractionMethod: 'none_ocr_unconfigured',
        fileName: input.fileName,
        mimeType: detection.mimeType,
        pageCount: pdf.pageCount,
        fields: {},
        confidence: {},
        warnings: [
          'AI Vision OCR for scanned photos/image PDFs is available on the Licensed Center Core plan. Digital/fillable PDFs, DOCX, and TXT files extract automatically on all plans.',
        ],
        extractedFieldCount: 0,
      };
    }

    const aiFields = await extractWithVisionAi(input.bytes, detection.mimeType, input.env);
    if (aiFields) {
      const conf: Record<string, FieldConfidence> = {};
      for (const k of Object.keys(aiFields)) conf[k] = 'medium';
      const count = countExtractedFields(aiFields);
      return {
        ok: true,
        status: count >= 5 ? 'extracted' : 'partial',
        extractionMethod: 'ai_vision',
        fileName: input.fileName,
        mimeType: detection.mimeType,
        pageCount: pdf.pageCount,
        fields: aiFields,
        confidence: conf,
        warnings: ['Extracted using configured Vision AI — please verify all fields before signing.'],
        extractedFieldCount: count,
      };
    }

    return {
      ok: true,
      status: 'needs_manual_review',
      extractionMethod: 'none_ocr_unconfigured',
      fileName: input.fileName,
      mimeType: detection.mimeType,
      pageCount: pdf.pageCount,
      fields: {},
      confidence: {},
      warnings: [
        'Scanned image or image-only PDF detected. Automatic text extraction works out-of-the-box for digital/fillable PDFs, DOCX, and TXT files. For scanned photos, enter fields manually or configure a Vision AI key in your Worker secrets.',
      ],
      extractedFieldCount: 0,
    };
  }

  if (detection.kind === 'docx') {
    const text = await extractDocxText(input.bytes);
    const parsed = parseEnrollmentTextToFields(text);
    const count = countExtractedFields(parsed.fields);
    return {
      ok: true,
      status: count >= 5 ? 'extracted' : count > 0 ? 'partial' : 'needs_manual_review',
      extractionMethod: 'docx_xml',
      fileName: input.fileName,
      mimeType: detection.mimeType,
      pageCount: 1,
      fields: parsed.fields,
      confidence: parsed.confidence,
      warnings: parsed.warnings,
      extractedFieldCount: count,
    };
  }

  if (detection.kind === 'text') {
    const text = new TextDecoder('utf-8').decode(input.bytes);
    const parsed = parseEnrollmentTextToFields(text);
    const count = countExtractedFields(parsed.fields);
    return {
      ok: true,
      status: count >= 5 ? 'extracted' : count > 0 ? 'partial' : 'needs_manual_review',
      extractionMethod: 'plain_text',
      fileName: input.fileName,
      mimeType: detection.mimeType,
      pageCount: 1,
      fields: parsed.fields,
      confidence: parsed.confidence,
      warnings: parsed.warnings,
      extractedFieldCount: count,
    };
  }

  // detection.kind === 'image'
  if (input.allowVisionAi === false) {
    return {
      ok: true,
      status: 'needs_manual_review',
      extractionMethod: 'none_ocr_unconfigured',
      fileName: input.fileName,
      mimeType: detection.mimeType,
      pageCount: 1,
      fields: {},
      confidence: {},
      warnings: [
        'AI Vision OCR for scanned photos/image PDFs is available on the Licensed Center Core plan. Digital/fillable PDFs, DOCX, and TXT files extract automatically on all plans.',
      ],
      extractedFieldCount: 0,
    };
  }

  const aiFields = await extractWithVisionAi(input.bytes, detection.mimeType, input.env);
  if (aiFields) {
    const conf: Record<string, FieldConfidence> = {};
    for (const k of Object.keys(aiFields)) conf[k] = 'medium';
    const count = countExtractedFields(aiFields);
    return {
      ok: true,
      status: count >= 5 ? 'extracted' : 'partial',
      extractionMethod: 'ai_vision',
      fileName: input.fileName,
      mimeType: detection.mimeType,
      pageCount: 1,
      fields: aiFields,
      confidence: conf,
      warnings: ['Extracted using configured Vision AI — please verify all fields before signing.'],
      extractedFieldCount: count,
    };
  }

  return {
    ok: true,
    status: 'needs_manual_review',
    extractionMethod: 'none_ocr_unconfigured',
    fileName: input.fileName,
    mimeType: detection.mimeType,
    pageCount: 1,
    fields: {},
    confidence: {},
    warnings: [
      'Scanned image or image-only PDF detected. Automatic text extraction works out-of-the-box for digital/fillable PDFs, DOCX, and TXT files. For scanned photos, enter fields manually or configure a Vision AI key in your Worker secrets.',
    ],
    extractedFieldCount: 0,
  };
}
