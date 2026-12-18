import crypto from 'node:crypto';

function derLength(len: number): Buffer {
  if (len < 0x80) {
    return Buffer.from([len]);
  }
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(items: Buffer[]): Buffer {
  return derTag(0x30, Buffer.concat(items));
}

function derSet(items: Buffer[]): Buffer {
  return derTag(0x31, Buffer.concat(items));
}

function derInteger(bytes: Buffer): Buffer {
  let trimmed = bytes;
  while (trimmed.length > 1 && trimmed[0] === 0 && (trimmed[1]! & 0x80) === 0) {
    trimmed = trimmed.subarray(1);
  }
  if ((trimmed[0]! & 0x80) !== 0) {
    trimmed = Buffer.concat([Buffer.from([0x00]), trimmed]);
  }
  return derTag(0x02, trimmed);
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return derTag(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTag(0x04, bytes);
}

function derOid(oid: string): Buffer {
  const parts = oid.split('.').map(Number);
  const out: number[] = [parts[0]! * 40 + parts[1]!];
  for (let i = 2; i < parts.length; i += 1) {
    let val = parts[i]!;
    if (val === 0) {
      out.push(0);
      continue;
    }
    const encoded: number[] = [];
    while (val > 0) {
      encoded.unshift(val & 0x7f);
      val >>= 7;
    }
    for (let j = 0; j < encoded.length - 1; j += 1) {
      encoded[j] = encoded[j]! | 0x80;
    }
    out.push(...encoded);
  }
  return derTag(0x06, Buffer.from(out));
}

function derUtf8String(text: string): Buffer {
  return derTag(0x0c, Buffer.from(text, 'utf8'));
}

function derBoolean(val: boolean): Buffer {
  return derTag(0x01, Buffer.from([val ? 0xff : 0x00]));
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, '0');
  const yy = pad(date.getUTCFullYear() % 100);
  const mm = pad(date.getUTCMonth() + 1);
  const dd = pad(date.getUTCDate());
  const hh = pad(date.getUTCHours());
  const mi = pad(date.getUTCMinutes());
  const ss = pad(date.getUTCSeconds());
  return derTag(0x17, Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, 'ascii'));
}

function derExplicit(tagNum: number, content: Buffer): Buffer {
  return derTag(0xa0 | tagNum, content);
}

const OID_ECDSA_SHA256 = '1.2.840.10045.4.3.2';
const OID_CN = '2.5.4.3';
const OID_O = '2.5.4.10';
const OID_OU = '2.5.4.11';
const OID_BASIC_CONSTRAINTS = '2.5.29.19';
const OID_KEY_USAGE = '2.5.29.15';
const OID_SUBJECT_ALT_NAME = '2.5.29.17';

export interface CertSubject {
  cn: string;
  o?: string;
  ou?: string;
}

function encodeName(subject: CertSubject): Buffer {
  const rdns: Buffer[] = [];
  if (subject.o) {
    rdns.push(derSet([derSequence([derOid(OID_O), derUtf8String(subject.o)])]));
  }
  if (subject.ou) {
    rdns.push(derSet([derSequence([derOid(OID_OU), derUtf8String(subject.ou)])]));
  }
  rdns.push(derSet([derSequence([derOid(OID_CN), derUtf8String(subject.cn)])]));
  return derSequence(rdns);
}

function encodeSanExtension(dnsNames: string[], ips: string[]): Buffer {
  const names: Buffer[] = [];
  for (const dns of dnsNames) {
    names.push(derTag(0x82, Buffer.from(dns, 'ascii')));
  }
  for (const ip of ips) {
    const octets = ip.split('.').map(Number);
    names.push(derTag(0x87, Buffer.from(octets)));
  }
  const sanValue = derSequence(names);
  return derSequence([derOid(OID_SUBJECT_ALT_NAME), derOctetString(sanValue)]);
}

function toPem(label: string, der: Buffer): string {
  const b64 = der.toString('base64');
  const lines: string[] = [];
  for (let i = 0; i < b64.length; i += 64) {
    lines.push(b64.slice(i, i + 64));
  }
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

export interface GeneratedCert {
  readonly certPem: string;
  readonly certDer: Buffer;
  readonly keyPem: string;
  readonly privateKey: crypto.KeyObject;
  readonly sha256: string;
  readonly subject: CertSubject;
}

export function generateEcdsaCert(options: {
  subject: CertSubject;
  isCa?: boolean;
  issuer?: GeneratedCert;
  dnsNames?: string[];
  ipv4Addresses?: string[];
  validDays?: number;
  passphrase?: string;
}): GeneratedCert {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
  });

  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer;
  const serialBytes = crypto.randomBytes(16);
  serialBytes[0] = serialBytes[0]! & 0x7f;
  if (serialBytes[0] === 0) {
    serialBytes[0] = 1;
  }

  const now = new Date(Date.now() - 60_000);
  const expires = new Date(Date.now() + (options.validDays ?? 7) * 24 * 60 * 60 * 1000);

  const sigAlg = derSequence([derOid(OID_ECDSA_SHA256)]);
  const issuerName = encodeName(options.issuer ? options.issuer.subject : options.subject);
  const subjectName = encodeName(options.subject);

  const extensions: Buffer[] = [];
  const basicConstraintsVal = options.isCa
    ? derSequence([derBoolean(true)])
    : derSequence([]);
  extensions.push(
    derSequence([
      derOid(OID_BASIC_CONSTRAINTS),
      derBoolean(true),
      derOctetString(basicConstraintsVal),
    ]),
  );

  // KeyUsage: CA => keyCertSign(bit5) | cRLSign(bit6) = 0x06 (1 unused bit)
  // Leaf => digitalSignature(bit0) = 0x80 (7 unused bits)
  const keyUsageBits = options.isCa
    ? derBitString(Buffer.from([0x06]), 1)
    : derBitString(Buffer.from([0x80]), 7);
  extensions.push(
    derSequence([
      derOid(OID_KEY_USAGE),
      derBoolean(true),
      derOctetString(keyUsageBits),
    ]),
  );

  const dnsNames = options.dnsNames ?? [];
  const ips = options.ipv4Addresses ?? [];
  if (dnsNames.length > 0 || ips.length > 0) {
    extensions.push(encodeSanExtension(dnsNames, ips));
  }

  const tbs = derSequence([
    derExplicit(0, derInteger(Buffer.from([2]))), // v3
    derInteger(serialBytes),
    sigAlg,
    issuerName,
    derSequence([derUtcTime(now), derUtcTime(expires)]),
    subjectName,
    spkiDer,
    derExplicit(3, derSequence(extensions)),
  ]);

  const signingKey = options.issuer ? options.issuer.privateKey : privateKey;
  const sig = crypto.sign('sha256', tbs, signingKey);
  const certDer = derSequence([tbs, sigAlg, derBitString(sig, 0)]);
  const certPem = toPem('CERTIFICATE', certDer);
  const sha256 = crypto.createHash('sha256').update(certDer).digest('hex');

  const keyPem = options.passphrase
    ? (privateKey.export({
        type: 'pkcs8',
        format: 'pem',
        cipher: 'aes-256-cbc',
        passphrase: options.passphrase,
      }) as string)
    : (privateKey.export({ type: 'pkcs8', format: 'pem' }) as string);

  return {
    certPem,
    certDer,
    keyPem,
    privateKey,
    sha256,
    subject: options.subject,
  };
}
