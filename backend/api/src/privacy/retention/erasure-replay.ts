import { DrizzleDocumentRepository, DocumentService } from '../../documents/index.js';
import { serviceOrderAcceptanceAnonymizer } from '../../service-orders/acceptance/party-anonymizer-link.js';
import { postgresServiceOrderBackend } from '../../service-orders/index.js';
import { StorageService } from '../../storage/index.js';
import { PrivacySubjectsService } from '../subject-requests/subject-requests.service.js';
import { defaultPrivacyEraseAudit, defaultPrivacyEraseJobs, privacyEraseAssets } from '../subject-requests/erase-jobs.job.js';
import { ERASED_CONTACT_NAME, ERASED_MESSAGE_BODY, eraseConversations, eraseSofiaRows, partyConversationsEraser } from '../subject-requests/party-conversations.eraser.js';
import { withCopies } from '../subject-requests/party-conversations.finder.js';
import { drizzlePrivacySubjectsStore } from '../subject-requests/subject-requests.repository.js';
import { ANONYMIZING_REQUEST_TYPES, privacyErrors } from '../subject-requests/subject-requests.types.js';
import { ErasureLogError, appendErasureLog, erasureKey, isAccessKind, readErasureLog } from './erasure-log.js';
import { askEmailProof, endRestoredEntry, restoredEntries, retireEveryPassword, suspendRestoredAccess } from './restored-access.js';

import type { Client } from 'pg';
import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type { PrivacyEraseJobs } from '../subject-requests/erase-jobs.js';
import type { LinkedPartyAnonymizer, SubjectScope } from '../subject-requests/subject-requests.types.js';
import type { RecoveryState } from './recovery-state.js';
import type { AccessKind, Erasure, ErasureKind, ErasureLog, ErasureLogHead } from './erasure-log.js';

/*
 * SEG-13: leva o registro dos apagamentos (dz23_private.privacy_erasures, migração 20261229000630) para fora do banco e, depois de restaurar uma
 * cópia, refaz o que ela trouxe de volta, pelo MESMO caminho de cada apagamento. O que não existe na cópia não tem nada a refazer. No fim cada item
 * é conferido no banco: sobrou um, a resposta diz qual, e o sistema não pode ser liberado.
 *
 * O apagamento já foi decidido quando aconteceu: aqui ninguém decide de novo. Se a cópia trouxe de volta algo que o impede (título em aberto, processo), o
 * item fica pendente com o motivo, para alguém resolver e repetir o comando.
 */
export const ERASURE_REPLAY_ACTOR = 'sistema:restauracao-de-copia';

export interface PendingErasure { kind: ErasureKind; tenantId: string; companyId: string; subjectId: string; reason?: string }
/** `access`: quantos de cada mudança de acesso a cópia tinha trazido de volta. */
export interface ErasureReplayReport { total: number; restored: number; redone: number; access: Partial<Record<AccessKind, number>>; pending: PendingErasure[]; unfinishedJobs: number }

const SCOPE = "SELECT set_config('dz23.tenant_id', $1, false), set_config('dz23.company_id', $2, false)";
/** A conexão é a do comando, e o contexto vale por comando: ao terminar, com ou sem erro, ela não fica em nenhuma empresa. */
async function leavingNoScope<T>(admin: Client, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } finally {
    await admin.query(SCOPE, ['', '']).catch(() => undefined);
  }
}

/** O que ainda está guardado, de uma lista de identificadores ($3) da empresa ($1, $2). */
const STILL_STORED: Record<Exclude<ErasureKind, AccessKind>, string> = {
  registro: 'SELECT id::text AS id FROM public.workspace_records WHERE tenant_id = $1 AND company_id = $2 AND id = ANY ($3::uuid[]) AND deleted_at IS NULL',
  conversa_registro: `SELECT id::text AS id FROM public.workspace_records WHERE tenant_id = $1 AND company_id = $2 AND id = ANY ($3::uuid[]) AND (data -> 'erased') IS DISTINCT FROM 'true'::jsonb`,
  documento: `SELECT id::text AS id FROM public.tenant_documents WHERE tenant_id = $1 AND company_id = $2 AND id = ANY ($3::uuid[]) AND status <> 'deleted'`,
  arquivo: `SELECT id::text AS id FROM public.tenant_assets WHERE tenant_id = $1 AND company_id = $2 AND id = ANY ($3::uuid[]) AND status <> 'deleted'`,
  arquivo_nome: `SELECT id::text AS id FROM public.tenant_assets WHERE tenant_id = $1 AND company_id = $2 AND id = ANY ($3::uuid[]) AND object_key <> 'apagado/' || id::text`,
  conversa: `SELECT c.id::text AS id FROM public.inbox_conversations AS c WHERE c.tenant_id = $1 AND c.company_id = $2 AND c.id = ANY ($3::uuid[])
     AND (c.customer_name <> '${ERASED_CONTACT_NAME}' OR EXISTS (SELECT 1 FROM public.inbox_messages AS m
           WHERE m.tenant_id = c.tenant_id AND m.company_id = c.company_id AND m.conversation_id = c.id AND m.body <> '${ERASED_MESSAGE_BODY}'))`,
  registro_sofia: ['sofia_conversation_log', 'sofia_human_queue', 'sofia_response_evaluations'].map((table) =>
    `SELECT id::text AS id FROM public.${table} WHERE tenant_id::text = $1 AND (company_id IS NULL OR company_id::text = $2) AND id = ANY ($3::uuid[]) AND message_id <> 'anonimizado:' || id::text`).join(' UNION '),
  titular: 'SELECT id::text AS id FROM public.parties WHERE tenant_id = $1 AND company_id = $2 AND id = ANY ($3::uuid[]) AND anonymized_at IS NULL',
};

const scopeKey = (scope: { tenantId: string; companyId: string }): string => `${scope.tenantId}:${scope.companyId}`;

function byScope(entries: readonly Erasure[]): Array<{ scope: SubjectScope; entries: Erasure[] }> {
  const groups = new Map<string, { scope: SubjectScope; entries: Erasure[] }>();
  for (const entry of entries) {
    const group = groups.get(scopeKey(entry)) ?? { scope: { tenantId: entry.tenantId, companyId: entry.companyId }, entries: [] };
    group.entries.push(entry);
    groups.set(scopeKey(entry), group);
  }
  return [...groups.values()];
}

/** O que a base tem de volta, do que está no registro. */
export const storedErasures = (admin: Client, entries: readonly Erasure[]): Promise<Erasure[]> => leavingNoScope(admin, async () => {
  const stored: Erasure[] = [];
  for (const { scope, entries: own } of byScope(entries)) {
    // A caixa de entrada só mostra a empresa da sessão, também para o papel da migração.
    await admin.query(SCOPE, [scope.tenantId, scope.companyId]);
    for (const [kind, query] of Object.entries(STILL_STORED)) {
      const wanted = own.filter((entry) => entry.kind === kind);
      if (wanted.length === 0) continue;
      const found = new Set((await admin.query<{ id: string }>(query, [scope.tenantId, scope.companyId, wanted.map((entry) => entry.subjectId)])).rows.map((row) => row.id));
      stored.push(...wanted.filter((entry) => found.has(entry.subjectId)));
    }
  }
  return [...stored, ...await restoredEntries(admin, entries)];
});

type StoredErasure = Erasure & { sequence: string };
/** O número fica no banco: a linha do arquivo não o leva. */
const forLog = ({ kind, tenantId, companyId, subjectId, digest, erasedAt }: StoredErasure): Erasure => ({ kind, tenantId, companyId, subjectId, digest, erasedAt });

async function databaseErasures(admin: Client): Promise<StoredErasure[]> {
  // ponytail: lê tudo a cada vez; se passar de alguns milhões de linhas, ler só as novas por data.
  const { rows } = await admin.query<Omit<StoredErasure, 'erasedAt'> & { erasedAt: Date }>(`SELECT kind, sequence::text AS sequence, tenant_id AS "tenantId", company_id AS "companyId", subject_id::text AS "subjectId", digest, erased_at AS "erasedAt"
      FROM dz23_private.privacy_erasures ORDER BY sequence`);
  return rows.map((row) => ({ ...row, erasedAt: row.erasedAt.toISOString() }));
}

/*
 * O INVARIANTE: o banco só está `liberado` quando está provado que todo apagamento conhecido até a parada está refeito nele. Na dúvida, recusa.
 *
 * - Banco em uso tem tudo o que ele mesmo apagou. Por isso só ele pode exportar, encerrar ou começar um registro: o que está escrito vale.
 * - Cópia restaurada nasce `restaurado` (migração 20261229000710) e perde esse direito. Só sai disso por `reaplicar`, com um registro encerrado pelo
 *   banco que estava em uso, na parada ou depois dela, e com cada apagamento dele conferido.
 * - Enquanto não sai, nada é bloqueado: a Administração Master e o registro da API avisam (recovery-state.ts), e o preflight recusa.
 * - De todo estado há saída. Se o banco sabe mais que o último registro, `addKnownErasures` junta os dois, e cada um é conferido do mesmo jeito.
 *
 * `seg13-recuperacao-modelo.test.ts` confere as duas coisas em todas as sequências de comandos, até cinco ou seis.
 */
export async function recoveryState(admin: Client): Promise<RecoveryState> {
  return (await admin.query<{ state: RecoveryState }>('SELECT dz23_private.privacy_recovery_state() AS state')).rows[0]!.state;
}

/** Quem opera avisa, depois de toda restauração: só a cópia inteira em outro lugar, tirada depois da migração 20261229000710, se reconhece sozinha. */
export async function declareRestored(admin: Client): Promise<void> {
  await admin.query("UPDATE dz23_private.privacy_erasure_origin SET recovery = 'restaurado', home = NULL, replay_log_hash = NULL");
}

/** O fim da recuperação, só para o registro que foi refeito por último. Daqui em diante o banco anota desde quando o registro anota. */
export async function releaseDatabase(admin: Client, { hash, accessSince }: Pick<ErasureLogHead, 'hash' | 'accessSince'>): Promise<boolean> {
  return (await admin.query("UPDATE dz23_private.privacy_erasure_origin SET recovery = 'liberado', access_since = COALESCE($2::timestamptz, access_since) WHERE replay_log_hash = $1 AND home = dz23_private.privacy_database_home()", [hash, accessSince ?? null])).rowCount === 1;
}

/** A identidade deste sistema e, com uma reaplicação começada aqui e ainda não exportada, o resumo do registro dela; o que veio na cópia não conta. */
async function databaseOrigin(admin: Client): Promise<{ origin: string; replayHash: string | null; accessSince: string }> {
  const { rows } = await admin.query<{ origin: string; replayHash: string | null; accessSince: Date }>('SELECT origin, replay_log_hash AS "replayHash", access_since AS "accessSince" FROM dz23_private.privacy_erasure_origin');
  if (!rows[0]) throw new Error('PRIVACY_ERASURE_ORIGIN_MISSING');
  return { origin: rows[0].origin, replayHash: await recoveryState(admin) === 'restaurado' ? null : rows[0].replayHash, accessSince: rows[0].accessSince.toISOString() };
}

/** A hora do banco: a do servidor que exporta ou restaura pode estar errada. */
export async function databaseClock(admin: Client): Promise<Date> {
  return (await admin.query<{ now: Date }>('SELECT pg_catalog.clock_timestamp() AS now')).rows[0]!.now;
}

/** Número do último apagamento do banco; 0: nenhum. */
async function lastSequence(admin: Client): Promise<number> {
  return Number((await admin.query<{ last: string }>('SELECT COALESCE(pg_catalog.max(sequence), 0)::text AS last FROM dz23_private.privacy_erasures')).rows[0]!.last);
}

/** Diferença normal entre o relógio de dois servidores. */
const CLOCK_TOLERANCE_MINUTES = 5;
/** A data do registro está no futuro? Então um relógio estava errado e ela não prova nada; null: não está. */
export function futureDate({ exportedAt }: Pick<ErasureLogHead, 'exportedAt'>, now: Date): string | null {
  if (Date.parse(exportedAt) <= now.getTime() + CLOCK_TOLERANCE_MINUTES * 60_000) return null;
  return `O registro diz que foi exportado em ${exportedAt}, e no banco agora são ${now.toISOString()}. Data mais de ${CLOCK_TOLERANCE_MINUTES} minutos no futuro não é aceita: o relógio de um dos servidores estava errado, e ela não prova até onde o registro vai.`;
}

/** A rotina exporta a cada 5 minutos: mais de uma hora parada, ou é um registro velho, ou a rotina falhou. */
const STALE_MINUTES = 60;
const minutesBetween = (from: string, to: Date): number => (to.getTime() - Date.parse(from)) / 60_000;

/**
 * Quem conferiu a janela por fora sabe de que janela fala? Registro que parou de ser exportado mais de uma hora antes da parada pede a hora escrita.
 * null: a janela é a de sempre, ou foi dita.
 */
export function undeclaredWindow({ exportedAt }: Pick<ErasureLogHead, 'exportedAt'>, stoppedAt: Date, declared: string | undefined): string | null {
  if (minutesBetween(exportedAt, stoppedAt) <= STALE_MINUTES || declared === exportedAt) return null;
  return `A última exportação deste registro é de ${exportedAt}, mais de ${STALE_MINUTES} minutos antes da parada. Procure nas cópias de fora um registro mais novo. Se não existir, confira por fora todos os apagamentos pedidos desde então, refaça cada um e repita acrescentando --ultima-exportacao "${exportedAt}".`;
}

/**
 * O registro tem tudo o que foi apagado até a parada? null: tem; senão, por que não dá para afirmar. Quem prova é o encerramento
 * (`exportar --encerrar`): o banco parado, com a sequência inteira no arquivo. A data só confere se é o encerramento desta parada.
 */
export function uncoveredReason(head: ErasureLogHead, stoppedAt: Date, now: Date): string | null {
  const future = futureDate(head, now);
  if (future !== null) return future;
  const last = `apagamento nº ${head.sequence ?? '?'}, exportado em ${head.exportedAt}`;
  if (head.closed !== true || head.sequence === undefined) return `O registro não foi encerrado com o sistema parado (${last}).`;
  if (!(Date.parse(head.exportedAt) >= stoppedAt.getTime())) return `O registro foi encerrado antes da parada informada, ${stoppedAt.toISOString()} (${last}).`;
  return null;
}

/**
 * PEND-345: a cópia e o registro sabem, juntos, do que mudou no acesso de cada pessoa depois dela? null: sabem. A cópia de antes de o sistema
 * começar a anotar traz outra hora: a da migração aplicada nela agora.
 */
export async function accessGap(admin: Client, { accessSince }: Pick<ErasureLogHead, 'accessSince'>): Promise<string | null> {
  if (accessSince !== undefined && accessSince === (await databaseOrigin(admin)).accessSince) return null;
  return 'A cópia, ou o registro, é de antes de o sistema anotar as senhas trocadas, quem saiu de cada empresa, quem mudou de papel e quem trocou o aplicativo autenticador: não dá para saber o que mudou nesse intervalo.';
}

/** Por que nenhuma senha da cópia pode valer, mesmo com a janela conferida por alguém: o registro para longe da parada, ou não cobre a cópia. null: pode. */
export async function everyPasswordDoubtful(admin: Client, head: ErasureLogHead, stoppedAt: Date, now: Date): Promise<string | null> {
  return await accessGap(admin, head) ?? futureDate(head, now)
    ?? (uncoveredReason(head, stoppedAt, now) !== null && minutesBetween(head.exportedAt, stoppedAt) > STALE_MINUTES ? `O registro para em ${head.exportedAt}, mais de ${STALE_MINUTES} minutos antes da parada.` : null);
}

/**
 * Registro começado depois da parada nasceu do banco que está aqui: não sabe do que foi apagado e voltou com a cópia. Conferir por fora não
 * muda isso. null: ele já existia.
 */
export function startedAfterStop({ startedAt }: Pick<ErasureLogHead, 'startedAt'>, stoppedAt: Date): string | null {
  if (startedAt === undefined || Date.parse(startedAt) <= stoppedAt.getTime()) return null;
  return `Este registro foi começado em ${startedAt}, depois da parada informada (${stoppedAt.toISOString()}): ele não sabe do que foi apagado antes. Use o registro que o sistema já tinha, da cópia que fica fora do servidor.`;
}

const OTHER_SYSTEM = 'Este registro de apagamentos é de outro sistema. Use o que foi exportado por este.';

/** Por que este registro não serve para este banco; null: serve. `adding`: o que só o banco sabe vai ser acrescentado. Só lê. */
export async function logRefusal(admin: Client, { entries, head }: Pick<ErasureLog, 'entries' | 'head'>, adding = false): Promise<string | null> {
  const { origin, replayHash } = await databaseOrigin(admin);
  if (!head?.origin) return 'O registro de apagamentos não diz de que sistema é. Use o arquivo exportado por este sistema, com a cabeça dele.';
  if (head.origin !== origin) return OTHER_SYSTEM;
  // Refazer também apaga: o que nasceu disso ainda não está no arquivo, até a próxima exportação.
  if (adding || replayHash === head.hash) return null;
  const missing = (await onlyInDatabase(admin, entries)).length;
  const last = await lastSequence(admin);
  if (missing === 0 && !(head.sequence !== undefined && last > head.sequence)) return null;
  return `O banco sabe mais que este registro, que vai até o apagamento nº ${head.sequence ?? '?'} ${missing > 0 ? `e não tem ${missing} dos que o banco conhece` : `e o banco já está no nº ${last}`}. Ou existe um registro mais novo, ou este banco já começou a ser refeito com outro. Se houver um mais novo, use-o; se não, repita com --acrescentar "${ADD_PHRASE}".`;
}

export const ADD_PHRASE = 'não existe registro mais novo';

const onlyInDatabase = async (admin: Client, entries: readonly Erasure[]): Promise<StoredErasure[]> => {
  const known = new Set(entries.map(erasureKey));
  return (await databaseErasures(admin)).filter((entry) => !known.has(erasureKey(entry)));
};

/** O que `--acrescentar` junta ao registro: número, tipo e data, sem identificador; os 100 mais novos e o total. */
export async function describeOnlyInDatabase(admin: Client, entries: readonly Erasure[]): Promise<{ total: number; registros: { numero: number; tipo: ErasureKind; em: string }[] }> {
  const found = await onlyInDatabase(admin, entries);
  return { total: found.length, registros: found.slice(-100).map(({ sequence, kind, erasedAt }) => ({ numero: Number(sequence), tipo: kind, em: erasedAt })) };
}

/**
 * A hora da parada é anterior a um apagamento que o registro ou o banco conhece? Então não é a da parada; null: pode ser. Do que está nos dois vale
 * a hora do registro, porque refazer muda a do banco. O que nasceu desta mesma recuperação, com este registro, fica fora, e data no futuro não prova nada.
 */
export async function stoppedTooEarly(admin: Client, { entries, head }: Pick<ErasureLog, 'entries' | 'head'>, stoppedAt: Date, now: Date): Promise<string | null> {
  const { replayHash } = await databaseOrigin(admin);
  const known = head !== null && replayHash === head.hash ? entries : [...entries, ...await onlyInDatabase(admin, entries)];
  const last = known.reduce((newest, { erasedAt }) => { const at = Date.parse(erasedAt); return at <= now.getTime() ? Math.max(newest, at) : newest; }, 0);
  if (last <= stoppedAt.getTime()) return null;
  return `A parada informada, ${stoppedAt.toISOString()}, é anterior ao último apagamento conhecido, de ${new Date(last).toISOString()}: o sistema ainda gravava. Repita com a hora certa em --parou-em; ela não pode ser antes desse apagamento. Nada foi gravado.`;
}

/**
 * O que só o banco sabe entra no registro: já está anotado nele, e `replayErasures` confere cada um. A hora, o encerramento e o começo ficam como
 * estavam, porque acrescentar não prova nada sobre a parada. Sem registro nenhum, começa um que vale até a parada.
 */
export async function addKnownErasures(admin: Client, path: string, log: ErasureLog, stoppedAt: Date, key?: string): Promise<ErasureLog> {
  const { origin } = await databaseOrigin(admin);
  const added = (await onlyInDatabase(admin, log.entries)).map(forLog);
  const head = log.head ?? { exportedAt: stoppedAt.toISOString(), startedAt: stoppedAt.toISOString(), sequence: 0, closed: undefined };
  await appendErasureLog(path, log, added, {
    at: new Date(head.exportedAt), origin, sequence: head.sequence === undefined ? undefined : Math.max(head.sequence, await lastSequence(admin)), closed: head.closed === true, startedAt: head.startedAt, accessSince: log.head?.accessSince,
  }, key);
  return readErasureLog(path, key);
}

/**
 * Depois de `logRefusal` aceitar: anota que a reaplicação deste registro começou e, junto, suspende o acesso que a cópia trouxe; um não fica sem o
 * outro. `keepAccess`: quem opera confirmou por escrito que nada voltou de cópia.
 */
export async function beginReplay(admin: Client, { hash, sequence }: ErasureLogHead, keepAccess = false, everyPassword = false): Promise<{ suspended: Record<string, number>; passwords: number | null; proofs: number } | null> {
  await admin.query('BEGIN');
  try {
    const suspended = keepAccess ? null : await suspendRestoredAccess(admin);
    await noteReplay(admin, hash, sequence);
    const passwords = everyPassword ? await retireEveryPassword(admin) : null;
    const proofs = everyPassword ? await askEmailProof(admin) : 0;
    await admin.query('COMMIT');
    return suspended && { suspended, passwords, proofs };
  } catch (error) {
    await admin.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function noteReplay(admin: Client, hash: string, sequence: number | undefined): Promise<void> {
  await admin.query("UPDATE dz23_private.privacy_erasure_origin SET replay_log_hash = $1, recovery = 'conferindo', home = dz23_private.privacy_database_home()", [hash]);
  // Daqui em diante a numeração continua de onde o sistema parou, e não de onde a cópia parou.
  if (sequence !== undefined) await admin.query("SELECT pg_catalog.setval('dz23_private.privacy_erasures_sequence_seq', GREATEST($1::bigint, 1, (SELECT last_value FROM dz23_private.privacy_erasures_sequence_seq)))", [sequence]);
}

/**
 * Copia para o arquivo o que o banco registrou desde a última vez. Arquivo de outro sistema não é tocado. Banco sem algo que o arquivo tem é
 * cópia restaurada: recusa até refazer. `resumed`: quem opera confirmou que a rotina ficou parada
 * e o banco é o que está em uso. `closing`: última exportação antes de uma parada, com o sistema já fechado; espera o apagamento em curso terminar e
 * segura os novos até gravar.
 */
export async function exportErasures(admin: Client, path: string, { key, closing = false, firstTime = false, resumed = false }: { key?: string; closing?: boolean; firstTime?: boolean; resumed?: boolean } = {}): Promise<{ added: number; head: ErasureLogHead }> {
  if (!closing) return exportNow(admin, path, key, { closed: false, firstTime, resumed });
  await admin.query('BEGIN');
  try {
    await admin.query("SET LOCAL lock_timeout = '30s'");
    await admin.query('LOCK TABLE dz23_private.privacy_erasures IN SHARE MODE');
    const exported = await exportNow(admin, path, key, { closed: true, firstTime: false, resumed: false });
    await admin.query('COMMIT');
    return exported;
  } catch (error) {
    await admin.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

async function exportNow(admin: Client, path: string, key: string | undefined, { closed, firstTime, resumed }: { closed: boolean; firstTime: boolean; resumed: boolean }): Promise<{ added: number; head: ErasureLogHead }> {
  // Só o banco em uso sabe tudo o que foi apagado; o que uma cópia diz vale até a hora dela.
  if (await recoveryState(admin) !== 'liberado') {
    throw new ErasureLogError('ERASURE_RECOVERY_OPEN', 'Este banco veio de uma cópia e ainda não foi liberado: ele não exporta, não encerra nem começa registro. Rode reaplicar com o último registro exportado antes da parada; se o banco é mesmo o que está em uso, o caminho curto está em docs/disaster-recovery-runbook.md. Nada foi gravado.');
  }
  const log = await readErasureLog(path, key);
  const { origin, replayHash, accessSince } = await databaseOrigin(admin);
  if (log.head?.origin && log.head.origin !== origin) throw new ErasureLogError('ERASURE_LOG_OTHER_SYSTEM', OTHER_SYSTEM);
  // Antes de ler as linhas: o que entrar depois disto fica para a próxima.
  const [at, sequence] = [await databaseClock(admin), await lastSequence(admin)];
  // O registro que acabou de liberar este banco já foi provado: a idade dele é o tempo da recuperação.
  if (log.head !== null && !resumed && replayHash !== log.head.hash && !(Math.abs(minutesBetween(log.head.exportedAt, at)) <= STALE_MINUTES)) {
    throw new ErasureLogError('ERASURE_LOG_STALE', `A última exportação deste registro é de ${log.head.exportedAt}, e no banco agora são ${at.toISOString()}: ele pode ser uma cópia antiga. Procure o mais novo; se este banco acabou de ser refeito, é o registro que o liberou. Se for este mesmo e a rotina ficou parada, confirme por escrito com exportar --retomar "<frase>"; para encerrar, rode --encerrar depois. Nada foi gravado.`);
  }
  const known = new Set(log.entries.map(erasureKey));
  const stored = await databaseErasures(admin);
  // Num banco restaurado, um registro novo diria que está tudo certo sem saber do que voltou.
  if (log.head === null && stored.length > 0 && !firstTime) {
    throw new ErasureLogError('ERASURE_LOG_NEW', `Não há registro neste caminho, e o banco já conhece ${stored.length} apagamento(s). Traga o registro anterior, da cópia que fica fora do servidor. Nada foi gravado.`);
  }
  const present = new Set(stored.map(erasureKey));
  const absent = log.entries.filter((entry) => !present.has(erasureKey(entry))).length;
  if (absent > 0) {
    throw new ErasureLogError('ERASURE_DATABASE_BEHIND', `O banco não tem ${absent} apagamento(s) deste registro: parece uma cópia restaurada. Rode "reaplicar" antes de liberar o sistema.`);
  }
  const added = stored.filter((entry) => !known.has(erasureKey(entry))).map(forLog);
  const head = await appendErasureLog(path, log, added, { at, origin, sequence, closed, startedAt: log.head === null ? at.toISOString() : log.head.startedAt, accessSince }, key);
  await admin.query('UPDATE dz23_private.privacy_erasure_origin SET replay_log_hash = NULL WHERE replay_log_hash IS NOT NULL');
  return { added: added.length, head };
}

export interface ReplayTools {
  jobs(scope: SubjectScope): PrivacyEraseJobs;
  removeAsset(scope: SubjectScope, id: string, forgetName: boolean): Promise<void>;
  removeDocument(scope: SubjectScope, id: string): Promise<void>;
  subjects(jobs: PrivacyEraseJobs): PrivacySubjectsService<unknown>;
  audit: Parameters<PrivacySubjectsService['anonymize']>[0]['audit'];
}

const REPLAY_REQUEST = 'reaplicacao-de-apagamento';

/** Os serviços de produção, montados com o ambiente do processo. */
export function defaultReplayTools(database: DatabaseService, config: ConfigService, onError: (failure: Record<string, unknown>) => void): ReplayTools {
  const assets = privacyEraseAssets(database, config);
  const documents = new DocumentService(new DrizzleDocumentRepository(database), new StorageService(config), config.get('JWT_SECRET'));
  if (assets.storageQuota) documents.storageQuota = assets.storageQuota;
  const audit = defaultPrivacyEraseAudit(database, config, ERASURE_REPLAY_ACTOR);
  return {
    jobs: (scope) => defaultPrivacyEraseJobs({ database, scope, logger: { error: onError } }, config),
    removeAsset: async (scope, id, forgetName) => { await assets.remove({ ...scope, id, actorId: ERASURE_REPLAY_ACTOR, requestId: REPLAY_REQUEST, ...(forgetName ? { forgetName: true } : {}) }); },
    removeDocument: async (scope, documentId) => { await documents.deleteDocument({ ...scope, documentId, actorId: ERASURE_REPLAY_ACTOR, requestId: REPLAY_REQUEST }); },
    subjects: (jobs) => new PrivacySubjectsService<unknown>(drizzlePrivacySubjectsStore(database) as ConstructorParameters<typeof PrivacySubjectsService<unknown>>[0], undefined,
      [serviceOrderAcceptanceAnonymizer(postgresServiceOrderBackend(database)) as LinkedPartyAnonymizer<unknown>], [partyConversationsEraser(jobs)], jobs),
    audit,
  };
}

/** Do que não depende de nada ao que procura pelo resto: a conversa sai pelo identificador antes de a pessoa sair. */
const ORDER: readonly ErasureKind[] = ['senha', 'vinculo_fim', 'papel', 'perfil', 'aplicativo_fim', 'aplicativo_volta', 'registro', 'documento', 'arquivo', 'arquivo_nome', 'conversa', 'conversa_registro', 'registro_sofia', 'titular'];

async function redo(admin: Client, database: DatabaseService, tools: ReplayTools, jobs: PrivacyEraseJobs, scope: SubjectScope, entry: Erasure): Promise<void> {
  switch (entry.kind) {
    case 'senha':
    case 'vinculo_fim':
    case 'vinculo_volta':
    case 'papel':
    case 'perfil':
    case 'aplicativo_fim':
    case 'aplicativo_volta': return endRestoredEntry(admin, entry);
    case 'registro':
      await admin.query('UPDATE public.workspace_records SET deleted_at = $4, updated_by = $5, updated_at = now() WHERE tenant_id = $1 AND company_id = $2 AND id = $3 AND deleted_at IS NULL',
        [scope.tenantId, scope.companyId, entry.subjectId, entry.erasedAt, ERASURE_REPLAY_ACTOR]);
      return;
    case 'documento': return tools.removeDocument(scope, entry.subjectId);
    case 'arquivo': return tools.removeAsset(scope, entry.subjectId, false);
    case 'arquivo_nome': return tools.removeAsset(scope, entry.subjectId, true);
    case 'conversa':
    case 'conversa_registro':
      await database.withTenantScope(scope, async (tx) => {
        const targets = await withCopies(tx, scope, [entry.subjectId]);
        if (targets.erased > 0) await eraseConversations(tx, jobs, { scope, targets, actorId: ERASURE_REPLAY_ACTOR, requestId: null });
      });
      return;
    case 'registro_sofia':
      await database.withTenantScope(scope, (tx) => eraseSofiaRows(tx, scope, [entry.subjectId]));
      return;
    case 'titular': {
      const service = tools.subjects(jobs);
      const context = { scope, actorId: ERASURE_REPLAY_ACTOR, authorizeParty: () => undefined, audit: tools.audit };
      // O pedido que a cópia já trouxe em aberto; sem ele, um novo diz por que o cadastro saiu.
      const { rows } = await admin.query<{ id: string }>(`SELECT id::text AS id FROM public.privacy_subject_requests WHERE tenant_id = $1 AND company_id = $2 AND party_id::text = $3
         AND type = ANY ($4::text[]) AND status IN ('aberto', 'em_andamento') ORDER BY opened_at LIMIT 1`, [scope.tenantId, scope.companyId, entry.subjectId, ANONYMIZING_REQUEST_TYPES]);
      const requestId = rows[0]?.id ?? (await service.open(context, {
        requesterName: 'Titular anonimizado', channel: 'outro', type: 'anonimizacao', partyId: entry.subjectId, details: 'Apagamento refeito depois de restaurar uma cópia de segurança.',
        idempotencyKey: `restauracao:${entry.subjectId}`,
      })).request.id;
      const { party } = await service.anonymize(context, entry.subjectId, { requestId, confirm: true });
      // Com processo aberto na cópia, o serviço deixa o pedido esperando em vez de recusar: quem opera precisa saber por quê.
      if (party.anonymizedAt === null) throw privacyErrors.legalHold();
    }
  }
}

/** Só o código e o texto feito para a pessoa: a mensagem crua de um erro pode trazer dado. */
function reasonOf(error: unknown): string {
  const failure = error as { code?: unknown; expose?: unknown; message?: unknown; name?: unknown };
  const code = typeof failure.code === 'string' ? failure.code : String(failure.name ?? 'erro');
  return failure.expose === true && typeof failure.message === 'string' ? `${code}: ${failure.message}` : code;
}

/**
 * O que ficou para depois da transação: outros lotes de mensagens, a memória da Sofia e os arquivos, inclusive de uma vez anterior deste comando.
 * Devolve quantas tarefas não confirmaram. Pedido que só espera a decisão de uma dúvida segue o caminho normal dele.
 */
async function finishJobs(admin: Client, tools: ReplayTools, scope: SubjectScope): Promise<number> {
  const unfinished = async (): Promise<number> => {
    await admin.query(SCOPE, [scope.tenantId, scope.companyId]);
    return Number((await admin.query(`SELECT count(*)::int AS n FROM public.privacy_erase_jobs WHERE tenant_id = $1 AND company_id = $2 AND status = 'incompleto' AND created_by = $3
       AND last_error_code IS DISTINCT FROM 'DOUBTS_PENDING'`, [scope.tenantId, scope.companyId, ERASURE_REPLAY_ACTOR])).rows[0].n);
  };
  let left = await unfinished();
  while (left > 0) {
    // Sem esperar a hora de cada uma: quem opera está esperando.
    const { done, running = 0 } = await tools.jobs(scope).runPending(scope);
    left = await unfinished();
    if (done + running === 0) break;
  }
  return left;
}

/** Refaz os apagamentos do registro que a cópia trouxe de volta e confere um a um. Repetir não muda o que já saiu. */
export const replayErasures = (admin: Client, database: DatabaseService, tools: ReplayTools, entries: readonly Erasure[]): Promise<ErasureReplayReport> => leavingNoScope(admin, async () => {
  // Primeiro o próprio registro volta para o banco: a hora de cada apagamento é a do original.
  for (let start = 0; start < entries.length; start += 1000) {
    const part = entries.slice(start, start + 1000);
    await admin.query(`INSERT INTO dz23_private.privacy_erasures (kind, tenant_id, company_id, subject_id, digest, erased_at)
      SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::uuid[], $5::text[], $6::timestamptz[]) ON CONFLICT DO NOTHING`,
    [part.map((e) => e.kind), part.map((e) => e.tenantId), part.map((e) => e.companyId), part.map((e) => e.subjectId), part.map((e) => e.digest), part.map((e) => e.erasedAt)]);
  }
  const back = await storedErasures(admin, entries);
  const reasons = new Map<string, string>();
  for (const { scope, entries: own } of byScope(back)) {
    const jobs = tools.jobs(scope);
    await admin.query(SCOPE, [scope.tenantId, scope.companyId]);
    for (const kind of ORDER) {
      for (const entry of own.filter((item) => item.kind === kind)) {
        try {
          await redo(admin, database, tools, jobs, scope, entry);
        } catch (error) {
          reasons.set(erasureKey(entry), reasonOf(error));
        }
      }
    }
  }
  const pending = (await storedErasures(admin, entries)).map(({ kind, tenantId, companyId, subjectId, erasedAt }) => {
    const reason = reasons.get(erasureKey({ kind, subjectId, erasedAt }));
    return { kind, tenantId, companyId, subjectId, ...(reason ? { reason } : {}) };
  });
  let unfinishedJobs = 0;
  for (const { scope } of byScope(entries)) unfinishedJobs += await finishJobs(admin, tools, scope);
  const access: ErasureReplayReport['access'] = {};
  for (const { kind } of back) if (isAccessKind(kind)) access[kind] = (access[kind] ?? 0) + 1;
  return { total: entries.length, restored: back.length, access, redone: back.length - pending.length, pending, unfinishedJobs };
});
