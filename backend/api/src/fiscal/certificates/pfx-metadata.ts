import { X509Certificate } from 'node:crypto';
import { Duplex } from 'node:stream';
import * as stream from 'node:stream';
import tls from 'node:tls';

import { normalizeCnpj } from '../../../../shared/src/cnpj.js';
import { CertificateError } from './certificate.errors.js';

/**
 * F4-D6: leitura do certificado A1 (.pfx/.p12) SÓ EM MEMÓRIA, sem dependência nova.
 *
 * 1. O OpenSSL do Node abre o PKCS#12 com a senha (`tls.createSecureContext({ pfx, passphrase })`): confere o MAC
 *    (senha errada → CERTIFICATE_PASSWORD_INVALID), decifra a chave e confere que a chave é do certificado.
 * 2. Para ler a cadeia que veio no arquivo, o contexto serve um aperto de mão TLS em memória (par de streams, sem
 *    rede): o lado cliente recebe o certificado do titular e os da certificadora (`getPeerCertificate(true)`).
 * 3. Cada elo é conferido com `X509Certificate.checkIssued` + `verify` (assinatura da certificadora). Autoassinado,
 *    completa (até uma raiz autoassinada) ou incompleta (a raiz não veio no arquivo). Confiança ICP-Brasil não é
 *    decidida aqui: o emissor fiscal confere a cadeia oficial; o DZ23 só recusa autoassinado fora de teste.
 * 4. CNPJ do titular (DOC-ICP-04, e-CNPJ): otherName 2.16.76.1.3.3 do subjectAltName e o fim do CN ("NOME:CNPJ").
 *    Divergentes → CERTIFICATE_INVALID; nenhum → CERTIFICATE_CNPJ_NOT_FOUND. CNPJ alfanumérico aceito (normalizeCnpj).
 *
 * Nada daqui grava, registra em log ou devolve a senha, o arquivo ou a mensagem crua do OpenSSL.
 */

export type CertificateChainStatus = 'autoassinado' | 'completa' | 'incompleta';

export interface PfxMetadata {
  /** CNPJ do titular (14 posições, alfanumérico aceito). */
  cnpj: string;
  /** Titular e emissor no formato do Node (`C=BR, O=..., CN=...`), uma linha. */
  subject: string;
  issuer: string;
  /** Número de série em hexadecimal maiúsculo. */
  serialNumber: string;
  notBefore: string;
  notAfter: string;
  /** SHA-256 do certificado público (DER), hexadecimal minúsculo sem separador. */
  sha256Fingerprint: string;
  chainStatus: CertificateChainStatus;
  chainLength: number;
  /** Titular da raiz da cadeia (quando veio no arquivo). */
  rootSubject: string | null;
}

/** Tamanho aceito do arquivo (o mesmo da rota antiga: até 5 MB). */
export const PFX_MIN_BYTES = 100;
export const PFX_MAX_BYTES = 5_242_880;
const HANDSHAKE_TIMEOUT_MS = 5_000;
const ICP_BRASIL_CNPJ_OID = '2.16.76.1.3.3';
const MAX_CHAIN = 10;

export async function readPfxMetadata(pfx: Uint8Array, password: string, options: { timeoutMs?: number } = {}): Promise<PfxMetadata> {
  if (!(pfx instanceof Uint8Array) || pfx.byteLength < PFX_MIN_BYTES || pfx.byteLength > PFX_MAX_BYTES || pfx[0] !== 0x30) {
    throw new CertificateError('CERTIFICATE_FILE_INVALID');
  }
  if (typeof password !== 'string' || password.length === 0 || password.length > 256) throw new CertificateError('CERTIFICATE_PASSWORD_INVALID');

  const context = openContext(Buffer.from(pfx.buffer, pfx.byteOffset, pfx.byteLength), password);
  const chain = await servedChain(context, options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS);
  const leaf = chain[0]!;
  const { chainStatus, rootSubject } = chainStatusOf(chain);
  return {
    cnpj: cnpjOf(leaf),
    subject: oneLine(leaf.subject),
    issuer: oneLine(leaf.issuer),
    serialNumber: leaf.serialNumber.toUpperCase(),
    notBefore: isoOf(leaf.validFrom),
    notAfter: isoOf(leaf.validTo),
    sha256Fingerprint: leaf.fingerprint256.replace(/:/gu, '').toLowerCase(),
    chainStatus,
    chainLength: chain.length,
    rootSubject,
  };
}

/* ------------------------------------------------------------------------------------------------
 * 1. Abrir o PKCS#12
 * ---------------------------------------------------------------------------------------------- */

function openContext(pfx: Buffer, password: string): tls.SecureContext {
  try {
    return tls.createSecureContext({ pfx, passphrase: password });
  } catch (error) {
    // Só o tipo do problema decide o código; a mensagem crua nunca sai daqui.
    const text = error instanceof Error ? error.message.toLowerCase() : '';
    if (text.includes('mac verify') || text.includes('bad decrypt') || text.includes('invalid password')) throw new CertificateError('CERTIFICATE_PASSWORD_INVALID');
    if (text.includes('unsupported')) throw new CertificateError('CERTIFICATE_FORMAT_UNSUPPORTED');
    if (text.includes('key values mismatch') || text.includes('key too small') || text.includes('md too weak')) throw new CertificateError('CERTIFICATE_INVALID');
    throw new CertificateError('CERTIFICATE_FILE_INVALID');
  }
}

/* ------------------------------------------------------------------------------------------------
 * 2. Cadeia que veio no arquivo (aperto de mão TLS só em memória)
 * ---------------------------------------------------------------------------------------------- */

type PeerCertificateLike = { raw?: Buffer; fingerprint256?: string; issuerCertificate?: PeerCertificateLike };

/** Node ≥ 22.6 tem `stream.duplexPair`; antes, um par equivalente. */
function pair(): [Duplex, Duplex] {
  const native = (stream as { duplexPair?: () => [Duplex, Duplex] }).duplexPair;
  if (native) return native();
  const left: Duplex = new Duplex({ read() {}, write(chunk, _encoding, done) { right.push(chunk); done(); }, final(done) { right.push(null); done(); } });
  const right: Duplex = new Duplex({ read() {}, write(chunk, _encoding, done) { left.push(chunk); done(); }, final(done) { left.push(null); done(); } });
  return [left, right];
}

function servedChain(context: tls.SecureContext, timeoutMs: number): Promise<X509Certificate[]> {
  return new Promise((resolve, reject) => {
    const [serverSide, clientSide] = pair();
    const server = new tls.TLSSocket(serverSide, { isServer: true, secureContext: context });
    let settled = false;
    const finish = (error: CertificateError | null, chain?: X509Certificate[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      server.destroy();
      if (error || !chain) reject(error ?? new CertificateError('CERTIFICATE_INVALID'));
      else resolve(chain);
    };
    const client = tls.connect({ socket: clientSide, rejectUnauthorized: false, servername: 'certificado.dz23.invalid' }, () => {
      try {
        const chain: X509Certificate[] = [];
        const seen = new Set<string>();
        let current = client.getPeerCertificate(true) as PeerCertificateLike | undefined;
        while (current?.raw && chain.length < MAX_CHAIN) {
          const fingerprint = current.fingerprint256 ?? '';
          if (seen.has(fingerprint)) break;
          seen.add(fingerprint);
          chain.push(new X509Certificate(current.raw));
          current = current.issuerCertificate;
        }
        finish(chain.length > 0 ? null : new CertificateError('CERTIFICATE_INVALID'), chain);
      } catch {
        finish(new CertificateError('CERTIFICATE_INVALID'));
      }
    });
    const timer = setTimeout(() => finish(new CertificateError('CERTIFICATE_INVALID')), timeoutMs);
    timer.unref?.();
    client.on('error', () => finish(new CertificateError('CERTIFICATE_INVALID')));
    server.on('error', () => finish(new CertificateError('CERTIFICATE_INVALID')));
  });
}

/* ------------------------------------------------------------------------------------------------
 * 3. Elos da cadeia
 * ---------------------------------------------------------------------------------------------- */

/** Nome do emissor = titular do outro e assinatura conferida com a chave pública dele. */
function signedBy(certificate: X509Certificate, issuer: X509Certificate): boolean {
  try {
    return certificate.issuer === issuer.subject && certificate.verify(issuer.publicKey);
  } catch {
    return false;
  }
}

function chainStatusOf(chain: X509Certificate[]): { chainStatus: CertificateChainStatus; rootSubject: string | null } {
  const leaf = chain[0]!;
  if (chain.length === 1 && signedBy(leaf, leaf)) return { chainStatus: 'autoassinado', rootSubject: oneLine(leaf.subject) };
  for (let index = 0; index + 1 < chain.length; index += 1) {
    if (!signedBy(chain[index]!, chain[index + 1]!)) throw new CertificateError('CERTIFICATE_CHAIN_INVALID');
  }
  const last = chain[chain.length - 1]!;
  if (chain.length > 1 && signedBy(last, last)) return { chainStatus: 'completa', rootSubject: oneLine(last.subject) };
  return { chainStatus: 'incompleta', rootSubject: null };
}

/* ------------------------------------------------------------------------------------------------
 * 4. CNPJ do titular
 * ---------------------------------------------------------------------------------------------- */

function cnpjOf(leaf: X509Certificate): string {
  const fromSan = sanCnpj(leaf.raw);
  const fromCn = cnCnpj(leaf.subject);
  if (fromSan && fromCn && fromSan !== fromCn) throw new CertificateError('CERTIFICATE_INVALID');
  const cnpj = fromSan ?? fromCn;
  if (!cnpj) throw new CertificateError('CERTIFICATE_CNPJ_NOT_FOUND');
  return cnpj;
}

function cnCnpj(subject: string): string | null {
  const cn = subject.split('\n').find((line) => line.startsWith('CN='))?.slice(3) ?? '';
  const separator = cn.lastIndexOf(':');
  return separator >= 0 ? normalizeCnpj(cn.slice(separator + 1).trim()) : null;
}

type Tlv = { tag: number; start: number; end: number; next: number };

function readTlv(der: Buffer, offset: number): Tlv {
  if (offset + 2 > der.length) throw new CertificateError('CERTIFICATE_INVALID');
  const tag = der[offset]!;
  let length = der[offset + 1]!;
  let start = offset + 2;
  if (length & 0x80) {
    const bytes = length & 0x7f;
    if (bytes === 0 || bytes > 4 || start + bytes > der.length) throw new CertificateError('CERTIFICATE_INVALID');
    length = 0;
    for (let index = 0; index < bytes; index += 1) length = length * 256 + der[start + index]!;
    start += bytes;
  }
  const end = start + length;
  if (end > der.length) throw new CertificateError('CERTIFICATE_INVALID');
  return { tag, start, end, next: end };
}

function children(der: Buffer, parent: Tlv): Tlv[] {
  const items: Tlv[] = [];
  for (let offset = parent.start; offset < parent.end;) {
    const item = readTlv(der, offset);
    items.push(item);
    offset = item.next;
  }
  return items;
}

function decodeOid(der: Buffer, item: Tlv): string {
  const bytes = der.subarray(item.start, item.end);
  if (bytes.length === 0) return '';
  const parts = [Math.floor(bytes[0]! / 40), bytes[0]! % 40];
  let value = 0;
  for (const byte of bytes.subarray(1)) {
    value = value * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      parts.push(value);
      value = 0;
    }
  }
  return parts.join('.');
}

/** CNPJ do otherName 2.16.76.1.3.3 (OCTET/Printable/UTF8/IA5 String) no subjectAltName; `null` se não houver. */
function sanCnpj(raw: Buffer): string | null {
  const certificate = readTlv(raw, 0);
  const tbs = children(raw, certificate)[0];
  if (!tbs) throw new CertificateError('CERTIFICATE_INVALID');
  const extensionsWrapper = children(raw, tbs).find((item) => item.tag === 0xa3);
  if (!extensionsWrapper) return null;
  const extensions = children(raw, extensionsWrapper)[0];
  if (!extensions) return null;
  for (const extension of children(raw, extensions)) {
    const parts = children(raw, extension);
    if (parts[0]?.tag !== 0x06 || decodeOid(raw, parts[0]) !== '2.5.29.17') continue;
    const value = parts[parts.length - 1]!;
    const names = readTlv(raw, value.start);
    for (const general of children(raw, names)) {
      if (general.tag !== 0xa0) continue; // otherName [0]
      const [typeId, wrapped] = children(raw, general);
      if (!typeId || !wrapped || decodeOid(raw, typeId) !== ICP_BRASIL_CNPJ_OID) continue;
      const inner = readTlv(raw, wrapped.start);
      const text = raw.subarray(inner.start, inner.end).toString('latin1').trim();
      const cnpj = normalizeCnpj(text);
      if (!cnpj) throw new CertificateError('CERTIFICATE_INVALID');
      return cnpj;
    }
  }
  return null;
}

/* ------------------------------------------------------------------------------------------------
 * Apoio
 * ---------------------------------------------------------------------------------------------- */

const oneLine = (value: string) => value.split('\n').map((part) => part.trim()).filter(Boolean).join(', ').slice(0, 500);

function isoOf(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new CertificateError('CERTIFICATE_INVALID');
  return date.toISOString();
}
