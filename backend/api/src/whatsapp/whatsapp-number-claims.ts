import { createHash } from 'node:crypto';

import { sql } from 'drizzle-orm';

import { IntegrationConnectionError } from '../integration-connections/integration-connection.errors.js';
import { canonicalPhone } from '../messaging-policy/consent.repository.js';

import type { DatabaseTransaction } from '../database/index.js';

/**
 * PONTOS-W2 (B25): um número de WhatsApp fica ativo em um caminho só (Meta ou Evolution) e em uma empresa só.
 *
 * A reserva é uma linha de `channel_routing`, a tabela que já diz de quem é cada canal: provider `public_api`, chave
 * `numero:<sha256 do telefone>`, sempre `inactive` (nenhum webhook a resolve). O índice único da tabela, que vale para todas as empresas,
 * decide quem chegou primeiro, mesmo com duas transações abertas. A RLS impede uma empresa de ver ou tomar a reserva da outra. Por isso
 * não há migração. A reserva entra na mesma transação que liga o canal e sai na que desliga.
 */
export type WhatsAppNumberPath = 'meta_whatsapp' | 'evolution';
type Scope = { tenantId: string; companyId: string };
type Executor = Pick<DatabaseTransaction, 'execute'>;

const PROVIDER = 'public_api';
const project = (path: WhatsAppNumberPath) => `numero_${path}`;
/** `null`: não é um telefone. Com ou sem o nono dígito dá a mesma chave. */
export function whatsAppNumberKey(phone: string | undefined): string | null {
  const canonical = canonicalPhone(phone);
  return canonical ? `numero:${createHash('sha256').update(`dz23:whatsapp:${canonical}`, 'utf8').digest('hex')}` : null;
}

const requiredKey = (phone: string): string => {
  const key = whatsAppNumberKey(phone);
  if (!key) throw new Error('WHATSAPP_NUMBER_INVALID');
  return key;
};

/** Quem segura o número: esta empresa, pelo outro caminho, ou qualquer outra conexão (sem dizer qual). */
export function whatsAppNumberInUse(wanted: WhatsAppNumberPath, sameCompany: boolean): IntegrationConnectionError {
  const message = !sameCompany ? 'Este número já está ligado em outra conexão do DZ23. Desligue-o lá antes de usar aqui.'
    : wanted === 'meta_whatsapp' ? 'Este número já está ligado nesta empresa pelo QR Code. Desconecte-o lá antes de usar o WhatsApp oficial.'
      : 'Este número já está ligado nesta empresa pelo WhatsApp oficial (Meta). Exclua a conexão oficial antes de usar o QR Code.';
  return new IntegrationConnectionError('WHATSAPP_NUMBER_IN_USE', message, 409);
}

/** Reserva o número; o que esta empresa tinha antes neste caminho fica livre, e aí devolve `true`. Ocupado → erro, e a transação de quem chamou se desfaz. */
export async function claimWhatsAppNumber(tx: Executor, scope: Scope, path: WhatsAppNumberPath, phone: string): Promise<boolean> {
  const key = requiredKey(phone);
  const replaced = await tx.execute(sql`
    UPDATE public.channel_routing SET status = 'archived', deleted_at = now(), updated_at = now()
     WHERE tenant_id = ${scope.tenantId}::uuid AND company_id = ${scope.companyId}::uuid AND provider = ${PROVIDER}
       AND project = ${project(path)} AND channel_key <> ${key} AND deleted_at IS NULL RETURNING id`);
  // Outra transação com o mesmo número: o banco espera ela terminar e só então decide.
  await tx.execute(sql`
    INSERT INTO public.channel_routing (tenant_id, company_id, provider, channel_key, display_name, project, qdrant_collection, auto_reply_enabled, status)
    VALUES (${scope.tenantId}::uuid, ${scope.companyId}::uuid, ${PROVIDER}, ${key}, 'Número de WhatsApp reservado', ${project(path)}, '-', false, 'inactive')
    ON CONFLICT (provider, channel_key) WHERE deleted_at IS NULL DO NOTHING`);
  const [holder] = (await tx.execute(sql`
    SELECT project FROM public.channel_routing
     WHERE tenant_id = ${scope.tenantId}::uuid AND company_id = ${scope.companyId}::uuid AND provider = ${PROVIDER}
       AND channel_key = ${key} AND deleted_at IS NULL`)).rows;
  if (holder?.project !== project(path)) throw whatsAppNumberInUse(path, holder !== undefined);
  return replaced.rows.length > 0;
}

export async function releaseWhatsAppNumber(tx: Executor, scope: Scope, path: WhatsAppNumberPath): Promise<void> {
  await tx.execute(sql`
    UPDATE public.channel_routing SET status = 'archived', deleted_at = now(), updated_at = now()
     WHERE tenant_id = ${scope.tenantId}::uuid AND company_id = ${scope.companyId}::uuid AND provider = ${PROVIDER}
       AND project = ${project(path)} AND deleted_at IS NULL`);
}

export async function hasWhatsAppNumber(tx: Executor, scope: Scope, path: WhatsAppNumberPath): Promise<boolean> {
  return (await tx.execute(sql`
    SELECT 1 FROM public.channel_routing
     WHERE tenant_id = ${scope.tenantId}::uuid AND company_id = ${scope.companyId}::uuid AND provider = ${PROVIDER}
       AND project = ${project(path)} AND deleted_at IS NULL LIMIT 1`)).rows.length > 0;
}

/** O mesmo contrato, para os testes sem banco. */
export class InMemoryWhatsAppNumbers {
  private readonly claims = new Map<string, Scope & { path: WhatsAppNumberPath }>();

  claim(scope: Scope, path: WhatsAppNumberPath, phone: string): boolean {
    const key = requiredKey(phone);
    const holder = this.claims.get(key);
    const mine = holder?.tenantId === scope.tenantId && holder.companyId === scope.companyId;
    if (holder && !(mine && holder.path === path)) throw whatsAppNumberInUse(path, mine);
    const replaced = !holder && this.has(scope, path);
    this.release(scope, path);
    this.claims.set(key, { tenantId: scope.tenantId, companyId: scope.companyId, path });
    return replaced;
  }

  release(scope: Scope, path: WhatsAppNumberPath): void {
    for (const [key, holder] of this.claims) if (this.matches(holder, scope, path)) this.claims.delete(key);
  }

  has(scope: Scope, path: WhatsAppNumberPath): boolean {
    return [...this.claims.values()].some((holder) => this.matches(holder, scope, path));
  }

  private matches(holder: Scope & { path: WhatsAppNumberPath }, scope: Scope, path: WhatsAppNumberPath): boolean {
    return holder.tenantId === scope.tenantId && holder.companyId === scope.companyId && holder.path === path;
  }
}

const memory = new WeakMap<object, InMemoryWhatsAppNumbers>();
/** Testes: os dois caminhos da mesma aplicação dividem as reservas; duas aplicações, não. */
export function inMemoryWhatsAppNumbers(owner: object): InMemoryWhatsAppNumbers {
  const existing = memory.get(owner) ?? new InMemoryWhatsAppNumbers();
  memory.set(owner, existing);
  return existing;
}