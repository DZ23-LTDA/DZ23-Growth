import { createHash } from 'node:crypto';
import { open, readFile, rename, truncate, writeFile } from 'node:fs/promises';

/*
 * SEG-13: o registro dos apagamentos fora do banco (docs/security/politica-de-retencao.md, "Cópias de segurança"). Um arquivo com uma linha por
 * apagamento: o que foi, a empresa, o identificador, um resumo irreversível e a hora. Nenhum nome, telefone, e-mail ou texto, mas identificador é dado
 * pseudonimizado: quem acessa e por quanto tempo está na política. Cada linha leva o resumo da anterior, e a
 * cabeça (arquivo ao lado) diz quantas linhas há e o resumo da última: linha tirada, trocada ou cortada aparece na leitura.
 *
 * O encadeamento mostra perda e estrago, não protege de quem pode reescrever os dois arquivos: por isso eles ficam fora do servidor do banco.
 */
export const ERASURE_KINDS = ['registro', 'documento', 'arquivo', 'arquivo_nome', 'conversa', 'conversa_registro', 'registro_sofia', 'titular'] as const;
export type ErasureKind = (typeof ERASURE_KINDS)[number];

export interface Erasure { kind: ErasureKind; tenantId: string; companyId: string; subjectId: string; digest: string; erasedAt: string }
/** `origin`: de que sistema é o registro (dz23_private.privacy_erasure_origin). */
export interface ErasureLogHead { count: number; hash: string; exportedAt: string; origin?: string }
export interface ErasureLog { entries: Erasure[]; head: ErasureLogHead | null; /** Bytes até a última linha inteira. */ size: number; lastHash: string }

export class ErasureLogError extends Error {
  constructor(readonly code: 'ERASURE_LOG_BROKEN' | 'ERASURE_LOG_MISSING' | 'ERASURE_DATABASE_BEHIND' | 'ERASURE_LOG_OTHER_SYSTEM', message: string) {
    super(message);
    this.name = 'ErasureLogError';
  }
}

const FIRST_HASH = '0'.repeat(64);
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');
export const erasureKey = (entry: Pick<Erasure, 'kind' | 'subjectId'>): string => `${entry.kind}:${entry.subjectId}`;
export const erasureDigest = (entry: Omit<Erasure, 'digest' | 'erasedAt'>): string => sha256(`${entry.kind}:${entry.tenantId}:${entry.companyId}:${entry.subjectId}`);
export const erasureHeadPath = (path: string): string => `${path}.cabeca.json`;

const canonical = (entry: Erasure): string => JSON.stringify([entry.kind, entry.tenantId, entry.companyId, entry.subjectId, entry.digest, entry.erasedAt]);
const lineOf = (entry: Erasure, previous: string): { line: string; hash: string } => {
  const hash = sha256(`${previous}\n${canonical(entry)}`);
  return { line: `${JSON.stringify({ ...entry, hash })}\n`, hash };
};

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

/** Lê e confere tudo. Sem os dois arquivos: registro ainda vazio. Só um deles: falta o outro. */
export async function readErasureLog(path: string): Promise<ErasureLog> {
  const [text, headText] = [await textOf(path), await textOf(erasureHeadPath(path))];
  if (text === null && headText === null) return { entries: [], head: null, size: 0, lastHash: FIRST_HASH };
  if (text === null || headText === null) throw broken(text === null ? 'falta o arquivo' : 'falta a cabeça');
  let head: ErasureLogHead;
  try {
    head = (JSON.parse(headText) ?? {}) as ErasureLogHead;
  } catch {
    throw broken('a cabeça não dá para ler');
  }
  if (!Number.isSafeInteger(head.count) || head.count < 0 || !isInstant(head.exportedAt) || (head.origin !== undefined && !/^[0-9a-f]{64}$/u.test(String(head.origin)))) throw broken('a cabeça não dá para ler');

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
export async function appendErasureLog(path: string, log: ErasureLog, added: readonly Erasure[], now: Date, origin?: string): Promise<ErasureLogHead> {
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
  const head: ErasureLogHead = { count: log.entries.length + added.length, hash, exportedAt: now.toISOString(), ...(origin ? { origin } : {}) };
  const partial = `${erasureHeadPath(path)}.parcial`;
  await writeFile(partial, `${JSON.stringify(head)}\n`, { encoding: 'utf8', mode: 0o600 });
  await rename(partial, erasureHeadPath(path));
  return head;
}
