import { describe, expect, it } from 'bun:test';
import {
  AUTH_FLAG_AT,
  AUTH_FLAG_ED,
  AUTH_FLAG_UP,
  AUTH_FLAG_UV,
  base64ToBytes,
  base64UrlToBytes,
  bytesToBase64Url,
  COSE_ALG_ES256,
  COSE_ALG_RS256,
  coseKeyToSpki,
  decodeCbor,
  derToP1363,
  generateChallenge,
  parseAuthenticatorData,
  PasskeyError,
  resolveRpConfig,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@/lib/passkey';

// ----------------------------------------------------------------------------
// Minimal test-only CBOR encoder & DER encoder helpers
// ----------------------------------------------------------------------------

function concatBytes(...chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

function encodeCborHeader(major: number, value: number): Uint8Array {
  const prefix = major << 5;
  if (value < 24) return new Uint8Array([prefix | value]);
  if (value <= 0xff) return new Uint8Array([prefix | 24, value]);
  if (value <= 0xffff) {
    return new Uint8Array([prefix | 25, (value >> 8) & 0xff, value & 0xff]);
  }
  const buf = new Uint8Array(5);
  buf[0] = prefix | 26;
  new DataView(buf.buffer).setUint32(1, value, false);
  return buf;
}

function encodeCbor(value: unknown): Uint8Array {
  if (typeof value === 'number') {
    if (value >= 0) return encodeCborHeader(0, value);
    return encodeCborHeader(1, -1 - value);
  }
  if (typeof value === 'string') {
    const bytes = new TextEncoder().encode(value);
    return concatBytes(encodeCborHeader(3, bytes.length), bytes);
  }
  if (value instanceof Uint8Array) {
    return concatBytes(encodeCborHeader(2, value.length), value);
  }
  if (Array.isArray(value)) {
    return concatBytes(
      encodeCborHeader(4, value.length),
      ...value.map((item) => encodeCbor(item))
    );
  }
  if (value instanceof Map) {
    const parts: Uint8Array[] = [encodeCborHeader(5, value.size)];
    for (const [k, v] of value.entries()) {
      parts.push(encodeCbor(k), encodeCbor(v));
    }
    return concatBytes(...parts);
  }
  if (value === false) return new Uint8Array([0xf4]);
  if (value === true) return new Uint8Array([0xf5]);
  if (value === null) return new Uint8Array([0xf6]);
  throw new Error(`Unsupported test CBOR value: ${String(value)}`);
}

function encodeDerInt(raw: Uint8Array): Uint8Array {
  // Trim unnecessary leading zeros
  let i = 0;
  while (i < raw.length - 1 && raw[i] === 0) i++;
  let body = raw.subarray(i);
  if ((body[0] & 0x80) !== 0) {
    body = concatBytes(new Uint8Array([0x00]), body);
  }
  return concatBytes(new Uint8Array([0x02, body.length]), body);
}

function p1363ToDer(rawSig: Uint8Array): Uint8Array {
  const half = rawSig.length / 2;
  const r = encodeDerInt(rawSig.subarray(0, half));
  const s = encodeDerInt(rawSig.subarray(half));
  const body = concatBytes(r, s);
  return concatBytes(new Uint8Array([0x30, body.length]), body);
}

async function sha256(data: Uint8Array | string): Promise<Uint8Array> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return new Uint8Array(await crypto.subtle.digest('SHA-256', copy.buffer));
}

function uint32BE(n: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, n, false);
  return out;
}

function uint16BE(n: number): Uint8Array {
  const out = new Uint8Array(2);
  new DataView(out.buffer).setUint16(0, n, false);
  return out;
}

function buildClientData(type: string, challenge: string, origin: string): {
  bytes: Uint8Array;
  b64url: string;
} {
  const json = JSON.stringify({ type, challenge, origin, crossOrigin: false });
  const bytes = new TextEncoder().encode(json);
  return { bytes, b64url: bytesToBase64Url(bytes) };
}

async function buildEs256Fixture(params: {
  rpId: string;
  origin: string;
  challenge: string;
  signCount?: number;
  flags?: number;
}) {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const jwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  const x = base64UrlToBytes(jwk.x!);
  const y = base64UrlToBytes(jwk.y!);

  const coseKey = new Map<number, unknown>([
    [1, 2], // kty: EC2
    [3, COSE_ALG_ES256], // alg: ES256 (-7)
    [-1, 1], // crv: P-256
    [-2, x],
    [-3, y],
  ]);

  const credentialId = crypto.getRandomValues(new Uint8Array(24));
  const aaguid = new Uint8Array(16);
  const rpIdHash = await sha256(params.rpId);
  const flags = params.flags ?? (AUTH_FLAG_UP | AUTH_FLAG_UV | AUTH_FLAG_AT);
  const authData = concatBytes(
    rpIdHash,
    new Uint8Array([flags]),
    uint32BE(params.signCount ?? 1),
    aaguid,
    uint16BE(credentialId.length),
    credentialId,
    encodeCbor(coseKey)
  );
  const attestationObject = encodeCbor(
    new Map<string, unknown>([
      ['fmt', 'none'],
      ['attStmt', new Map()],
      ['authData', authData],
    ])
  );

  const clientData = buildClientData('webauthn.create', params.challenge, params.origin);

  return {
    keyPair,
    credentialId,
    credentialIdB64u: bytesToBase64Url(credentialId),
    coseKey,
    registrationPayload: {
      id: bytesToBase64Url(credentialId),
      rawId: bytesToBase64Url(credentialId),
      response: {
        clientDataJSON: clientData.b64url,
        attestationObject: bytesToBase64Url(attestationObject),
        transports: ['internal', 'hybrid'],
      },
    },
  };
}

async function buildEs256Assertion(params: {
  privateKey: CryptoKey;
  credentialIdB64u: string;
  rpId: string;
  origin: string;
  challenge: string;
  signCount: number;
  flags?: number;
  type?: string;
}) {
  const rpIdHash = await sha256(params.rpId);
  const flags = params.flags ?? (AUTH_FLAG_UP | AUTH_FLAG_UV);
  const authData = concatBytes(rpIdHash, new Uint8Array([flags]), uint32BE(params.signCount));
  const clientData = buildClientData(
    params.type ?? 'webauthn.get',
    params.challenge,
    params.origin
  );
  const clientDataHash = await sha256(clientData.bytes);
  const signedData = concatBytes(authData, clientDataHash);
  const rawCopy = new Uint8Array(signedData.byteLength);
  rawCopy.set(signedData);

  const rawSig = new Uint8Array(
    await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, params.privateKey, rawCopy.buffer)
  );
  const derSig = p1363ToDer(rawSig);

  return {
    id: params.credentialIdB64u,
    rawId: params.credentialIdB64u,
    response: {
      clientDataJSON: clientData.b64url,
      authenticatorData: bytesToBase64Url(authData),
      signature: bytesToBase64Url(derSig),
    },
  };
}

// ----------------------------------------------------------------------------
// Tests
// ----------------------------------------------------------------------------

describe('CBOR decoder (strict WebAuthn subset)', () => {
  it('decodes unsigned ints, negative ints, byte strings, text strings, arrays, maps, and simples', () => {
    const sample = new Map<number | string, unknown>([
      [1, 2],
      [3, -257],
      ['bytes', new Uint8Array([0xde, 0xad, 0xbe, 0xef])],
      ['arr', [0, 23, 24, 300, -1, -7, true, false, null]],
      ['text', 'sunlark'],
    ]);
    const decoded = decodeCbor(encodeCbor(sample));
    expect(decoded).toBeInstanceOf(Map);
    const map = decoded as Map<number | string, unknown>;
    expect(map.get(1)).toBe(2);
    expect(map.get(3)).toBe(-257);
    expect(map.get('bytes')).toEqual(new Uint8Array([0xde, 0xad, 0xbe, 0xef]));
    expect(map.get('arr')).toEqual([0, 23, 24, 300, -1, -7, true, false, null]);
    expect(map.get('text')).toBe('sunlark');
  });

  it('rejects indefinite-length items, trailing bytes, truncation, duplicate keys, and invalid UTF-8', () => {
    // Indefinite-length map (0xbf ... 0xff)
    expect(() => decodeCbor(new Uint8Array([0xbf, 0xff]))).toThrow(PasskeyError);
    // Indefinite-length byte string (0x5f 0xff)
    expect(() => decodeCbor(new Uint8Array([0x5f, 0xff]))).toThrow(PasskeyError);
    // Trailing garbage byte after uint 1
    expect(() => decodeCbor(new Uint8Array([0x01, 0x00]))).toThrow(/trailing/i);
    // Truncated byte string claiming length 5 with only 2 bytes
    expect(() => decodeCbor(new Uint8Array([0x45, 0x01, 0x02]))).toThrow(/truncat|end/i);
    // Duplicate map key (2 entries both with key 1)
    expect(() => decodeCbor(new Uint8Array([0xa2, 0x01, 0x02, 0x01, 0x03]))).toThrow(/duplicate/i);
    // Invalid UTF-8 text string (0x62 0xff 0xfe)
    expect(() => decodeCbor(new Uint8Array([0x62, 0xff, 0xfe]))).toThrow(/UTF-8/i);
  });
});

describe('derToP1363 ECDSA signature conversion', () => {
  it('handles leading 0x00 sign bytes and shorter <32-byte integers', () => {
    const r = new Uint8Array(32).fill(0x11);
    r[0] = 0x8a; // requires 0x00 sign prefix in DER
    const s = new Uint8Array(32).fill(0x22);
    s[0] = 0x00;
    s[1] = 0x00;
    s[2] = 0x33; // shorter than 32 bytes in DER

    const der = p1363ToDer(concatBytes(r, s));
    expect(der[0]).toBe(0x30);
    // r should have been encoded with 33 bytes (leading 0x00)
    expect(der[3]).toBe(33);
    expect(der[4]).toBe(0x00);

    const converted = derToP1363(der, 32);
    expect(converted).toHaveLength(64);
    expect(converted.subarray(0, 32)).toEqual(r);
    expect(converted.subarray(32, 64)).toEqual(s);
  });

  it('rejects malformed, negative, non-canonical, and trailing-byte DER signatures', () => {
    // Wrong outer tag
    expect(() => derToP1363(new Uint8Array([0x31, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01]))).toThrow(
      PasskeyError
    );
    // Negative r integer (0x80 without leading 0x00)
    expect(() => derToP1363(new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x80, 0x02, 0x01, 0x01]))).toThrow(
      /negative/i
    );
    // Non-canonical leading 0x00 (next byte MSB is 0)
    expect(() =>
      derToP1363(new Uint8Array([0x30, 0x07, 0x02, 0x02, 0x00, 0x01, 0x02, 0x01, 0x01]))
    ).toThrow(/canonical/i);
    // Trailing garbage byte
    expect(() =>
      derToP1363(new Uint8Array([0x30, 0x06, 0x02, 0x01, 0x01, 0x02, 0x01, 0x01, 0xff]))
    ).toThrow(/does not match|trailing/i);
  });
});

describe('COSE to SPKI conversion', () => {
  it('converts ES256 and RS256 COSE keys to valid SPKI base64', async () => {
    const esKey = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      true,
      ['sign', 'verify']
    );
    const esJwk = await crypto.subtle.exportKey('jwk', esKey.publicKey);
    const esCose = new Map<number, Uint8Array | number>([
      [1, 2],
      [3, COSE_ALG_ES256],
      [-1, 1],
      [-2, base64UrlToBytes(esJwk.x!)],
      [-3, base64UrlToBytes(esJwk.y!)],
    ]);
    const esRes = await coseKeyToSpki(esCose);
    expect(esRes.algorithm).toBe(COSE_ALG_ES256);
    const reimportedEs = await crypto.subtle.importKey(
      'spki',
      base64ToBytes(esRes.spkiB64).slice().buffer,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify']
    );
    expect(reimportedEs.type).toBe('public');

    // RS256 (2048-bit)
    const rsKey = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify']
    );
    const rsJwk = await crypto.subtle.exportKey('jwk', rsKey.publicKey);
    const rsCose = new Map<number, Uint8Array | number>([
      [1, 3],
      [3, COSE_ALG_RS256],
      [-1, base64UrlToBytes(rsJwk.n!)],
      [-2, base64UrlToBytes(rsJwk.e!)],
    ]);
    const rsRes = await coseKeyToSpki(rsCose);
    expect(rsRes.algorithm).toBe(COSE_ALG_RS256);
    const reimportedRs = await crypto.subtle.importKey(
      'spki',
      base64ToBytes(rsRes.spkiB64).slice().buffer,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify']
    );
    expect(reimportedRs.type).toBe('public');
  });

  it('rejects unsupported COSE algorithms', async () => {
    const unsupported = new Map<number, Uint8Array | number>([
      [1, 1], // OKP / EdDSA
      [3, -8],
    ]);
    await expect(coseKeyToSpki(unsupported)).rejects.toThrow(/Unsupported/i);
  });
});

describe('Full WebAuthn ES256 & RS256 registration and authentication round-trips', () => {
  const rpId = 'app.getsunlark.com';
  const origin = 'https://app.getsunlark.com';

  it('verifies ES256 registration and assertion round-trip', async () => {
    const regChallenge = generateChallenge();
    const fixture = await buildEs256Fixture({
      rpId,
      origin,
      challenge: regChallenge,
      signCount: 1,
    });

    const verifiedReg = await verifyRegistrationResponse({
      payload: fixture.registrationPayload,
      expectedChallenge: regChallenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
    });

    expect(verifiedReg.credentialId).toBe(fixture.credentialIdB64u);
    expect(verifiedReg.algorithm).toBe(COSE_ALG_ES256);
    expect(verifiedReg.counter).toBe(1);
    expect(verifiedReg.transports).toEqual(['internal', 'hybrid']);
    expect(verifiedReg.userVerified).toBe(true);

    const loginChallenge = generateChallenge();
    const assertion = await buildEs256Assertion({
      privateKey: fixture.keyPair.privateKey,
      credentialIdB64u: fixture.credentialIdB64u,
      rpId,
      origin,
      challenge: loginChallenge,
      signCount: 2,
    });

    const verifiedAuth = await verifyAuthenticationResponse({
      payload: assertion,
      expectedChallenge: loginChallenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
      publicKeySpkiB64: verifiedReg.publicKeySpkiB64,
      algorithm: verifiedReg.algorithm,
      storedCounter: verifiedReg.counter,
    });

    expect(verifiedAuth.newCounter).toBe(2);
    expect(verifiedAuth.userVerified).toBe(true);
  });

  it('allows synced passkeys where both storedCounter and signCount remain 0', async () => {
    const regChallenge = generateChallenge();
    const fixture = await buildEs256Fixture({
      rpId,
      origin,
      challenge: regChallenge,
      signCount: 0,
    });
    const verifiedReg = await verifyRegistrationResponse({
      payload: fixture.registrationPayload,
      expectedChallenge: regChallenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
    });
    expect(verifiedReg.counter).toBe(0);

    const loginChallenge = generateChallenge();
    const assertion = await buildEs256Assertion({
      privateKey: fixture.keyPair.privateKey,
      credentialIdB64u: fixture.credentialIdB64u,
      rpId,
      origin,
      challenge: loginChallenge,
      signCount: 0,
    });
    const verifiedAuth = await verifyAuthenticationResponse({
      payload: assertion,
      expectedChallenge: loginChallenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
      publicKeySpkiB64: verifiedReg.publicKeySpkiB64,
      algorithm: verifiedReg.algorithm,
      storedCounter: 0,
    });
    expect(verifiedAuth.newCounter).toBe(0);
  });

  it('verifies RS256 registration and assertion round-trip', async () => {
    const rsPair = await crypto.subtle.generateKey(
      {
        name: 'RSASSA-PKCS1-v1_5',
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: 'SHA-256',
      },
      true,
      ['sign', 'verify']
    );
    const jwk = await crypto.subtle.exportKey('jwk', rsPair.publicKey);
    const coseKey = new Map<number, unknown>([
      [1, 3],
      [3, COSE_ALG_RS256],
      [-1, base64UrlToBytes(jwk.n!)],
      [-2, base64UrlToBytes(jwk.e!)],
    ]);

    const credId = crypto.getRandomValues(new Uint8Array(16));
    const credIdB64u = bytesToBase64Url(credId);
    const authData = concatBytes(
      await sha256(rpId),
      new Uint8Array([AUTH_FLAG_UP | AUTH_FLAG_UV | AUTH_FLAG_AT]),
      uint32BE(0),
      new Uint8Array(16),
      uint16BE(credId.length),
      credId,
      encodeCbor(coseKey)
    );
    const attObj = encodeCbor(
      new Map<string, unknown>([
        ['fmt', 'none'],
        ['attStmt', new Map()],
        ['authData', authData],
      ])
    );

    const regChallenge = generateChallenge();
    const regClientData = buildClientData('webauthn.create', regChallenge, origin);
    const reg = await verifyRegistrationResponse({
      payload: {
        id: credIdB64u,
        rawId: credIdB64u,
        response: {
          clientDataJSON: regClientData.b64url,
          attestationObject: bytesToBase64Url(attObj),
        },
      },
      expectedChallenge: regChallenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
    });
    expect(reg.algorithm).toBe(COSE_ALG_RS256);

    const loginChallenge = generateChallenge();
    const authClientData = buildClientData('webauthn.get', loginChallenge, origin);
    const assertAuthData = concatBytes(
      await sha256(rpId),
      new Uint8Array([AUTH_FLAG_UP | AUTH_FLAG_UV]),
      uint32BE(1)
    );
    const signedData = concatBytes(assertAuthData, await sha256(authClientData.bytes));
    const signedCopy = new Uint8Array(signedData.byteLength);
    signedCopy.set(signedData);
    const sig = new Uint8Array(
      await crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5' }, rsPair.privateKey, signedCopy.buffer)
    );

    const verifiedAuth = await verifyAuthenticationResponse({
      payload: {
        id: credIdB64u,
        rawId: credIdB64u,
        response: {
          clientDataJSON: authClientData.b64url,
          authenticatorData: bytesToBase64Url(assertAuthData),
          signature: bytesToBase64Url(sig),
        },
      },
      expectedChallenge: loginChallenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
      publicKeySpkiB64: reg.publicKeySpkiB64,
      algorithm: reg.algorithm,
      storedCounter: 0,
    });
    expect(verifiedAuth.newCounter).toBe(1);
  });

  it('parses authData with ED flag extension map cleanly', async () => {
    const ext = new Map<string, boolean>([['credProps', true]]);
    const authData = concatBytes(
      await sha256(rpId),
      new Uint8Array([AUTH_FLAG_UP | AUTH_FLAG_ED]),
      uint32BE(3),
      encodeCbor(ext)
    );
    const parsed = parseAuthenticatorData(authData, false);
    expect(parsed.signCount).toBe(3);
    expect(parsed.userPresent).toBe(true);
    expect(parsed.userVerified).toBe(false);
  });

  it('rejects wrong origin, wrong rpId, wrong challenge, missing UP, tampered signature, and signCount rollback', async () => {
    const regChallenge = generateChallenge();
    const fixture = await buildEs256Fixture({
      rpId,
      origin,
      challenge: regChallenge,
      signCount: 5,
    });

    // Wrong origin on registration
    await expect(
      verifyRegistrationResponse({
        payload: fixture.registrationPayload,
        expectedChallenge: regChallenge,
        expectedOrigin: 'https://evil.example.com',
        expectedRpId: rpId,
      })
    ).rejects.toThrow(/origin/i);

    // Wrong rpId on registration
    await expect(
      verifyRegistrationResponse({
        payload: fixture.registrationPayload,
        expectedChallenge: regChallenge,
        expectedOrigin: origin,
        expectedRpId: 'evil.example.com',
      })
    ).rejects.toThrow(/RP ID/i);

    // Wrong challenge on registration
    await expect(
      verifyRegistrationResponse({
        payload: fixture.registrationPayload,
        expectedChallenge: generateChallenge(),
        expectedOrigin: origin,
        expectedRpId: rpId,
      })
    ).rejects.toThrow(/challenge/i);

    // Mismatched rawId on registration
    await expect(
      verifyRegistrationResponse({
        payload: { ...fixture.registrationPayload, rawId: bytesToBase64Url(new Uint8Array([1, 2, 3])) },
        expectedChallenge: regChallenge,
        expectedOrigin: origin,
        expectedRpId: rpId,
      })
    ).rejects.toThrow(/rawId/i);

    const verifiedReg = await verifyRegistrationResponse({
      payload: fixture.registrationPayload,
      expectedChallenge: regChallenge,
      expectedOrigin: origin,
      expectedRpId: rpId,
    });

    const loginChallenge = generateChallenge();
    const goodAssertion = await buildEs256Assertion({
      privateKey: fixture.keyPair.privateKey,
      credentialIdB64u: fixture.credentialIdB64u,
      rpId,
      origin,
      challenge: loginChallenge,
      signCount: 6,
    });

    // Wrong origin on authentication
    await expect(
      verifyAuthenticationResponse({
        payload: goodAssertion,
        expectedChallenge: loginChallenge,
        expectedOrigin: 'https://evil.example.com',
        expectedRpId: rpId,
        publicKeySpkiB64: verifiedReg.publicKeySpkiB64,
        algorithm: verifiedReg.algorithm,
        storedCounter: 5,
      })
    ).rejects.toThrow(/origin/i);

    // Wrong rpId on authentication
    await expect(
      verifyAuthenticationResponse({
        payload: goodAssertion,
        expectedChallenge: loginChallenge,
        expectedOrigin: origin,
        expectedRpId: 'other.example.com',
        publicKeySpkiB64: verifiedReg.publicKeySpkiB64,
        algorithm: verifiedReg.algorithm,
        storedCounter: 5,
      })
    ).rejects.toThrow(/RP ID/i);

    // Wrong challenge on authentication
    await expect(
      verifyAuthenticationResponse({
        payload: goodAssertion,
        expectedChallenge: generateChallenge(),
        expectedOrigin: origin,
        expectedRpId: rpId,
        publicKeySpkiB64: verifiedReg.publicKeySpkiB64,
        algorithm: verifiedReg.algorithm,
        storedCounter: 5,
      })
    ).rejects.toThrow(/challenge/i);

    // Wrong clientData type on authentication
    const wrongTypeAssertion = await buildEs256Assertion({
      privateKey: fixture.keyPair.privateKey,
      credentialIdB64u: fixture.credentialIdB64u,
      rpId,
      origin,
      challenge: loginChallenge,
      signCount: 6,
      type: 'webauthn.create',
    });
    await expect(
      verifyAuthenticationResponse({
        payload: wrongTypeAssertion,
        expectedChallenge: loginChallenge,
        expectedOrigin: origin,
        expectedRpId: rpId,
        publicKeySpkiB64: verifiedReg.publicKeySpkiB64,
        algorithm: verifiedReg.algorithm,
        storedCounter: 5,
      })
    ).rejects.toThrow(/webauthn\.get/i);

    // Missing UP flag
    const noUpAssertion = await buildEs256Assertion({
      privateKey: fixture.keyPair.privateKey,
      credentialIdB64u: fixture.credentialIdB64u,
      rpId,
      origin,
      challenge: loginChallenge,
      signCount: 6,
      flags: 0x00,
    });
    await expect(
      verifyAuthenticationResponse({
        payload: noUpAssertion,
        expectedChallenge: loginChallenge,
        expectedOrigin: origin,
        expectedRpId: rpId,
        publicKeySpkiB64: verifiedReg.publicKeySpkiB64,
        algorithm: verifiedReg.algorithm,
        storedCounter: 5,
      })
    ).rejects.toThrow(/user presence/i);

    // signCount equal (non-advancing)
    const equalCountAssertion = await buildEs256Assertion({
      privateKey: fixture.keyPair.privateKey,
      credentialIdB64u: fixture.credentialIdB64u,
      rpId,
      origin,
      challenge: loginChallenge,
      signCount: 5,
    });
    await expect(
      verifyAuthenticationResponse({
        payload: equalCountAssertion,
        expectedChallenge: loginChallenge,
        expectedOrigin: origin,
        expectedRpId: rpId,
        publicKeySpkiB64: verifiedReg.publicKeySpkiB64,
        algorithm: verifiedReg.algorithm,
        storedCounter: 5,
      })
    ).rejects.toThrow(/counter/i);

    // signCount rollback (lower than stored)
    const rollbackAssertion = await buildEs256Assertion({
      privateKey: fixture.keyPair.privateKey,
      credentialIdB64u: fixture.credentialIdB64u,
      rpId,
      origin,
      challenge: loginChallenge,
      signCount: 3,
    });
    await expect(
      verifyAuthenticationResponse({
        payload: rollbackAssertion,
        expectedChallenge: loginChallenge,
        expectedOrigin: origin,
        expectedRpId: rpId,
        publicKeySpkiB64: verifiedReg.publicKeySpkiB64,
        algorithm: verifiedReg.algorithm,
        storedCounter: 5,
      })
    ).rejects.toThrow(/counter/i);

    // Tampered signature byte
    const tamperedSig = base64UrlToBytes(goodAssertion.response.signature);
    tamperedSig[tamperedSig.length - 1] ^= 0xff;
    await expect(
      verifyAuthenticationResponse({
        payload: {
          ...goodAssertion,
          response: {
            ...goodAssertion.response,
            signature: bytesToBase64Url(tamperedSig),
          },
        },
        expectedChallenge: loginChallenge,
        expectedOrigin: origin,
        expectedRpId: rpId,
        publicKeySpkiB64: verifiedReg.publicKeySpkiB64,
        algorithm: verifiedReg.algorithm,
        storedCounter: 5,
      })
    ).rejects.toThrow(/signature/i);
  });
});

describe('resolveRpConfig origin/rpId pinning', () => {
  it('pins production origin to APP_URL and keeps apex rpId for getsunlark.com subdomains', () => {
    const env = { APP_URL: 'https://app.getsunlark.com' } as unknown as Env;
    const spoofed = new URL('https://attacker.example.com/api/auth/passkey/login-verify');
    const cfg = resolveRpConfig(env, spoofed);
    expect(cfg.rpId).toBe('getsunlark.com');
    expect(cfg.origin).toBe('https://app.getsunlark.com');
  });

  it('falls back to BETTER_AUTH_URL when APP_URL is absent', () => {
    const env = { BETTER_AUTH_URL: 'https://center.sunlark.test' } as unknown as Env;
    const cfg = resolveRpConfig(env, new URL('https://spoof.test/api/auth/passkey/login-options'));
    expect(cfg.rpId).toBe('center.sunlark.test');
    expect(cfg.origin).toBe('https://center.sunlark.test');
  });

  it('allows localhost and 127.0.0.1 in local development', () => {
    const env = { APP_URL: 'https://app.getsunlark.com' } as unknown as Env;
    expect(resolveRpConfig(env, new URL('http://localhost:4321/api/auth/passkey/login-options'))).toEqual({
      rpId: 'localhost',
      origin: 'http://localhost:4321',
      rpName: 'Sunlark',
    });
    expect(resolveRpConfig(env, new URL('http://127.0.0.1:8788/api/auth/passkey/login-options'))).toEqual({
      rpId: '127.0.0.1',
      origin: 'http://127.0.0.1:8788',
      rpName: 'Sunlark',
    });
  });
});

describe('Single-use challenge consumption semantics', () => {
  it('consumes a valid challenge once, rejects replays, and rejects expired challenges', async () => {
    const { consumePasskeyChallenge, createPasskeyChallenge } = await import('@/lib/passkey');
    type StoredRow = {
      id: string;
      challenge: string;
      userId: string | null;
      purpose: string;
      expiresAt: string;
      createdAt: string;
    };
    const store = new Map<string, StoredRow>();

    // Minimal in-memory Drizzle-compatible double for delete().where().returning() & insert().values()
    const fakeDb = {
      insert: () => ({
        values: async (row: StoredRow) => {
          store.set(row.challenge, row);
        },
      }),
      delete: () => ({
        where: (condition: unknown) => {
          // Extract bound parameter strings from Drizzle SQL AST for exact simulation
          const extractParams = (node: unknown, out: string[] = []): string[] => {
            if (!node || typeof node !== 'object') return out;
            const rec = node as Record<string, unknown>;
            if (Array.isArray(rec.queryChunks)) {
              for (const chunk of rec.queryChunks) extractParams(chunk, out);
            } else if ('value' in rec && (typeof rec.value === 'string' || rec.value === null)) {
              if (typeof rec.value === 'string') out.push(rec.value);
            }
            return out;
          };
          const params = extractParams(condition);
          return {
            returning: async () => {
              const [challenge, purpose, userId] = params;
              const existing = challenge ? store.get(challenge) : undefined;
              if (!existing) return [];
              if (existing.purpose !== purpose) return [];
              if (userId !== undefined && existing.userId !== userId) return [];
              store.delete(challenge);
              return [existing];
            },
          };
        },
      }),
    };

    const created = await createPasskeyChallenge(fakeDb as never, {
      purpose: 'register',
      userId: 'user-1',
    });
    expect(store.size).toBe(1);

    // Wrong purpose rejected (and challenge remains? No, unmatched delete leaves it in store)
    const wrongPurpose = await consumePasskeyChallenge(fakeDb as never, {
      challenge: created.challenge,
      purpose: 'login',
      userId: 'user-1',
    });
    expect(wrongPurpose).toBeNull();

    // Wrong user rejected
    const wrongUser = await consumePasskeyChallenge(fakeDb as never, {
      challenge: created.challenge,
      purpose: 'register',
      userId: 'user-2',
    });
    expect(wrongUser).toBeNull();

    // Valid consume succeeds and removes row atomically
    const first = await consumePasskeyChallenge(fakeDb as never, {
      challenge: created.challenge,
      purpose: 'register',
      userId: 'user-1',
    });
    expect(first?.challenge).toBe(created.challenge);
    expect(store.size).toBe(0);

    // Replay fails
    const replay = await consumePasskeyChallenge(fakeDb as never, {
      challenge: created.challenge,
      purpose: 'register',
      userId: 'user-1',
    });
    expect(replay).toBeNull();

    // Expired challenge is deleted and returns null
    const expired = await createPasskeyChallenge(fakeDb as never, {
      purpose: 'login',
      userId: null,
    });
    const farFuture = new Date(Date.now() + 10 * 60 * 1000);
    const expiredResult = await consumePasskeyChallenge(fakeDb as never, {
      challenge: expired.challenge,
      purpose: 'login',
      now: farFuture,
    });
    expect(expiredResult).toBeNull();
    expect(store.size).toBe(0);
  });
});
