import { describe, expect, it } from 'bun:test';
import { extractDocxText, MAX_EXTRACTION_BYTES } from '@/lib/document-parser';
import { extractEnrollmentDocument } from '@/lib/enrollment-extraction';

// ============================================================================
// SYNTHETIC BINARY FIXTURE BUILDERS (PURE WEB APIS)
// ============================================================================

async function deflateBytes(input: Uint8Array, format: 'deflate' | 'deflate-raw'): Promise<Uint8Array> {
  const cs = new CompressionStream(format);
  const ab = new ArrayBuffer(input.byteLength);
  new Uint8Array(ab).set(input);
  const stream = new Blob([ab]).stream().pipeThrough(cs);
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function concatUint8(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((s, p) => s + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function encLatin1(str: string): Uint8Array {
  const out = new Uint8Array(str.length);
  for (let i = 0; i < str.length; i++) out[i] = str.charCodeAt(i) & 0xff;
  return out;
}

function escapePdfLit(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

async function buildFlateTextPdf(pagesLines: string[][]): Promise<Uint8Array> {
  const objs: Array<{ id: number; data: Uint8Array }> = [];
  const pageIds: number[] = [];
  let nextId = 4;

  for (const lines of pagesLines) {
    const contentOps = [
      'BT',
      '/F1 11 Tf',
      '50 740 Td',
      ...lines.flatMap((line, idx) =>
        idx === 0 ? [`(${escapePdfLit(line)}) Tj`] : ['0 -16 Td', `(${escapePdfLit(line)}) Tj`]
      ),
      'ET',
    ].join('\n');
    const compressed = await deflateBytes(encLatin1(contentOps), 'deflate');
    const contentId = nextId++;
    const pageId = nextId++;
    pageIds.push(pageId);

    objs.push({
      id: contentId,
      data: concatUint8([
        encLatin1(`${contentId} 0 obj\n<< /Length ${compressed.length} /Filter /FlateDecode >>\nstream\n`),
        compressed,
        encLatin1(`\nendstream\nendobj\n`),
      ]),
    });

    objs.push({
      id: pageId,
      data: encLatin1(
        `${pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentId} 0 R >>\nendobj\n`
      ),
    });
  }

  const catalogObj = encLatin1(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  const pagesObj = encLatin1(
    `2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>\nendobj\n`
  );
  const fontObj = encLatin1(
    `3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`
  );

  const header = encLatin1('%PDF-1.4\n');
  const trailer = encLatin1(`trailer\n<< /Root 1 0 R >>\n%%EOF\n`);

  return concatUint8([header, catalogObj, pagesObj, fontObj, ...objs.map((o) => o.data), trailer]);
}

function buildAcroFormPdf(fields: Array<{ name: string; value: string; isCheckbox?: boolean }>): Uint8Array {
  const fieldIds: number[] = [];
  const fieldObjs: string[] = [];
  let nextId = 5;

  for (const f of fields) {
    const id = nextId++;
    fieldIds.push(id);
    if (f.isCheckbox) {
      fieldObjs.push(`${id} 0 obj\n<< /FT /Btn /T (${escapePdfLit(f.name)}) /V /${f.value} /AS /${f.value} >>\nendobj\n`);
    } else {
      fieldObjs.push(`${id} 0 obj\n<< /FT /Tx /T (${escapePdfLit(f.name)}) /V (${escapePdfLit(f.value)}) >>\nendobj\n`);
    }
  }

  const pdfText = [
    '%PDF-1.4',
    `1 0 obj\n<< /Type /Catalog /Pages 2 0 R /AcroForm 4 0 R >>\nendobj`,
    `2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj`,
    `3 0 obj\n<< /Type /Page /Parent 2 0 R >>\nendobj`,
    `4 0 obj\n<< /Fields [${fieldIds.map((id) => `${id} 0 R`).join(' ')}] >>\nendobj`,
    ...fieldObjs,
    'trailer\n<< /Root 1 0 R >>\n%%EOF',
  ].join('\n');

  return encLatin1(pdfText);
}

async function buildStoredDocxZip(xmlContent: string): Promise<Uint8Array> {
  const nameBytes = new TextEncoder().encode('word/document.xml');
  const dataBytes = new TextEncoder().encode(xmlContent);

  const lfh = new Uint8Array(30 + nameBytes.length);
  const dv = new DataView(lfh.buffer);
  dv.setUint32(0, 0x04034b50, true); // Local file header signature
  dv.setUint16(4, 20, true); // version
  dv.setUint16(8, 0, true); // method = stored
  dv.setUint32(18, dataBytes.length, true); // compressed size
  dv.setUint32(22, dataBytes.length, true); // uncompressed size
  dv.setUint16(26, nameBytes.length, true);
  lfh.set(nameBytes, 30);

  return concatUint8([lfh, dataBytes]);
}

describe('Enrollment Document Upload & Extraction', () => {
  it('extracts all 4-page Ohio DCY 01234 Kingdom Kids Academy fields from a FlateDecode PDF', async () => {
    const pdfBytes = await buildFlateTextPdf([
      [
        'HOUSE OF DAVID KINGDOM KIDS ACADEMY • DCY #2260034015',
        'CHILD ENROLLMENT APPLICATION',
        '1. CHILD INFORMATION',
        "Child's full legal name: Leo Mateo Brooks",
        'Date of birth (MM/DD/YYYY): 03/14/2025',
        'First day at Academy (confirm before care): 01/05/2027',
        'Preferred name (optional): Leo',
        "Child's home street address: 842 Oakridge Dr",
        'City / State / ZIP: Cleveland, OH 44115',
        'Program requested: [ ] Infant [x] Toddler [ ] Preschool / Pre-K [ ] School-age',
        '2. PARENT / GUARDIAN #1',
        'Full name / relationship to child: Maya Brooks / Mother',
        'Primary phone number: (216) 555-0148',
        'Email (if applicable): maya.brooks@example.com',
        'Cell phone (if different / if applicable): 216-555-0199',
      ],
      [
        '3. PARENT / GUARDIAN #2',
        '[x] Not applicable',
        '4. EMERGENCY CONTACTS (NOT PARENTS/GUARDIANS)',
        'Primary contact name / relationship: Carol Brooks (Grandmother)',
        'Primary contact phone: 216-555-0311',
        'Child may be released? [x] Yes [ ] No',
        '5. OTHER PEOPLE AUTHORIZED FOR PICKUP',
        'Marcus Harris | Uncle | 216-555-7788',
        'Relevant custody or court orders: [x] None known [ ] Copies attached [ ] Will provide before care',
      ],
      [
        '6. HEALTH AND INDIVIDUALIZED CARE',
        'Chronic condition or diagnosis requiring action by staff? [ ] Yes [x] No',
        'Allergies, foods / activities to avoid, medicines, warning signs, or immediate safety needs: Peanuts and tree nuts',
        'Medication / medical food administration expected? [ ] Yes [x] No [ ] Unsure; discuss',
        '7. WHAT HELPS YOUR CHILD FEEL SAFE, SUPPORTED AND READY TO LEARN',
        "Child's routines, communication, development, behaviors, interests, comfort needs or helpful strategies: Loves morning storytime",
        '8. REQUESTED CARE DAYS AND HOURS',
        'Mon [x] Yes [ ] No 7:30 am 5:30 pm',
        'Tue [x] Yes [ ] No 7:30 am 5:30 pm',
        'Wed [x] Yes [ ] No 7:30 am 5:30 pm',
        'Thu [x] Yes [ ] No 7:30 am 5:30 pm',
        'Fri [x] Yes [ ] No 7:30 am 5:30 pm',
        'Sat [ ] Yes [x] No',
        '9. TUITION AND PAYMENT PLANNING',
        'Anticipated payment source: [ ] Private pay [x] Ohio PFCC / voucher [ ] Undecided',
        'PFCC Case #: OH-PFCC-90412',
        'Child may need evening care (after 7 p.m.): [ ] Yes [x] No',
      ],
      [
        '10. EMERGENCY TRANSPORTATION AUTHORIZATION',
        '[x] I give permission to secure emergency transportation for my child.',
        '[ ] I do not give permission to secure emergency transportation for my child.',
      ],
    ]);

    const res = await extractEnrollmentDocument({
      bytes: pdfBytes,
      mimeType: 'application/pdf',
      fileName: 'kingdom-kids-dcy01234.pdf',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.extractionMethod).toBe('pdf_text');
    expect(res.pageCount).toBe(4);
    expect(res.fields.fullLegalName).toBe('Leo Mateo Brooks');
    expect(res.fields.preferredName).toBe('Leo');
    expect(res.fields.dob).toBe('2025-03-14');
    expect(res.fields.startDate).toBe('2027-01-05');
    expect(res.fields.ageGroup).toBe('toddler');
    expect(res.fields.address).toBe('842 Oakridge Dr, Cleveland, OH 44115');
    expect(res.fields.primaryGuardianName).toBe('Maya Brooks');
    expect(res.fields.primaryRelationship).toBe('Mother');
    expect(res.fields.primaryPhone).toBe('216-555-0148');
    expect(res.fields.cellPhone).toBe('216-555-0199');
    expect(res.fields.primaryEmail).toBe('maya.brooks@example.com');
    expect(res.fields.secondaryGuardianName).toBeUndefined();
    expect(res.fields.emergencyContactName).toBe('Carol Brooks');
    expect(res.fields.emergencyContactRel).toBe('Grandmother');
    expect(res.fields.emergencyContactPhone).toBe('216-555-0311');
    expect(res.fields.additionalPickups).toEqual([
      { fullName: 'Marcus Harris', relationship: 'Uncle', phone: '216-555-7788' },
    ]);
    expect(res.fields.custodyOrderStatus).toBe('none_known');
    expect(res.fields.allergies).toBe('Peanuts and tree nuts');
    expect(res.fields.medicationExpected).toBe('no');
    expect(res.fields.earliestDropOff).toBe('07:30');
    expect(res.fields.latestPickUp).toBe('17:30');
    expect(res.fields.saturdayCare).toBe(false);
    expect(res.fields.paymentSource).toBe('pfcc');
    expect(res.fields.pfccCaseNumber).toBe('OH-PFCC-90412');
    expect(res.fields.eveningCareNeeded).toBe(false);
    expect(res.fields.emergencyTransportAuthorized).toBe(true);
  });

  it('extracts AcroForm fields from fillable PDFs', async () => {
    const acroPdf = buildAcroFormPdf([
      { name: 'childFullLegalName', value: 'Aaliyah Washington' },
      { name: 'dateOfBirth', value: '07/22/2023' },
      { name: 'startDate', value: '2026-12-01' },
      { name: 'programPreschool', value: 'Yes', isCheckbox: true },
      { name: 'primaryGuardianName', value: 'Keisha Washington / Mother' },
      { name: 'primaryPhone', value: '2165550244' },
      { name: 'emergencyContactName', value: 'Monique Washington (Aunt)' },
      { name: 'emergencyContactPhone', value: '216-555-0344' },
      { name: 'declineTransport', value: 'Yes', isCheckbox: true },
      { name: 'declinedAction', value: 'Call Mother immediately at 216-555-0244' },
    ]);

    const res = await extractEnrollmentDocument({
      bytes: acroPdf,
      mimeType: 'application/pdf',
      fileName: 'fillable-dcy01234.pdf',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.extractionMethod).toBe('pdf_acroform');
    expect(res.fields.fullLegalName).toBe('Aaliyah Washington');
    expect(res.fields.dob).toBe('2023-07-22');
    expect(res.fields.startDate).toBe('2026-12-01');
    expect(res.fields.ageGroup).toBe('preschool');
    expect(res.fields.primaryGuardianName).toBe('Keisha Washington');
    expect(res.fields.primaryPhone).toBe('216-555-0244');
    expect(res.fields.emergencyContactName).toBe('Monique Washington');
    expect(res.fields.emergencyContactRel).toBe('Aunt');
    expect(res.fields.emergencyTransportAuthorized).toBe(false);
    expect(res.fields.emergencyTransportDeclinedAction).toBe('Call Mother immediately at 216-555-0244');
  });

  it('extracts enrollment fields from a Word DOCX XML document', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
        <w:body>
          <w:p><w:r><w:t>1. CHILD INFORMATION</w:t></w:r></w:p>
          <w:p><w:r><w:t>Child's full legal name: Noah Elijah Reed</w:t></w:r></w:p>
          <w:p><w:r><w:t>Date of birth: 10/12/2022</w:t></w:r></w:p>
          <w:p><w:r><w:t>2. PARENT / GUARDIAN #1</w:t></w:r></w:p>
          <w:p><w:r><w:t>Full name / relationship to child: Hannah Reed / Mother</w:t></w:r></w:p>
          <w:p><w:r><w:t>Primary phone number: 614-555-0180</w:t></w:r></w:p>
          <w:p><w:r><w:t>Email: hannah@example.com</w:t></w:r></w:p>
          <w:p><w:r><w:t>4. EMERGENCY CONTACTS (NOT PARENTS/GUARDIANS)</w:t></w:r></w:p>
          <w:p><w:r><w:t>Primary contact name / relationship: David Reed - Uncle</w:t></w:r></w:p>
          <w:p><w:r><w:t>Primary contact phone: 614-555-0999</w:t></w:r></w:p>
        </w:body>
      </w:document>`;

    const docxBytes = await buildStoredDocxZip(xml);
    const res = await extractEnrollmentDocument({
      bytes: docxBytes,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      fileName: 'enrollment.docx',
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.extractionMethod).toBe('docx_xml');
    expect(res.fields.fullLegalName).toBe('Noah Elijah Reed');
    expect(res.fields.dob).toBe('2022-10-12');
    expect(res.fields.primaryGuardianName).toBe('Hannah Reed');
    expect(res.fields.primaryPhone).toBe('614-555-0180');
    expect(res.fields.emergencyContactName).toBe('David Reed');
    expect(res.fields.emergencyContactRel).toBe('Uncle');
  });

  it('decodes DOCX XML entities in a single pass without double-unescaping', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
      <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/main">
        <w:body>
          <w:p><w:r><w:t>Allergies: Milk &amp;amp; eggs &amp;lt;script&amp;gt;</w:t></w:r></w:p>
        </w:body>
      </w:document>`;
    const docxBytes = await buildStoredDocxZip(xml);
    const extractedText = await extractDocxText(docxBytes);
    expect(extractedText).toBe('Allergies: Milk &amp; eggs &lt;script&gt;');
  });

  it('handles plain text and unconfigured scanned PNG images gracefully', async () => {
    const txtRes = await extractEnrollmentDocument({
      bytes: new TextEncoder().encode("Child's full legal name: Sam Taylor\nDOB: 2024-05-01\nPrimary phone number: 216-555-1212"),
      mimeType: 'text/plain',
      fileName: 'intake.txt',
    });
    expect(txtRes.ok).toBe(true);
    if (txtRes.ok) {
      expect(txtRes.extractionMethod).toBe('plain_text');
      expect(txtRes.fields.fullLegalName).toBe('Sam Taylor');
      expect(txtRes.fields.dob).toBe('2024-05-01');
    }

    // Valid 1x1 PNG bytes without Vision AI configured
    const pngBytes = new Uint8Array([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    ]);
    const imgRes = await extractEnrollmentDocument({
      bytes: pngBytes,
      mimeType: 'image/png',
      fileName: 'scan.png',
    });
    expect(imgRes.ok).toBe(true);
    if (imgRes.ok) {
      expect(imgRes.status).toBe('needs_manual_review');
      expect(imgRes.extractionMethod).toBe('none_ocr_unconfigured');
      expect(imgRes.warnings[0]).toContain('Scanned image or image-only PDF');
    }

    const gatedImgRes = await extractEnrollmentDocument({
      bytes: pngBytes,
      mimeType: 'image/png',
      fileName: 'scan.png',
      allowVisionAi: false,
      env: { OPENAI_API_KEY: 'sk-should-not-be-used-on-starter' },
    });
    expect(gatedImgRes.ok).toBe(true);
    if (gatedImgRes.ok) {
      expect(gatedImgRes.status).toBe('needs_manual_review');
      expect(gatedImgRes.extractionMethod).toBe('none_ocr_unconfigured');
      expect(gatedImgRes.warnings[0]).toContain('Licensed Center Core plan');
    }
  });

  it('rejects spoofed magic bytes, empty files, and files over 10 MiB', async () => {
    const spoofed = await extractEnrollmentDocument({
      bytes: new TextEncoder().encode('This is plain text pretending to be a PDF'),
      mimeType: 'application/pdf',
      fileName: 'evil.pdf',
    });
    expect(spoofed.ok).toBe(false);
    if (!spoofed.ok) expect(spoofed.statusCode).toBe(400);

    const empty = await extractEnrollmentDocument({
      bytes: new Uint8Array(0),
      mimeType: 'application/pdf',
      fileName: 'empty.pdf',
    });
    expect(empty.ok).toBe(false);

    const oversized = await extractEnrollmentDocument({
      bytes: new Uint8Array(MAX_EXTRACTION_BYTES + 1),
      mimeType: 'application/pdf',
      fileName: 'huge.pdf',
    });
    expect(oversized.ok).toBe(false);
  });
});
