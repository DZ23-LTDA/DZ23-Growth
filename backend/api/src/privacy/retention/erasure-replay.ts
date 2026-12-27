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
import { ErasureLogError, appendErasureLog, erasureKey, readErasureLog } from './erasure-log.js';

import type { Client } from 'pg';
import type { ConfigService } from '../../config/config.service.js';
import type { DatabaseService } from '../../database/index.js';
import type { PrivacyEraseJobs } from '../subject-requests/erase-jobs.js';
import type { LinkedPartyAnonymizer, SubjectScope } from '../subject-requests/subject-requests.types.js';
import type { Erasure, ErasureKind, ErasureLog, ErasureLogHead } from './erasure-log.js';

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
export interface ErasureReplayReport { total: number; restored: number; redone: number; pending: PendingErasure[]; unfinishedJobs: number }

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
const STILL_STORED: Record<ErasureKind, string> = {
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
  return stored;
});

async function databaseErasures(admin: Client): Promise<Erasure[]> {
  // ponytail: lê tudo a cada vez; se passar de alguns milhões de linhas, ler só as novas por data.
  const { rows } = await admin.query<Omit<Erasure, 'erasedAt'> & { erasedAt: Date }>(`SELECT kind, tenant_id AS "tenantId", company_id AS "companyId", subject_id::text AS "subjectId", digest, erased_at AS "erasedAt"
      FROM dz23_private.privacy_erasures ORDER BY erased_at, id`);
  return rows.map((row) => ({ ...row, erasedAt: row.erasedAt.toISOString() }));
}

/** A identidade deste sistema e, com uma reaplicação começada e ainda não exportada, o resumo do registro dela. */
async function databaseOrigin(admin: Client): Promise<{ origin: string; replayHash: string | null }> {
  const { rows } = await admin.query<{ origin: string; replayHash: string | null }>('SELECT origin, replay_log_hash AS "replayHash" FROM dz23_private.privacy_erasure_origin');
  if (!rows[0]) throw new Error('PRIVACY_ERASURE_ORIGIN_MISSING');
  return rows[0];
}

const OTHER_SYSTEM = 'Este registro de apagamentos é de outro sistema. Use o que foi exportado por este.';

/** Por que este registro não serve para este banco; null: serve. Só lê. */
export async function logRefusal(admin: Client, { entries, head }: Pick<ErasureLog, 'entries' | 'head'>): Promise<string | null> {
  const { origin, replayHash } = await databaseOrigin(admin);
  if (!head?.origin) return 'O registro de apagamentos não diz de que sistema é. Use o arquivo exportado por este sistema, com a cabeça dele.';
  if (head.origin !== origin) return OTHER_SYSTEM;
  // Refazer também apaga: o que nasceu disso ainda não está no arquivo, até a próxima exportação.
  if (replayHash === head.hash) return null;
  const known = new Set(entries.map(erasureKey));
  const missing = (await databaseErasures(admin)).filter((entry) => !known.has(erasureKey(entry))).length;
  return missing > 0 ? `O banco conhece ${missing} apagamento(s) que não estão neste registro: ele é mais antigo que a cópia restaurada. Use o último exportado.` : null;
}

/** Confere se o registro é deste banco e anota que a reaplicação dele começou. Recusado, nada é gravado. */
export async function admitReplay(admin: Client, log: Pick<ErasureLog, 'entries' | 'head'>): Promise<string | null> {
  const refusal = await logRefusal(admin, log);
  if (refusal === null) await admin.query('UPDATE dz23_private.privacy_erasure_origin SET replay_log_hash = $1', [log.head!.hash]);
  return refusal;
}

/** Copia para o arquivo o que o banco registrou desde a última vez. Arquivo de outro sistema não é tocado. Banco sem algo que o arquivo tem é cópia restaurada: recusa até refazer. */
export async function exportErasures(admin: Client, path: string, now: Date = new Date()): Promise<{ added: number; head: ErasureLogHead }> {
  const log = await readErasureLog(path);
  const { origin } = await databaseOrigin(admin);
  if (log.head?.origin && log.head.origin !== origin) throw new ErasureLogError('ERASURE_LOG_OTHER_SYSTEM', OTHER_SYSTEM);
  const known = new Set(log.entries.map(erasureKey));
  const stored = await databaseErasures(admin);
  const present = new Set(stored.map(erasureKey));
  const absent = log.entries.filter((entry) => !present.has(erasureKey(entry))).length;
  if (absent > 0) {
    throw new ErasureLogError('ERASURE_DATABASE_BEHIND', `O banco não tem ${absent} apagamento(s) deste registro: parece uma cópia restaurada. Rode "reaplicar" antes de liberar o sistema.`);
  }
  const added = stored.filter((entry) => !known.has(erasureKey(entry)));
  const head = await appendErasureLog(path, log, added, now, origin);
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
const ORDER: readonly ErasureKind[] = ['registro', 'documento', 'arquivo', 'arquivo_nome', 'conversa', 'conversa_registro', 'registro_sofia', 'titular'];

async function redo(admin: Client, database: DatabaseService, tools: ReplayTools, jobs: PrivacyEraseJobs, scope: SubjectScope, entry: Erasure): Promise<void> {
  switch (entry.kind) {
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
      SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::uuid[], $5::text[], $6::timestamptz[]) ON CONFLICT (kind, subject_id) DO NOTHING`,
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
  const pending = (await storedErasures(admin, entries)).map(({ kind, tenantId, companyId, subjectId }) => {
    const reason = reasons.get(erasureKey({ kind, subjectId }));
    return { kind, tenantId, companyId, subjectId, ...(reason ? { reason } : {}) };
  });
  let unfinishedJobs = 0;
  for (const { scope } of byScope(entries)) unfinishedJobs += await finishJobs(admin, tools, scope);
  return { total: entries.length, restored: back.length, redone: back.length - pending.length, pending, unfinishedJobs };
});
