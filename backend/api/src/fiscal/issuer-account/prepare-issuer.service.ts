/**
 * F7-ON-AUTO (DEC-79): deixa o emissor próprio pronto para uma empresa. Repetível: rodar de novo não cria outra conta nem troca chave em uso.
 *
 *   1. a empresa já tem conexão, em qualquer situação (feita pela pessoa ou ligada antes) → nada a criar;
 *   2. grava a intenção, cria a conta e guarda a chave recebida, cifrada, ANTES de usá-la;
 *   3. dá à chave os escopos de emissão e, numa transação só, grava a conexão e marca pronto;
 *   4. à parte, sem segurar o emissor: a chave ainda vale?, o endereço do aviso e a leitura da produção.
 *
 * Chave que deixou de servir (recusada, ou que não abre com o segredo atual do servidor): avisa quem opera e a tela pede atenção. Nada é trocado
 * sozinho. A exceção é a MESMA chave cifrada de novo quando o servidor informa o segredo anterior.
 *
 * A conta nasce em homologação e sem CNPJ: o CNPJ só chega com o certificado. O nome dela no emissor é o id da empresa, então o mesmo CNPJ em duas
 * organizações são duas contas, sem nada em comum. A chave nunca vai para log, erro, resposta nem tela.
 */
import { randomUUID } from 'node:crypto';

import type { CredentialEncryptionContext, IntegrationCredentialCrypto } from '../../integration-connections/integration-credential.crypto.js';
import type { EncryptedCredentialEnvelope } from '../../integration-connections/integration-connection.types.js';
import type { IssuerConsumerClient } from './consumer-client.js';
import type { IssuerAccountStore } from './issuer-account.repository.js';
import type { IssuerQueue } from './issuer-queue.js';
import type { IssuerRound } from './issuer-round.js';
import { ISSUER_KEY_PROBLEMS, ISSUER_NEEDS_OPERATOR, IssuerSetupError, type IssuerAccount, type IssuerCompanyState, type IssuerConnectionState, type IssuerErrorCode, type IssuerScope } from './issuer-account.types.js';

const MINUTE = 60_000;
/** As primeiras repetições vêm logo: a chave de uma resposta perdida só pode ser refeita por pouco tempo. */
const RETRY_MINUTES = [1, 2, 5, 15, 60] as const;
const FAILED_AFTER_ATTEMPTS = 5;
const NOTICE_RETRY_MS = 60 * MINUTE;
/** Empresa pronta: conferir a chave e ler a produção de 3 em 3 horas; de hora em hora enquanto algo falta (chave em problema, produção não liberada). */
const CHECK_EVERY_MS = 3 * 60 * MINUTE;
const PENDING_EVERY_MS = 60 * MINUTE;
const SAVE_TRIES = 3;

export interface PrepareIssuerDeps {
  store: IssuerAccountStore;
  client: IssuerConsumerClient;
  crypto: Pick<IntegrationCredentialCrypto, 'encrypt' | 'decrypt'>;
  /** Cofre com o segredo anterior do servidor, só durante a troca dele. */
  previousCrypto?: Pick<IntegrationCredentialCrypto, 'decrypt'>;
  /** Limite de tempo da rodada; sem ele (testes de uma empresa só), não há limite. */
  round?: IssuerRound;
  /** Quem é a próxima; sem ela, a lista do worker. */
  queue?: IssuerQueue;
  /** `issuerVaultVersion` dos segredos em uso. */
  vault?: string;
  /** Endereço público do aviso para a conexão, ou `null` se o servidor não tem endereço https. */
  notice: { baseUrl: string; urlFor(scope: IssuerScope, connectionId: string): string } | null;
  force?: boolean;
}

export type PrepareIssuerResult =
  /** `adiado`: a rodada acabou antes desta empresa; nada foi chamado nem contado. */
  | { outcome: 'pronto' | 'ja_estava' | 'aguardando' | 'adiado' }
  | { outcome: 'atencao'; code: IssuerErrorCode; managed: boolean }
  | { outcome: 'falhou'; code: IssuerErrorCode; attempts: number; needsOperator: boolean };

export function issuerSlug(scope: IssuerScope): string {
  return `dz23-${scope.companyId.replaceAll('-', '').toLowerCase()}`;
}

export function issuerKeyContext(scope: IssuerScope, connectionId: string): CredentialEncryptionContext {
  return { tenantId: scope.tenantId, companyId: scope.companyId, providerId: 'open_notas_br', connectionId };
}

/** O segredo do aviso tem contexto próprio: não dá para abrir um no lugar do outro. */
export function issuerNoticeContext(scope: IssuerScope, connectionId: string): CredentialEncryptionContext {
  return { ...issuerKeyContext(scope, connectionId), providerId: 'open_notas_br:aviso' };
}

/** O que o emissor já devolveu não volta: uma falha passageira do banco é repetida antes de desistir. */
async function saved(work: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      if (attempt >= SAVE_TRIES) throw error;
      await new Promise((resolve) => { setTimeout(resolve, 200 * attempt); });
    }
  }
}

/** `null`: a chave não abre nem com o segredo atual nem com o anterior. */
function openKey(deps: PrepareIssuerDeps, scope: IssuerScope, sealed: Pick<IssuerConnectionState, 'id' | 'envelope'>): { apiKey: string; previous: boolean } | null {
  for (const [vault, previous] of [[deps.crypto, false], [deps.previousCrypto, true]] as const) {
    if (!vault) continue;
    try {
      return { apiKey: vault.decrypt(sealed.envelope, issuerKeyContext(scope, sealed.id)), previous };
    } catch {
      // Outro segredo: tenta o próximo.
    }
  }
  return null;
}

/** Diz à rodada o que aconteceu e devolve o código da falha; o que não é do emissor segue como erro. */
function issuerFailure(deps: PrepareIssuerDeps, error: unknown, work: 'criar' | 'conferir' | 'complemento'): IssuerErrorCode {
  if (!(error instanceof IssuerSetupError)) throw error;
  if (error.code === 'MOTOR_OCUPADO') deps.round?.stop();
  // Aviso e produção são complemento: a conferência da chave já mostrou que o emissor responde.
  else if (error.code === 'MOTOR_FORA_DO_AR') { if (work !== 'complemento') deps.round?.failed(work); }
  else deps.round?.answered();
  return error.code;
}

async function obtainFirstKey(deps: PrepareIssuerDeps, scope: IssuerScope, account: IssuerAccount, companyName: string, now: Date): Promise<{ accountId: string; apiKey: string }> {
  if (account.accountId && account.firstKeyEnvelope) {
    const opened = openKey(deps, scope, { id: account.connectionId, envelope: account.firstKeyEnvelope });
    // A conta ainda não emitiu nada: chave que não abre é chave perdida, com o mesmo procedimento.
    if (!opened) throw new IssuerSetupError('CHAVE_PERDIDA');
    return { accountId: account.accountId, apiKey: opened.apiKey };
  }
  const name = companyName.trim().slice(0, 200);
  let created: { accountId: string; apiKey: string };
  try {
    created = await deps.client.createAccount({ slug: account.slug, name: name.length >= 2 ? name : 'Empresa' });
  } catch (error) {
    if (!(error instanceof IssuerSetupError) || error.code !== 'CONTA_JA_EXISTE') throw error;
    // A conta nasceu num pedido cuja resposta se perdeu, ou o nome é de outro projeto. Nunca se cria outra por conta própria.
    const existing = await deps.client.findAccount(account.slug);
    throw new IssuerSetupError(existing?.owned ? 'CHAVE_PERDIDA' : 'NOME_EM_USO');
  }
  const envelope = deps.crypto.encrypt(created.apiKey, issuerKeyContext(scope, account.connectionId));
  await saved(() => deps.store.patch(scope, { accountId: created.accountId, firstKeyEnvelope: envelope }, now));
  return created;
}

async function createAndActivate(deps: PrepareIssuerDeps, scope: IssuerScope, account: IssuerAccount, companyName: string, now: Date): Promise<void> {
  const first = await obtainFirstKey(deps, scope, account, companyName, now);
  let final: { apiKey: string };
  try {
    final = await deps.client.grantScopes(first.apiKey);
  } catch (error) {
    // A chave guardada já foi trocada por outra que não chegou.
    if (error instanceof IssuerSetupError && error.code === 'CREDENCIAL_RECUSADA') throw new IssuerSetupError('CHAVE_PERDIDA');
    throw error;
  }
  const envelope: EncryptedCredentialEnvelope = deps.crypto.encrypt(final.apiKey, issuerKeyContext(scope, account.connectionId));
  await saved(() => deps.store.activate(scope, { account, accountId: first.accountId, envelope, now }));
}

/**
 * Conta pronta: a chave ainda serve?, o aviso e a leitura da produção. Falha do emissor aqui nunca segura nem derruba nada (o DZ23 segue consultando
 * as notas). Devolve o problema da chave na rodada em que foi conferido.
 */
async function followUp(deps: PrepareIssuerDeps, scope: IssuerScope, state: IssuerCompanyState, now: Date, fresh = false): Promise<IssuerErrorCode | null> {
  const { account, connection } = state;
  // Conexão da pessoa que falhou no teste: ela confere em Integrações; daqui nada é chamado.
  if (!account || !connection || connection.status !== 'connected') return null;
  const due = (last: Date | null, every: number) => deps.force === true || last === null || now.getTime() - last.getTime() >= every;
  const problem = account.lastErrorCode !== null && ISSUER_KEY_PROBLEMS.has(account.lastErrorCode);
  const touched = account.keyCheckedAt !== null && connection.updatedAt.getTime() > account.keyCheckedAt.getTime();
  const opened = openKey(deps, scope, connection);
  // A conexão da pessoa não é cifrada de novo: ela informa a chave outra vez em Integrações.
  const usable = opened && (!opened.previous || connection.managed) ? opened : null;
  const firstReading = state.headOffice !== null && account.productionTriedAt === null;
  // A mesma regra da fila (`fiscal_issuer_queue`).
  const checkDue = deps.force === true || touched || firstReading || (usable !== null && account.lastErrorCode === 'CHAVE_ILEGIVEL')
    || account.nextCheckAt === null || account.nextCheckAt.getTime() <= now.getTime();
  const nextCheckAt = new Date(now.getTime() + PENDING_EVERY_MS);
  const vaultVersion = deps.vault ?? account.vaultVersion;
  const vaultChanged = vaultVersion !== account.vaultVersion;
  if (!usable) {
    if (!checkDue && !vaultChanged && account.lastErrorCode === 'CHAVE_ILEGIVEL') return null;
    await deps.store.patch(scope, { lastErrorCode: 'CHAVE_ILEGIVEL', keyCheckedAt: now, nextCheckAt, vaultVersion }, now);
    return 'CHAVE_ILEGIVEL';
  }
  let noticeKept = account.noticeBaseUrl;
  if (usable.previous) {
    await deps.store.reseal(scope, { connection, envelope: deps.crypto.encrypt(usable.apiKey, issuerKeyContext(scope, connection.id)), now });
    noticeKept = null;
  }
  if (vaultChanged) await deps.store.patch(scope, { vaultVersion }, now);
  if (deps.round?.companyClosed()) return null;
  // Daqui em diante o emissor é chamado: só na vez desta empresa e dentro do que a rodada confere.
  if (!usable.previous && !checkDue) return null;
  if (!fresh && deps.round && !deps.round.takeCheck()) return null;
  const { apiKey } = usable;

  if (checkDue) {
    // A hora fica gravada antes da chamada: emissor mudo ou programa reiniciado não prendem a fila na mesma empresa.
    await deps.store.patch(scope, { keyCheckedAt: now, nextCheckAt }, now);
    try {
      await deps.client.checkKey(apiKey);
      deps.round?.answered();
    } catch (error) {
      const code = issuerFailure(deps, error, 'conferir');
      if (code !== 'CREDENCIAL_RECUSADA' && code !== 'SEM_PERMISSAO') return null;
      await deps.store.patch(scope, { lastErrorCode: 'CHAVE_RECUSADA' }, now);
      return 'CHAVE_RECUSADA';
    }
    if (problem) await deps.store.patch(scope, { lastErrorCode: null }, now);
  } else if (problem) return null;
  if (deps.round?.companyClosed()) return null;

  const notice = connection.managed && deps.notice && noticeKept !== deps.notice.baseUrl
    && (usable.previous || due(account.noticeAttemptedAt, NOTICE_RETRY_MS)) ? deps.notice : null;
  if (notice) {
    await deps.store.patch(scope, { noticeAttemptedAt: now }, now);
    try {
      const { secret } = await deps.client.configureNotices(apiKey, notice.urlFor(scope, connection.id));
      const envelope = deps.crypto.encrypt(secret, issuerNoticeContext(scope, connection.id));
      await saved(() => deps.store.patch(scope, { noticeBaseUrl: notice.baseUrl, noticeSecretEnvelope: envelope }, now));
    } catch (error) {
      issuerFailure(deps, error, 'complemento');
    }
  }
  if (checkDue && state.headOffice && !deps.round?.companyClosed()) {
    // Leitura que falha espera a próxima conferência (1 hora) e não segura ninguém.
    await deps.store.patch(scope, { productionTriedAt: now }, now);
    try {
      const production = await deps.client.readProduction(apiKey, state.headOffice);
      await deps.store.patch(scope, { production, productionCheckedAt: now,
        ...(production.released.length > 0 ? { nextCheckAt: new Date(now.getTime() + CHECK_EVERY_MS) } : {}) }, now);
    } catch (error) {
      issuerFailure(deps, error, 'complemento');
    }
  }
  return null;
}

export async function prepareIssuerAccount(deps: PrepareIssuerDeps, scope: IssuerScope, now: Date): Promise<PrepareIssuerResult> {
  deps.round?.company();
  const state = await deps.store.load(scope);
  const account = state.account ?? await deps.store.begin(scope, { slug: issuerSlug(scope), connectionId: randomUUID(), now });
  const { connection } = state;
  const measured = <T>(work: () => Promise<T>) => (deps.round ? deps.round.measure(work) : work());
  if (connection) {
    if (account.status !== 'pronto') await deps.store.patch(scope, { status: 'pronto', attempts: 0, lastErrorCode: null }, now);
    const current = account.status === 'pronto' ? account : { ...account, lastErrorCode: null };
    const code = await measured(() => followUp(deps, scope, { ...state, account: current }, now));
    return code ? { outcome: 'atencao', code, managed: connection.managed } : { outcome: 'ja_estava' };
  }
  if (deps.force !== true && account.nextAttemptAt.getTime() > now.getTime()) return { outcome: 'aguardando' };
  if (deps.round?.closed('criar')) return { outcome: 'adiado' };
  try {
    await measured(() => createAndActivate(deps, scope, account, state.companyName, now));
    deps.round?.answered();
  } catch (error) {
    const code = error instanceof IssuerSetupError ? issuerFailure(deps, error, 'criar') : 'FALHA_INTERNA';
    const attempts = account.attempts + 1;
    const needsOperator = ISSUER_NEEDS_OPERATOR.has(code);
    const waitMinutes = RETRY_MINUTES[Math.min(attempts, RETRY_MINUTES.length) - 1]!;
    await deps.store.patch(scope, {
      status: needsOperator || attempts >= FAILED_AFTER_ATTEMPTS ? 'falhou' : 'preparando', attempts, lastErrorCode: code,
      nextAttemptAt: new Date(now.getTime() + waitMinutes * MINUTE),
    }, now);
    return { outcome: 'falhou', code, attempts, needsOperator };
  }
  // Já dá para emitir. Com gente esperando, o complemento vem na conferência.
  if (deps.round?.crowded) return { outcome: 'pronto' };
  const ready = await deps.store.load(scope);
  await measured(() => followUp(deps, scope, ready, now, true));
  return { outcome: 'pronto' };
}
