import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { open, readFile, rename, truncate, writeFile } from 'node:fs/promises';

/*
 * SEG-13: o registro dos apagamentos fora do banco (docs/security/politica-de-retencao.md, "Cópias de segurança"). Um arquivo com uma linha por
 * apagamento e por mudança de acesso (senha, vínculo, papel, perfil e aplicativo autenticador): o que foi, a empresa, o identificador, um resumo irreversível e a hora. Nenhum nome, telefone, e-mail ou texto, mas identificador é dado
 * pseudonimizado: quem acessa e por quanto tempo está na política. Cada linha leva o resumo da anterior, e a
 * cabeça (arquivo ao lado) diz quantas linhas há e o resumo da última: linha tirada, trocada ou cortada aparece na leitura.
 *
 * O encadeamento mostra perda e estrago. Contra quem reescreve os dois arquivos, a cabeça é assinada (HMAC) com a chave do sistema
 * (PRIVACY_ERASURE_LOG_KEY), que nunca vai para os arquivos: com a chave, cabeça sem assinatura ou com outra não é aceita.
 */
export const ERASURE_KINDS = ['registro', 'documento', 'arquivo', 'arquivo_nome', 'conversa', 'conversa_registro', 'registro_sofia', 'titular', 'senha', 'vinculo_fim', 'vinculo_volta', 'papel', 'perfil', 'aplicativo_fim', 'aplicativo_volta'] as const;
export type ErasureKind = (typeof ERASURE_KINDS)[number];
/** PEND-345: o acesso de cada pessoa, que pode mudar mais de uma vez; o apagamento acontece uma vez só. */
export const ACCESS_KINDS = ['senha', 'vinculo_fim', 'vinculo_volta', 'papel', 'perfil', 'aplicativo_fim', 'aplicativo_volta'] as const satisfies readonly ErasureKind[];
export type AccessKind = (typeof ACCESS_KINDS)[number];
export const isAccessKind = (kind: ErasureKind): kind is AccessKind => (ACCESS_KINDS as readonly ErasureKind[]).includes(kind);

export interface Erasure { kind: ErasureKind; tenantId: string; companyId: string; subjectId: string; digest: string; erasedAt: string }
/** `origin`: de que sistema é o registro (dz23_private.privacy_erasure_origin). */
export interface ErasureLogHead {
  count: number;
  hash: string;
  /** Hora do banco. */
  exportedAt: string;
  origin?: string;
  /** Número do último apagamento que o banco tinha; `closed`: exportado com o sistema já parado e nenhum apagamento em curso. */
  sequence?: number;
  closed?: true;
  /** Hora do banco em que este arquivo foi começado: o que foi apagado antes só está nele se o banco daquela hora ainda sabia. */
  startedAt?: string;
  /** PEND-345: hora do banco desde quando ele anota as mudanças de acesso. */
  accessSince?: string;
  signature?: string;
}
/** O que a exportação sabe do banco na hora dela. */
export interface ErasureExport { at: Date; origin?: string; sequence?: number | undefined; closed?: boolean; startedAt?: string | undefined; accessSince?: string | undefined }
export interface ErasureLog { entries: Erasure[]; head: ErasureLogHead | null; /** Bytes até a última linha inteira. */ size: number; lastHash: string }

export class ErasureLogError extends Error {
  constructor(readonly code: 'ERASURE_LOG_BROKEN' | 'ERASURE_LOG_SIGNATURE' | 'ERASURE_LOG_MISSING' | 'ERASURE_LOG_NEW' | 'ERASURE_LOG_STALE' | 'ERASURE_RECOVERY_OPEN' | 'ERASURE_DATABASE_BEHIND' | 'ERASURE_LOG_OTHER_SYSTEM', message: string) {
    super(message);
    this.name = 'ErasureLogError';
  }
}

const FIRST_HASH = '0'.repeat(64);
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
export const erasureKey = (entry: Pick<Erasure, 'kind' | 'subjectId' | 'erasedAt'>): string => `${entry.kind}:${entry.subjectId}${isAccessKind(entry.kind) ? `:${entry.erasedAt}` : ''}`;
export const erasureDigest = (entry: Omit<Erasure, 'digest' | 'erasedAt'>): string => sha256(`${entry.kind}:${entry.tenantId}:${entry.companyId}:${entry.subjectId}`);
export const erasureHeadPath = (path: string): string => `${path}.cabeca.json`;

const canonical = (entry: Erasure): string => JSON.stringify([entry.kind, entry.tenantId, entry.companyId, entry.subjectId, entry.digest, entry.erasedAt]);
const lineOf = (entry: Erasure, previous: string): { line: string; hash: string } => {
  const hash = sha256(`${previous}\n${canonical(entry)}`);
  return { line: `${JSON.stringify({ ...entry, hash })}\n`, hash };
};

const signatureOf = (head: ErasureLogHead, key: string): string =>
  createHmac('sha256', key).update(JSON.stringify(['dz23-registro-de-apagamentos', head.count, head.hash, head.exportedAt, head.origin ?? null, head.sequence ?? null, head.closed === true, ...(head.startedAt === undefined ? [] : [head.startedAt]), ...(head.accessSince === undefined ? [] : [{ accessSince: head.accessSince }])]), 'utf8').digest('hex');

function checkSignature(head: ErasureLogHead, key: string | undefined): void {
  const refused = (detail: string): ErasureLogError => new ErasureLogError('ERASURE_LOG_SIGNATURE', `${detail} Use a cópia do registro que fica fora do servidor, com a chave PRIVACY_ERASURE_LOG_KEY deste sistema.`);
  if (key === undefined) {
    if (head.signature !== undefined) throw refused('O registro de apagamentos é assinado, e falta a chave para conferir.');
    return;
  }
  const [given, expected] = [Buffer.from(String(head.signature ?? ''), 'utf8'), Buffer.from(signatureOf(head, key), 'utf8')];
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) throw refused('A assinatura do registro de apagamentos não confere.');
}

async function textOf(path: string): Promise<string | null> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** A hora exatamente como este arquivo a grava: qualquer outra coisa não diz até quando o registro vai. */
const isInstant = (value: unknown): boolean => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;

const broken = (detail: string): ErasureLogError => new ErasureLogError('ERASURE_LOG_BROKEN', `O registro de apagamentos está incompleto ou foi alterado (${detail}). Use a cópia dele que fica fora do servidor.`);

/** Lê e confere tudo. Sem os dois arquivos: registro ainda vazio. Só um deles: falta o outro. `key`: a chave da assinatura. */
export async function readErasureLog(path: string, key?: string): Promise<ErasureLog> {
  const [text, headText] = [await textOf(path), await textOf(erasureHeadPath(path))];
  if (text === null && headText === null) return { entries: [], head: null, size: 0, lastHash: FIRST_HASH };
  if (text === null || headText === null) throw broken(text === null ? 'falta o arquivo' : 'falta a cabeça');
  let head: ErasureLogHead;
  try {
    head = (JSON.parse(headText) ?? {}) as ErasureLogHead;
  } catch {
    throw broken('a cabeça não dá para ler');
  }
  if (!Number.isSafeInteger(head.count) || head.count < 0 || !isInstant(head.exportedAt) || (head.origin !== undefined && !/^[0-9a-f]{64}$/u.test(String(head.origin)))
    || (head.sequence !== undefined && (!Number.isSafeInteger(head.sequence) || head.sequence < 0)) || (head.closed !== undefined && head.closed !== true) || (head.startedAt !== undefined && !isInstant(head.startedAt)) || (head.accessSince !== undefined && !isInstant(head.accessSince))) throw broken('a cabeça não dá para ler');
  checkSignature(head, key);

  const entries: Erasure[] = [];
  let [lastHash, size] = [FIRST_HASH, 0];
  if (head.count === 0 && head.hash !== FIRST_HASH) throw broken('a cabeça não confere');
  const lines = text.split('\n');
  // Depois da última quebra: vazio, ou o pedaço de uma gravação interrompida, que nunca entrou na cabeça.
  lines.pop();
  for (const [index, line] of lines.entries()) {
    let entry: Erasure & { hash: string };
    try {
      entry = JSON.parse(line) as Erasure & { hash: string };
    } catch {
      throw broken(`linha ${index + 1}`);
    }
    const next = lineOf({ kind: entry.kind, tenantId: entry.tenantId, companyId: entry.companyId, subjectId: entry.subjectId, digest: entry.digest, erasedAt: entry.erasedAt }, lastHash);
    if (next.hash !== entry.hash || !ERASURE_KINDS.includes(entry.kind) || erasureDigest(entry) !== entry.digest) throw broken(`linha ${index + 1}`);
    const { hash, ...erasure } = entry;
    entries.push(erasure);
    lastHash = hash;
    size += Buffer.byteLength(line, 'utf8') + 1;
    if (entries.length === head.count && hash !== head.hash) throw broken('a cabeça não confere');
  }
  if (entries.length < head.count) throw broken(`faltam ${head.count - entries.length} linha(s)`);
  return { entries, head, size, lastHash };
}

/** Acrescenta o que falta e grava a cabeça, nesta ordem: uma queda no meio deixa linhas a mais, nunca a menos. */
export async function appendErasureLog(path: string, log: ErasureLog, added: readonly Erasure[], { at, origin, sequence, closed, startedAt, accessSince }: ErasureExport, key?: string): Promise<ErasureLogHead> {
  let hash = log.lastHash;
  const lines = added.map((entry) => {
    const next = lineOf(entry, hash);
    hash = next.hash;
    return next.line;
  });
  if (log.size > 0) await truncate(path, log.size);
  const file = await open(path, log.size > 0 ? 'a' : 'w', 0o600);
  try {
    await file.appendFile(lines.join(''), 'utf8');
    await file.sync();
  } finally {
    await file.close();
  }
  const unsigned: ErasureLogHead = { count: log.entries.length + added.length, hash, exportedAt: at.toISOString(), ...(origin ? { origin } : {}), ...(sequence === undefined ? {} : { sequence }), ...(closed ? { closed } : {}), ...(startedAt === undefined ? {} : { startedAt }), ...(accessSince === undefined ? {} : { accessSince }) };
  const head: ErasureLogHead = key === undefined ? unsigned : { ...unsigned, signature: signatureOf(unsigned, key) };
  const partial = `${erasureHeadPath(path)}.parcial`;
  await writeFile(partial, `${JSON.stringify(head)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(partial, erasureHeadPath(path));
  return head;
}
