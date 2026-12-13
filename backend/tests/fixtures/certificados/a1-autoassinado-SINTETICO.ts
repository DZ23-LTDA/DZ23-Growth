import { createHash, createHmac, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

import type { KeyObject } from 'node:crypto';

/*
 * F4-D6: certificado A1 SINTETICO gerado no teste (nunca certificado real, nunca arquivo guardado no repositório).
 *
 * Monta, só com `node:crypto`, um certificado X.509 v3 autoassinado (ou emitido por uma "AC SINTETICO" também gerada
 * aqui) no formato do e-CNPJ da ICP-Brasil — CNPJ no CN ("NOME:CNPJ") e no otherName 2.16.76.1.3.3 do
 * subjectAltName (DOC-ICP-04) — e o empacota num PKCS#12 (.pfx) como o OpenSSL 3 exporta: chave em
 * pkcs8ShroudedKeyBag (PBES2/PBKDF2-SHA256/AES-256-CBC), certificados em CertBag e MAC HMAC-SHA256 com a derivação do
 * PKCS#12 (RFC 7292, apêndice B.2). Serve só para o teste criptográfico local (Plano §18.12).
 */

/* ------------------------------------------------------------------------------------------------
 * DER mínimo
 * ---------------------------------------------------------------------------------------------- */

function length(size: number): Buffer {
  if (size < 0x80) return Buffer.from([size]);
  const bytes: number[] = [];
  for (let rest = size; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

const tlv = (tag: number, content: Buffer) => Buffer.concat([Buffer.from([tag]), length(content.length), content]);
const seq = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]) => tlv(0x31, Buffer.concat(items));
const octet = (content: Buffer) => tlv(0x04, content);
const nullDer = () => Buffer.from([0x05, 0x00]);
const bool = (value: boolean) => tlv(0x01, Buffer.from([value ? 0xff : 0x00]));
const explicit = (tag: number, content: Buffer) => tlv(0xa0 + tag, content);
const utf8 = (text: string) => tlv(0x0c, Buffer.from(text, 'utf8'));
const printable = (text: string) => tlv(0x13, Buffer.from(text, 'ascii'));
const bitString = (content: Buffer) => tlv(0x03, Buffer.concat([Buffer.from([0]), content]));

function integer(value: number | Buffer): Buffer {
  let bytes = value;
  if (typeof bytes === 'number') {
    const hex = bytes.toString(16);
    bytes = Buffer.from(hex.length % 2 === 0 ? hex : `0${hex}`, 'hex');
  }
  while (bytes.length > 1 && bytes[0] === 0 && (bytes[1]! & 0x80) === 0) bytes = bytes.subarray(1);
  if ((bytes[0]! & 0x80) !== 0) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return tlv(0x02, bytes);
}

function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const bytes: number[] = [40 * parts[0]! + parts[1]!];
  for (const part of parts.slice(2)) {
    const chunk: number[] = [part & 0x7f];
    for (let rest = Math.floor(part / 128); rest > 0; rest = Math.floor(rest / 128)) chunk.unshift((rest & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

function utcTime(date: Date): Buffer {
  const pad = (value: number) => String(value).padStart(2, '0');
  const text = `${pad(date.getUTCFullYear() % 100)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return tlv(0x17, Buffer.from(text, 'ascii'));
}

const OID = {
  sha256WithRsa: '1.2.840.113549.1.1.11',
  commonName: '2.5.4.3',
  organization: '2.5.4.10',
  country: '2.5.4.6',
  basicConstraints: '2.5.29.19',
  keyUsage: '2.5.29.15',
  subjectAltName: '2.5.29.17',
  icpBrasilCnpj: '2.16.76.1.3.3',
  data: '1.2.840.113549.1.7.1',
  certBag: '1.2.840.113549.1.12.10.1.3',
  shroudedKeyBag: '1.2.840.113549.1.12.10.1.2',
  x509Certificate: '1.2.840.113549.1.9.22.1',
  localKeyId: '1.2.840.113549.1.9.21',
  sha256: '2.16.840.1.101.3.4.2.1',
} as const;

const algorithm = (dotted: string) => seq(oid(dotted), nullDer());

function name(commonName: string): Buffer {
  return seq(
    set(seq(oid(OID.country), printable('BR'))),
    set(seq(oid(OID.organization), utf8('ICP-Brasil SINTETICO'))),
    set(seq(oid(OID.commonName), utf8(commonName))),
  );
}

/* ------------------------------------------------------------------------------------------------
 * Chaves (geradas uma vez por processo de teste: RSA 2048 custa caro)
 * ---------------------------------------------------------------------------------------------- */

type KeyPair = { publicKey: KeyObject; privateKey: KeyObject };
const keyCache = new Map<string, KeyPair>();

function keyPair(label: string): KeyPair {
  let pair = keyCache.get(label);
  if (!pair) {
    pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
    keyCache.set(label, pair);
  }
  return pair;
}

/* ------------------------------------------------------------------------------------------------
 * Certificado
 * ---------------------------------------------------------------------------------------------- */

export type CnpjPlacement = 'san_e_cn' | 'so_san' | 'so_cn' | 'nenhum';

type CertificateSpec = {
  subjectCn: string;
  issuerCn: string;
  subjectKey: KeyPair;
  issuerKey: KeyPair;
  notBefore: Date;
  notAfter: Date;
  ca: boolean;
  sanCnpj: string | null;
};

function certificate(spec: CertificateSpec): Buffer {
  const extensions: Buffer[] = [
    seq(oid(OID.basicConstraints), bool(true), octet(seq(...(spec.ca ? [bool(true)] : [])))),
    // digitalSignature + nonRepudiation + keyEncipherment (e-CNPJ); keyCertSign + cRLSign na AC.
    seq(oid(OID.keyUsage), bool(true), octet(bitString(Buffer.from([spec.ca ? 0x06 : 0xe0])))),
  ];
  if (spec.sanCnpj !== null) {
    const otherName = explicit(0, Buffer.concat([oid(OID.icpBrasilCnpj), explicit(0, octet(Buffer.from(spec.sanCnpj, 'ascii')))]));
    extensions.push(seq(oid(OID.subjectAltName), octet(seq(otherName))));
  }
  const tbs = seq(
    explicit(0, integer(2)),
    integer(Buffer.concat([Buffer.from([0x01]), randomBytes(15)])),
    algorithm(OID.sha256WithRsa),
    name(spec.issuerCn),
    seq(utcTime(spec.notBefore), utcTime(spec.notAfter)),
    name(spec.subjectCn),
    spec.subjectKey.publicKey.export({ type: 'spki', format: 'der' }),
    explicit(3, seq(...extensions)),
  );
  const signature = sign('sha256', tbs, spec.issuerKey.privateKey);
  return seq(tbs, algorithm(OID.sha256WithRsa), bitString(signature));
}

/* ------------------------------------------------------------------------------------------------
 * PKCS#12
 * ---------------------------------------------------------------------------------------------- */

/** Derivação de chave do PKCS#12 (RFC 7292 B.2) com SHA-256 (u = 32, v = 64). */
function pkcs12Kdf(password: string, salt: Buffer, id: number, iterations: number, size: number): Buffer {
  const u = 32;
  const v = 64;
  const bmp = Buffer.alloc((password.length + 1) * 2);
  for (let index = 0; index < password.length; index += 1) bmp.writeUInt16BE(password.charCodeAt(index), index * 2);
  const fill = (source: Buffer) => {
    if (source.length === 0) return Buffer.alloc(0);
    const out = Buffer.alloc(v * Math.ceil(source.length / v));
    for (let index = 0; index < out.length; index += 1) out[index] = source[index % source.length]!;
    return out;
  };
  const block = Buffer.concat([fill(salt), fill(bmp)]);
  const diversifier = Buffer.alloc(v, id);
  const result: Buffer[] = [];
  for (let produced = 0; produced < size; produced += u) {
    let a = createHash('sha256').update(Buffer.concat([diversifier, block])).digest();
    for (let round = 1; round < iterations; round += 1) a = createHash('sha256').update(a).digest();
    result.push(a);
    const b = Buffer.alloc(v);
    for (let index = 0; index < v; index += 1) b[index] = a[index % u]!;
    for (let offset = 0; offset < block.length; offset += v) {
      let carry = 1;
      for (let index = v - 1; index >= 0; index -= 1) {
        const sum = block[offset + index]! + b[index]! + carry;
        block[offset + index] = sum & 0xff;
        carry = sum >> 8;
      }
    }
  }
  return Buffer.concat(result).subarray(0, size);
}

function pfx(options: { leaf: Buffer; extra: Buffer[]; privateKey: KeyObject; password: string }): Buffer {
  // localKeyId só liga a chave ao certificado (qualquer octet string serve): SHA-256, sem SHA-1 (FIX-CI-O12, CodeQL).
  const keyId = createHash('sha256').update(options.leaf).digest();
  const keyIdAttribute = set(seq(oid(OID.localKeyId), set(octet(keyId))));
  const certBag = (der: Buffer, attributes?: Buffer) => seq(
    oid(OID.certBag),
    explicit(0, seq(oid(OID.x509Certificate), explicit(0, octet(der)))),
    ...(attributes ? [attributes] : []),
  );
  const encryptedKey = options.privateKey.export({ type: 'pkcs8', format: 'der', cipher: 'aes-256-cbc', passphrase: options.password });
  const keyBag = seq(oid(OID.shroudedKeyBag), explicit(0, encryptedKey), keyIdAttribute);
  const dataInfo = (content: Buffer) => seq(oid(OID.data), explicit(0, octet(content)));
  const authenticatedSafe = seq(
    dataInfo(seq(certBag(options.leaf, keyIdAttribute), ...options.extra.map((der) => certBag(der)))),
    dataInfo(seq(keyBag)),
  );
  const salt = randomBytes(16);
  const iterations = 2048;
  const macKey = pkcs12Kdf(options.password, salt, 3, iterations, 32);
  const mac = createHmac('sha256', macKey).update(authenticatedSafe).digest();
  return seq(
    integer(3),
    dataInfo(authenticatedSafe),
    seq(seq(algorithm(OID.sha256), octet(mac)), octet(salt), integer(iterations)),
  );
}

/* ------------------------------------------------------------------------------------------------
 * API do teste
 * ---------------------------------------------------------------------------------------------- */

export const SENHA_A1_SINTETICO = 'senha-SINTETICO-a1-d6';

export type A1SinteticoOptions = {
  /** CNPJ (14 posições, alfanumérico aceito) gravado no certificado. */
  cnpj: string;
  notBefore: Date;
  notAfter: Date;
  password?: string;
  /** Emitido por uma "AC SINTETICO" (cadeia completa no PFX) em vez de autoassinado. */
  comCadeia?: boolean;
  /** Onde o CNPJ aparece (padrão: SAN e CN, como no e-CNPJ). */
  cnpjEm?: CnpjPlacement;
  /** Outro CNPJ no SAN (para testar CN × SAN divergentes). */
  cnpjNoSan?: string;
};

export type A1Sintetico = {
  pfx: Buffer;
  /** Certificado do titular em DER (para conferir a impressão digital). */
  leafDer: Buffer;
  sha256Fingerprint: string;
  password: string;
};

export function gerarA1Sintetico(options: A1SinteticoOptions): A1Sintetico {
  const password = options.password ?? SENHA_A1_SINTETICO;
  const placement = options.cnpjEm ?? 'san_e_cn';
  const subjectCn = placement === 'san_e_cn' || placement === 'so_cn' ? `EMPRESA SINTETICO LTDA:${options.cnpj}` : 'EMPRESA SINTETICO LTDA';
  const sanCnpj = placement === 'san_e_cn' || placement === 'so_san' ? (options.cnpjNoSan ?? options.cnpj) : null;
  const leafKey = keyPair('titular');
  let leaf: Buffer;
  const extra: Buffer[] = [];
  if (options.comCadeia) {
    const caKey = keyPair('ac');
    const caNotBefore = new Date(options.notBefore.getTime() - 86_400_000);
    const caNotAfter = new Date(options.notAfter.getTime() + 365 * 86_400_000);
    extra.push(certificate({ subjectCn: 'AC SINTETICO RAIZ', issuerCn: 'AC SINTETICO RAIZ', subjectKey: caKey, issuerKey: caKey, notBefore: caNotBefore, notAfter: caNotAfter, ca: true, sanCnpj: null }));
    leaf = certificate({ subjectCn, issuerCn: 'AC SINTETICO RAIZ', subjectKey: leafKey, issuerKey: caKey, notBefore: options.notBefore, notAfter: options.notAfter, ca: false, sanCnpj });
  } else {
    leaf = certificate({ subjectCn, issuerCn: subjectCn, subjectKey: leafKey, issuerKey: leafKey, notBefore: options.notBefore, notAfter: options.notAfter, ca: false, sanCnpj });
  }
  return {
    pfx: pfx({ leaf, extra, privateKey: leafKey.privateKey, password }),
    leafDer: leaf,
    sha256Fingerprint: createHash('sha256').update(leaf).digest('hex'),
    password,
  };
}
