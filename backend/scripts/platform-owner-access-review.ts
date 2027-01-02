import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from 'pg';

import {
  AccountChangeService,
  AccountFlowRepositoryFactory,
  AccountFlowService,
  AuthSessionAuditRepositoryFactory,
  AuthSessionAuditService,
  CredentialRepositoryFactory,
  CredentialsService,
  InMemorySecondFactorRequestRepository,
  SessionRepositoryFactory,
  SessionsService,
} from '../api/src/auth/index.js';
import { DatabaseAccessRepository } from '../api/src/access-control/access.repository.js';
import { AccessService } from '../api/src/access-control/access.service.js';
import { EMAIL_PROOF_RECORDED, EMAIL_PROOF_REVIEW_PENDING, UNDECIDED_REVIEW_SQL } from '../api/src/auth/session-audit/email-proof-review.js';
import { ConfigService } from '../api/src/config/config.service.js';
import { DatabaseService } from '../api/src/database/index.js';
import { DeveloperApiKeyRepositoryFactory, DeveloperApiKeyService } from '../api/src/developer/index.js';
import { MembershipRepositoryFactory, MembershipService } from '../api/src/membership/index.js';
import { UserRepositoryFactory, UsersService } from '../api/src/users/index.js';

/*
 * Conferência das contas da administração master que um dia aceitaram convite. A atualização de segurança do acesso
 * retira as chaves de acesso das outras contas com convite, mas não destas: o painel só abre com chave de acesso. A
 * migração anota cada uma no histórico; quem opera o servidor confere com a pessoa e decide aqui. A conta continua na
 * lista mesmo que a pessoa deixe a administração master. Toda a administração master ativa também aparece: depois de restaurar uma
 * cópia, quem trocou o aplicativo autenticador e não tem outra pessoa para a liberar volta por --encerrar.
 *
 * Depois de restaurar uma cópia entram também os donos, administradores e a administração master que precisam provar o e-mail
 * (`aguardaProvaDoEmail`): só voltam pelo link enviado a ele, qualquer que seja a decisão aqui, e saem da lista de pendentes ao usá-lo.
 *
 *   npm run platform:owner:access-review
 *     lista as contas, as chaves de acesso e a última decisão; não muda nada
 *
 * Código de saída: 0, nenhuma conta sem decisão; 2, ainda há (mesmo que a decisão pedida tenha sido gravada); 1, erro.
 *
 *   npm run platform:owner:access-review -- --manter <id da conta> --operador "<nome>"
 *     a pessoa reconheceu as chaves: só registra a conferência
 *   npm run platform:owner:access-review -- --encerrar <id da conta> --operador "<nome>"
 *     encerra senha, chaves de acesso, segundo fator, chaves de API e sessões, e avisa a pessoa por e-mail. Ela volta
 *     pela recuperação de senha, pelo Google ou por platform:owner:upsert, e então cadastra outra chave
 *
 * Usa DATABASE_MIGRATION_URL (lista e registro) e, para encerrar, também o ambiente normal da API.
 */

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const ACCOUNTS = `
  SELECT account.id, account.name, account.email, account.status,
         (SELECT max(invitation.consumed_at) FROM public.auth_team_invitations invitation WHERE invitation.user_id::text = account.id::text) AS "ultimoConvite",
         EXISTS (SELECT 1 FROM public.user_credentials credential WHERE credential.user_id = account.id AND credential.status = 'revoked' AND NOT credential.email_verified) AS "aguardaProvaDoEmail",
         EXISTS (SELECT 1 FROM public.user_totp totp WHERE totp.user_id::text = account.id::text AND totp.confirmed_at IS NOT NULL) AS "segundoFator",
         (SELECT coalesce(json_agg(json_build_object('nome', passkey.name, 'criadaEm', passkey.created_at, 'usadaEm', passkey.last_used_at, 'suspensaEm', passkey.suspended_at) ORDER BY passkey.created_at), '[]')
            FROM public.user_passkeys passkey WHERE passkey.user_id::text = account.id::text) AS chaves,
         (SELECT json_build_object('em', event.created_at, 'por', event.request_id)
            FROM public.auth_session_audit_events event
           WHERE event.user_id::text = account.id::text AND event.reason_code = '${EMAIL_PROOF_RECORDED}' AND event.request_id IS NOT NULL
           ORDER BY event.created_at DESC LIMIT 1) AS "ultimaDecisao",
         EXISTS (SELECT 1 FROM public.auth_session_audit_events pending WHERE pending.user_id = account.id AND ${UNDECIDED_REVIEW_SQL}) AS pendente,
         (EXISTS (SELECT 1 FROM public.tenant_memberships master WHERE master.user_id::text = account.id::text AND master.role = 'platform_owner' AND master.status = 'active')
           OR EXISTS (SELECT 1 FROM public.company_memberships master WHERE master.user_id::text = account.id::text AND master.role = 'platform_owner' AND master.status = 'active')) AS master
    FROM users account
   WHERE EXISTS (SELECT 1 FROM public.auth_session_audit_events noted WHERE noted.user_id = account.id AND noted.reason_code = '${EMAIL_PROOF_REVIEW_PENDING}')
      OR EXISTS (SELECT 1 FROM public.tenant_memberships owner WHERE owner.user_id::text = account.id::text AND owner.role = 'platform_owner' AND owner.status = 'active')
   ORDER BY account.created_at`;

type Decision = { action: 'manter' | 'encerrar'; userId: string; operator: string };

export async function runPlatformOwnerAccessReviewCommand(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const decision = readDecision(argv);
  if (decision === 'invalid') {
    return failure('PLATFORM_OWNER_ACCESS_REVIEW_USAGE', 'Uso: sem argumentos para listar, ou --manter|--encerrar <id da conta> --operador "<nome, com 3 a 60 letras>".');
  }
  const url = env.DATABASE_MIGRATION_URL?.trim();
  if (!url) return failure('DATABASE_MIGRATION_URL_REQUIRED', 'Rode no ambiente da API, com DATABASE_MIGRATION_URL.');

  const client = new Client({ connectionString: url, application_name: 'dz23-platform-owner-access-review' });
  try {
    await client.connect();
    const listAccounts = async () => (await client.query<{ id: string; email: string; pendente: boolean }>(ACCOUNTS)).rows;
    const accounts = await listAccounts();
    if (!decision) {
      const pendentes = countPending(accounts);
      print({ success: true, pendentes, contas: accounts.map((account) => ({ ...account, email: maskEmail(account.email) })) });
      return exitCode(pendentes);
    }
    if (!accounts.some((account) => account.id === decision.userId)) {
      return failure('PLATFORM_OWNER_ACCESS_REVIEW_NOT_LISTED', 'Esta conta não está na lista de contas a conferir.');
    }
    if (decision.action === 'encerrar') await retireAccess(env, decision.userId);
    await client.query(
      `INSERT INTO public.auth_session_audit_events (id, user_id, action, status, reason_code, request_id)
       VALUES (gen_random_uuid(), $1::uuid, 'session_validated', 'success', $2, $3)`,
      [decision.userId, EMAIL_PROOF_RECORDED, `${decision.action}: ${decision.operator}`],
    );
    const pendentes = countPending(await listAccounts());
    print({ success: true, conta: decision.userId, decisao: decision.action, pendentes });
    return exitCode(pendentes);
  } catch (error) {
    return failure('PLATFORM_OWNER_ACCESS_REVIEW_FAILED', `Não concluído (${error instanceof Error ? error.name : 'erro'}). Liste de novo antes de repetir.`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** Pela mesma regra da API: tudo numa transação, com o histórico e o aviso para a pessoa. */
async function retireAccess(env: NodeJS.ProcessEnv, userId: string): Promise<void> {
  const config = ConfigService.fromEnv(env);
  const database = new DatabaseService(config);
  try {
    // Sem banco o serviço cairia na versão em memória, que aqui não faria nada.
    if ((await database.health()).status !== 'connected') throw new Error('DATABASE_UNAVAILABLE');
    const audit = new AuthSessionAuditService(new AuthSessionAuditRepositoryFactory(config, database));
    const unused = async (): Promise<never> => { throw new Error('DATABASE_UNAVAILABLE'); };
    await new AccountChangeService({
      config,
      database,
      audit,
      users: new UsersService(new UserRepositoryFactory(config, database)),
      credentials: new CredentialsService(new CredentialRepositoryFactory(config, database)),
      sessions: new SessionsService(new SessionRepositoryFactory(config, database), audit),
      membership: new MembershipService(new MembershipRepositoryFactory(config, database)),
      accountFlows: new AccountFlowService(new AccountFlowRepositoryFactory(config, database)),
      apiKeys: new DeveloperApiKeyService(new DeveloperApiKeyRepositoryFactory(config, database)),
      access: () => new AccessService(new DatabaseAccessRepository(database)),
      secondFactor: { isEnabled: unused, newestMethodAt: unused, lastUsedAt: unused, reset: unused, cancelPendingLogins: unused },
      secondFactorRequests: new InMemorySecondFactorRequestRepository(),
    }).retireAllAccess(userId);
  } finally {
    await database.shutdown();
  }
}

function readDecision(argv: string[]): Decision | undefined | 'invalid' {
  if (argv.length === 0) return undefined;
  const [flag, userId = '', operatorFlag, operator = ''] = argv;
  const name = operator.trim();
  const action = flag === '--manter' ? 'manter' : flag === '--encerrar' ? 'encerrar' : undefined;
  const valid = action && UUID.test(userId) && operatorFlag === '--operador' && name.length >= 3 && name.length <= 60 && argv.length === 4;
  return valid ? { action, userId, operator: name } : 'invalid';
}

const countPending = (accounts: Array<{ pendente: boolean }>) => accounts.filter((account) => account.pendente).length;
const exitCode = (pendentes: number) => (pendentes > 0 ? 2 : 0);

function maskEmail(email: string): string {
  const [name = '', domain] = email.split('@');
  return domain ? `${name.slice(0, 2)}***@${domain}` : '***';
}

function print(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

function failure(code: string, message: string): 1 {
  console.error(JSON.stringify({ success: false, code, message }, null, 2));
  return 1;
}

const isDirectExecution = process.argv[1]
  ? fileURLToPath(import.meta.url) === resolve(process.argv[1])
  : false;

if (isDirectExecution) {
  process.exit(await runPlatformOwnerAccessReviewCommand());
}
